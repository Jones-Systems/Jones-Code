// @effect-diagnostics nodeBuiltinImport:off
// The host retains one selection per active native binding; restart cannot silently select another build.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  currentQualifiedRuntimeBinding,
  decodeStagedQualifiedRuntime,
  verifyStagedQualifiedRuntime,
  type QualifiedRuntimeBinding,
  type QualifiedDigestOptions,
  type StagedQualifiedRuntime,
} from "../cloud/qualifiedRuntime.ts";
import { isUpdateOperationId, type OperationBinding } from "./launcherOperation.ts";

type StageRetirement = OperationBinding & { readonly operationId: string };

interface ReplacementIntent {
  readonly schema: 1;
  readonly operationId: string;
  readonly previous: StagedQualifiedRuntime;
  readonly next: StagedQualifiedRuntime;
}

interface ReplacementRecovery {
  readonly retire: (retirement: StageRetirement) => Promise<void>;
  readonly admit: (next: StagedQualifiedRuntime) => Promise<void>;
  readonly assertAvailable: (next: StagedQualifiedRuntime) => Promise<void>;
  readonly confirmRetirementOrdering?: (operationId: string) => Promise<boolean>;
  readonly retirementRecorded: (
    operationId: string,
    previous: StagedQualifiedRuntime,
  ) => Promise<boolean>;
  readonly syncDirectory?: (directory: string) => Promise<void>;
}

const sameSelection = (a: StagedQualifiedRuntime | undefined, b: StagedQualifiedRuntime) =>
  JSON.stringify(a) === JSON.stringify(b);

export function selectionPath(binding: QualifiedRuntimeBinding): string {
  const key = NodeCrypto.createHash("sha256").update(JSON.stringify(binding)).digest("hex");
  return NodePath.join(binding.baseDir, "runtime", "jones-updates", "selections", `${key}.json`);
}

async function readSelectionFile<A>(
  path: string,
  decode: (value: unknown) => A | undefined,
): Promise<A | undefined> {
  const file = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (file === undefined) return undefined;
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.size > 65536 ||
      (stat.mode & 0o077) !== 0 ||
      stat.uid !== NodeOS.userInfo().uid
    )
      throw new Error("An occupied staged selection has unknown ownership; it was preserved.");
    const selection = decode(JSON.parse(await file.readFile("utf8")));
    if (selection === undefined)
      throw new Error("An occupied staged selection is invalid; it was preserved.");
    return selection;
  } finally {
    await file.close();
  }
}

const readSelection = (path: string) => readSelectionFile(path, decodeStagedQualifiedRuntime);

/** Publish a complete, synced record without overwriting another writer's record. */
async function publishSelectionFile(path: string, value: unknown, beforeLink?: () => void) {
  const scratch = `${path}.${NodeCrypto.randomUUID()}.tmp`;
  const file = await NodeFSP.open(scratch, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    beforeLink?.();
    await NodeFSP.link(scratch, path);
  } finally {
    await NodeFSP.unlink(scratch);
  }
}

async function syncSelection(path: string, syncDirectory: (directory: string) => Promise<void>) {
  const file = await NodeFSP.open(path, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
  await syncDirectory(NodePath.dirname(path));
}

export async function retainStagedSelection(
  selection: StagedQualifiedRuntime,
  syncDirectory: (directory: string) => Promise<void> = syncSelectionDirectory,
): Promise<void> {
  const path = selectionPath(selection.binding);
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
  const prior = await readSelection(path);
  if (prior !== undefined) {
    if (!sameSelection(prior, selection))
      throw new Error(
        "This native binding already retains a different staged handle; it was preserved.",
      );
    // Replay may follow publication whose fsync reply was lost. Establish durability again.
    await syncSelection(path, syncDirectory);
    return;
  }
  await publishSelectionFile(path, selection);
  await syncDirectory(NodePath.dirname(path));
}

export async function restoreStagedSelection(
  baseDir: string,
  activeVersion: string,
  host?: { readonly platform: string; readonly architecture: string },
  options: QualifiedDigestOptions = { mode: "receipt", retainVerification: false },
  recovery?: ReplacementRecovery,
): Promise<StagedQualifiedRuntime | undefined> {
  const binding = await currentQualifiedRuntimeBinding(baseDir, activeVersion, host, options);
  if (recovery !== undefined) {
    const intent = await readSelectionFile(replacementPath(binding), decodeReplacementIntent);
    if (intent !== undefined) {
      assertReplacementBinding(binding, intent);
      await verifyReplacement(intent.next, host, options);
      return finishReplacement(intent, recovery, () =>
        admitReplacementReplay(intent, recovery, () =>
          restoreStagedSelection(baseDir, activeVersion, host, options),
        ),
      );
    }
  }
  const stored = await readSelection(selectionPath(binding));
  if (stored === undefined) return undefined;
  const verified = await verifyStagedQualifiedRuntime(
    baseDir,
    activeVersion,
    stored.stagedHandle,
    host,
    options,
  );
  if (JSON.stringify(verified) !== JSON.stringify(stored))
    throw new Error("The retained staged selection changed; native installation is held.");
  return verified;
}

const replacementPath = (binding: QualifiedRuntimeBinding) =>
  `${selectionPath(binding)}.replacement`;

function decodeReplacementIntent(value: unknown): ReplacementIntent | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  if (
    row.schema !== 1 ||
    typeof row.operationId !== "string" ||
    !isUpdateOperationId(row.operationId)
  )
    return undefined;
  const previous = decodeStagedQualifiedRuntime(row.previous);
  const next = decodeStagedQualifiedRuntime(row.next);
  if (previous === undefined || next === undefined) return undefined;
  return { schema: 1, operationId: row.operationId, previous, next };
}

function assertReplacementBinding(binding: QualifiedRuntimeBinding, intent: ReplacementIntent) {
  if (
    JSON.stringify(binding) !== JSON.stringify(intent.previous.binding) ||
    JSON.stringify(binding) !== JSON.stringify(intent.next.binding) ||
    intent.previous.stagedHandle === intent.next.stagedHandle ||
    intent.previous.receipt.sourceSha === intent.next.receipt.sourceSha
  )
    throw new Error("The staged replacement does not match this exact native binding.");
}

function retirementFor(intent: ReplacementIntent): StageRetirement {
  const { binding, receipt, stagedHandle } = intent.previous;
  return {
    operationId: intent.operationId,
    environmentId: binding.environmentId,
    currentVersion: binding.activeVersion,
    expectedInstalledSource: binding.activeSourceSha,
    targetSource: receipt.sourceSha,
    stagedHandle,
  };
}

async function verifyReplacement(
  next: StagedQualifiedRuntime,
  host: Parameters<typeof restoreStagedSelection>[2],
  options: QualifiedDigestOptions,
) {
  const verified = await verifyStagedQualifiedRuntime(
    next.binding.baseDir,
    next.binding.activeVersion,
    next.stagedHandle,
    host,
    options,
  );
  if (!sameSelection(verified, next))
    throw new Error("The prepared replacement no longer matches its verified receipt.");
}

async function admitReplacementReplay(
  intent: ReplacementIntent,
  recovery: ReplacementRecovery,
  restorePrevious?: () => Promise<StagedQualifiedRuntime | undefined>,
): Promise<StagedQualifiedRuntime | void> {
  const { operationId, previous, next } = intent;
  if (await recovery.retirementRecorded(operationId, previous)) return;
  if (restorePrevious === undefined)
    throw new Error("Native stage retirement has no matching receipt yet.");
  try {
    await recovery.admit(next);
  } catch (cause) {
    if (await recovery.confirmRetirementOrdering?.(operationId)) {
      // The launcher drained earlier requests before the barrier reply. A late receipt
      // still needs exact native replay, while absence allows discarding an unused intent.
      if (await recovery.retirementRecorded(operationId, previous)) return;
      const retained = await restorePrevious();
      if (retained !== undefined && sameSelection(retained, previous)) {
        await recovery.assertAvailable(retained);
        const path = selectionPath(retained.binding);
        if (sameSelection(await readSelection(path), retained)) {
          await clearReplacementIntent(retained.binding, recovery.syncDirectory);
          return retained;
        }
      }
    }
    const detail = cause instanceof Error ? cause.message : "Current admission is unavailable.";
    throw new Error(
      `Staged replacement is held pending current admission or exact native retirement proof. ${detail}`,
      { cause },
    );
  }
}

async function finishReplacement(
  intent: ReplacementIntent,
  recovery: ReplacementRecovery,
  beforeRetirement: () => Promise<StagedQualifiedRuntime | void>,
): Promise<StagedQualifiedRuntime> {
  const { previous, next } = intent;
  const path = selectionPath(next.binding);
  const selected = await readSelection(path);
  if (
    selected !== undefined &&
    !sameSelection(selected, previous) &&
    !sameSelection(selected, next)
  )
    throw new Error("Another staged selection occupies the replacement binding; it was preserved.");
  const syncDirectory = recovery.syncDirectory ?? syncSelectionDirectory;
  await recovery.assertAvailable(next);
  if (sameSelection(selected, next)) {
    // A previous dispatch cleared the old pointer and published this exact replacement.
    await syncSelection(path, syncDirectory);
  } else {
    const retained = await beforeRetirement();
    if (retained !== undefined) return retained;
    await recovery.retire(retirementFor(intent));
    // The retirement is irreversible. Finish recording the selected stage even if the
    // follower has since moved on; Install independently checks current follower policy.
    await recovery.assertAvailable(next);
    await retainStagedSelection(next, syncDirectory);
  }
  if (!sameSelection(await readSelection(path), next))
    throw new Error("The staged replacement could not be read back.");
  await clearReplacementIntent(next.binding, syncDirectory);
  return next;
}

async function clearReplacementIntent(
  binding: QualifiedRuntimeBinding,
  syncDirectory = syncSelectionDirectory,
) {
  const pending = replacementPath(binding);
  await NodeFSP.unlink(pending).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== "ENOENT") throw cause;
  });
  await syncDirectory(NodePath.dirname(pending));
}

/** Commits a verified replacement through the existing serialized native retirement. */
export async function replaceStagedSelection(
  next: StagedQualifiedRuntime,
  retirement: StageRetirement,
  host: Parameters<typeof restoreStagedSelection>[2],
  options: QualifiedDigestOptions,
  recovery: ReplacementRecovery & {
    readonly beforeIntent?: () => void;
    readonly onUnconfirmed: () => void;
  },
): Promise<void> {
  const { baseDir, activeVersion } = next.binding;
  const binding = await currentQualifiedRuntimeBinding(baseDir, activeVersion, host, options);
  const previous = await readSelection(selectionPath(binding));
  if (
    previous === undefined ||
    previous.stagedHandle !== retirement.stagedHandle ||
    previous.receipt.sourceSha !== retirement.targetSource ||
    binding.environmentId !== retirement.environmentId ||
    binding.activeVersion !== retirement.currentVersion ||
    binding.activeSourceSha !== retirement.expectedInstalledSource ||
    !isUpdateOperationId(retirement.operationId)
  )
    throw new Error("The retained stage differs from the authorized replacement binding.");
  const intent: ReplacementIntent = {
    schema: 1,
    operationId: retirement.operationId,
    previous,
    next,
  };
  assertReplacementBinding(binding, intent);
  await verifyReplacement(next, host, options);
  await recovery.assertAvailable(next);
  await recovery.admit(next);
  const path = replacementPath(binding);
  let intentPublished = false;
  try {
    await publishSelectionFile(path, intent, recovery.beforeIntent);
    intentPublished = true;
    await syncSelectionDirectory(NodePath.dirname(path));
    await finishReplacement(intent, recovery, async () => {
      try {
        await recovery.admit(next);
      } catch (cause) {
        // This transaction has never requested native retirement.
        await NodeFSP.unlink(path);
        await syncSelectionDirectory(NodePath.dirname(path));
        intentPublished = false;
        throw cause;
      }
    });
  } catch (cause) {
    // Reconcile once in-process. A prior native reply may have been lost after
    // retirement, or the exact pointer may already be visible after an fsync error.
    try {
      const retained = await readSelectionFile(path, decodeReplacementIntent);
      if (retained !== undefined && JSON.stringify(retained) !== JSON.stringify(intent))
        throw new Error("Another staged replacement intent occupies this binding.", { cause });
      if (retained !== undefined || intentPublished) {
        await finishReplacement(intent, recovery, () => admitReplacementReplay(intent, recovery));
        return;
      }
    } catch {
      recovery.onUnconfirmed();
      throw cause;
    }
    throw cause;
  }
}

async function syncSelectionDirectory(directory: string): Promise<void> {
  const parent = await NodeFSP.open(directory, "r").catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return undefined;
    throw cause;
  });
  if (parent === undefined) {
    const ancestor = NodePath.dirname(directory);
    if (ancestor === directory) throw new Error("Selection directory ancestry is unavailable.");
    // A never-created selection directory has no pointer. Sync the nearest
    // existing ancestor so absence is durable as well as observable.
    return syncSelectionDirectory(ancestor);
  }
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

/** Retires only an exact unaccepted selection pointer; staged receipts and payload stay intact. */
export async function retireStagedSelection(
  baseDir: string,
  activeVersion: string,
  expected: {
    readonly environmentId: string;
    readonly expectedInstalledSource: string;
    readonly targetSource: string;
    readonly stagedHandle: string;
  },
  syncDirectory: (directory: string) => Promise<void> = syncSelectionDirectory,
): Promise<void> {
  const binding = await currentQualifiedRuntimeBinding(baseDir, activeVersion, undefined, {
    mode: "receipt",
    role: "selection",
  });
  if (
    binding.environmentId !== expected.environmentId ||
    binding.activeSourceSha !== expected.expectedInstalledSource
  )
    throw new Error("The running environment changed; the staged selection was preserved.");
  const path = selectionPath(binding);
  const stored = await readSelection(path);
  if (stored === undefined) {
    // A prior unlink can succeed while its directory fsync fails. Replay must
    // establish durability before reporting that retirement completed.
    await syncDirectory(NodePath.dirname(path));
    return;
  }
  if (
    JSON.stringify(stored.binding) !== JSON.stringify(binding) ||
    stored.stagedHandle !== expected.stagedHandle ||
    stored.receipt.sourceSha !== expected.targetSource
  )
    throw new Error("Another staged selection occupies this binding; it was preserved.");
  const verified = await verifyStagedQualifiedRuntime(
    baseDir,
    activeVersion,
    stored.stagedHandle,
    undefined,
    { mode: "receipt", role: "selection" },
  );
  if (JSON.stringify(verified) !== JSON.stringify(stored))
    throw new Error("The retained stage changed; its pointer was preserved.");
  await NodeFSP.unlink(path);
  await syncDirectory(NodePath.dirname(path));
}
