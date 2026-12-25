// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
// The host retains one selection per active native binding; restart cannot silently select another build.
import { makePrivateDirectory } from "@t3tools/shared/jones/privateUpdateDirectory";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  currentQualifiedRuntimeBinding,
  decodeStagedQualifiedRuntime,
  qualifiedRuntimeSelectionPath,
  verifyStagedQualifiedRuntime,
  type QualifiedRuntimeBinding,
  type QualifiedDigestOptions,
  type StagedQualifiedRuntime,
} from "../cloud/qualifiedRuntime.ts";
import { isUpdateOperationId, type OperationBinding } from "./launcherOperation.ts";

type StageRetirement = OperationBinding & { readonly operationId: string };

export interface AutomaticStageReplacementAuthority {
  readonly followerEnrollmentId: string;
  readonly continueRunningThreads: boolean;
  readonly leader: {
    readonly committedSource: string;
    readonly committedTree: string;
    readonly publishedAt: string;
    readonly revision?: string;
  };
}

export type StageReplacementAuthority =
  | { readonly kind: "local" }
  | ({ readonly kind: "automatic-leader" | "reviewed-leader" } & AutomaticStageReplacementAuthority)
  | {
      readonly kind: "reviewed-directive";
      readonly followerEnrollmentId: string;
      readonly continueRunningThreads: boolean;
      readonly directiveId: string;
      readonly targetSource: string;
      readonly targetTree: string;
      readonly issuedAt: string;
    };

type ReplacementIntent = {
  readonly operationId: string;
  readonly previous: StagedQualifiedRuntime;
  readonly next: StagedQualifiedRuntime;
} & (
  | { readonly schema: 1; readonly authority?: never }
  | { readonly schema: 2; readonly authority: StageReplacementAuthority }
);

interface ReplacementRecovery {
  readonly retire: (retirement: StageRetirement) => Promise<void>;
  /** Runs the first dispatch while the confirmed route is locked against policy edits. */
  readonly admit: (
    next: StagedQualifiedRuntime,
    authority: StageReplacementAuthority,
    dispatch?: () => Promise<void>,
  ) => Promise<void>;
  readonly assertAvailable: (next: StagedQualifiedRuntime) => Promise<void>;
  /** Checks availability or completes an already-revoked retained selection through the launcher. */
  readonly restoreRetired?: (selection: StagedQualifiedRuntime) => Promise<boolean>;
  readonly confirmRetirementOrdering?: (operationId: string) => Promise<boolean>;
  readonly retirementRecorded: (
    operationId: string,
    previous: StagedQualifiedRuntime,
  ) => Promise<boolean>;
  readonly syncDirectory?: (directory: string) => Promise<void>;
}

const sameSelection = (a: StagedQualifiedRuntime | undefined, b: StagedQualifiedRuntime) =>
  JSON.stringify(a) === JSON.stringify(b);

export const selectionPath = qualifiedRuntimeSelectionPath;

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

/** Establishes durability of a still-selected handle without republishing an absent pointer. */
export async function confirmRetainedStagedSelection(
  selection: StagedQualifiedRuntime,
  signal?: AbortSignal,
): Promise<void> {
  const path = selectionPath(selection.binding);
  if (!sameSelection(await readSelection(path), selection))
    throw new Error("The verified stage is no longer the retained selection.");
  signal?.throwIfAborted();
  await syncSelection(path, syncSelectionHierarchy);
  if (!sameSelection(await readSelection(path), selection))
    throw new Error("The verified stage changed during durability confirmation.");
}

export async function retainStagedSelection(
  selection: StagedQualifiedRuntime,
  syncDirectory: (directory: string) => Promise<void> = syncSelectionHierarchy,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const path = selectionPath(selection.binding);
  await makePrivateDirectory(NodePath.dirname(path), { recursive: true });
  const prior = await readSelection(path);
  if (prior !== undefined) {
    if (!sameSelection(prior, selection))
      throw new Error(
        "This native binding already retains a different staged handle; it was preserved.",
      );
    // Replay may follow publication whose fsync reply was lost. Establish durability again.
    signal?.throwIfAborted();
    await syncSelection(path, syncDirectory);
    return;
  }
  await publishSelectionFile(path, selection, () => signal?.throwIfAborted());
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
    const intent = await readReplacementIntent(binding);
    if (intent !== undefined)
      return (await finishReplacement(intent, recovery, host, options)).selection;
  }
  const path = selectionPath(binding);
  const stored = await readSelection(path);
  if (stored === undefined) return undefined;
  const verified = await verifyStagedQualifiedRuntime(
    baseDir,
    activeVersion,
    stored.stagedHandle,
    host,
    options,
  );
  if (!sameSelection(verified, stored))
    throw new Error("The retained staged selection changed; native installation is held.");
  // A prior process could see the pointer before its directory entry was durable.
  if (recovery !== undefined) {
    if (recovery.restoreRetired === undefined) {
      await recovery.assertAvailable(verified);
    } else if (await recovery.restoreRetired(verified)) {
      if ((await readSelection(path)) !== undefined)
        throw new Error("The retired selection pointer could not be confirmed absent.");
      return undefined;
    }
    await confirmRetainedStagedSelection(verified, options.signal);
  }
  return verified;
}

const replacementPath = (binding: QualifiedRuntimeBinding) =>
  `${selectionPath(binding)}.replacement`;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const exactSha = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
const timestamp = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

function isReplacementAuthority(value: unknown): value is StageReplacementAuthority {
  const row = record(value);
  if (row?.kind === "local") return Object.keys(row).length === 1;
  if (
    row === undefined ||
    typeof row.followerEnrollmentId !== "string" ||
    !isUpdateOperationId(row.followerEnrollmentId) ||
    typeof row.continueRunningThreads !== "boolean"
  )
    return false;
  if (row.kind === "reviewed-directive")
    return (
      Object.keys(row).length === 7 &&
      typeof row.directiveId === "string" &&
      isUpdateOperationId(row.directiveId) &&
      exactSha(row.targetSource) &&
      exactSha(row.targetTree) &&
      timestamp(row.issuedAt)
    );
  const leader = record(row.leader);
  return (
    (row.kind === "automatic-leader" || row.kind === "reviewed-leader") &&
    Object.keys(row).length === 4 &&
    leader !== undefined &&
    exactSha(leader.committedSource) &&
    exactSha(leader.committedTree) &&
    timestamp(leader.publishedAt) &&
    (leader.revision === undefined
      ? Object.keys(leader).length === 3
      : Object.keys(leader).length === 4 &&
        typeof leader.revision === "string" &&
        /^[0-9a-f]{64}$/.test(leader.revision))
  );
}

function decodeReplacementIntent(value: unknown): ReplacementIntent | undefined {
  const row = record(value);
  if (typeof row?.operationId !== "string" || !isUpdateOperationId(row.operationId))
    return undefined;
  const previous = decodeStagedQualifiedRuntime(row.previous);
  const next = decodeStagedQualifiedRuntime(row.next);
  if (previous === undefined || next === undefined) return undefined;
  const binding = { operationId: row.operationId, previous, next };
  if (row.schema === 1 && Object.keys(row).length === 4) return { schema: 1, ...binding };
  if (row.schema === 2 && Object.keys(row).length === 5 && isReplacementAuthority(row.authority))
    return { schema: 2, ...binding, authority: row.authority };
  return undefined;
}

export interface StageSelectionReferences {
  /** Handles the current binding's pointer or any replacement intent can still select. */
  readonly referenced: ReadonlySet<string>;
  /** Versions of those same stages. A legacy storage slot is recorded by version, not by handle. */
  readonly versions: ReadonlySet<string>;
  /** Pointer files, by handle, whose binding can no longer become current. */
  readonly stale: ReadonlyMap<string, ReadonlyArray<string>>;
}

/**
 * Keep both sides of an interrupted replacement. Invalid evidence blocks reclamation.
 * Pointers are keyed by their full binding, including the active version, and an install does not
 * remove them, so every version change leaves the old binding's pointer behind. Only pointers whose
 * binding `current` accepts hold their handle; replacement intents always hold both sides.
 */
export async function stageSelectionReferences(
  baseDir: string,
  current: (binding: QualifiedRuntimeBinding) => boolean,
): Promise<StageSelectionReferences> {
  const directory = NodePath.join(baseDir, "runtime", "jones-updates", "selections");
  const stat = await NodeFSP.lstat(directory).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return undefined;
    throw cause;
  });
  if (stat === undefined) return { referenced: new Set(), versions: new Set(), stale: new Map() };
  if (
    !stat.isDirectory() ||
    stat.uid !== NodeOS.userInfo().uid ||
    (stat.mode & 0o022) !== 0 ||
    (await NodeFSP.realpath(directory)) !== directory
  )
    throw new Error("Unknown staged selection directory. Update storage cleanup is held.");
  const entries = await NodeFSP.readdir(directory);
  const handles = new Set<string>();
  const versions = new Set<string>();
  const hold = (stage: StagedQualifiedRuntime) => {
    handles.add(stage.stagedHandle);
    versions.add(stage.receipt.version);
  };
  const stale = new Map<string, string[]>();
  for (const name of entries) {
    const file = NodePath.join(directory, name);
    if (/^[a-f0-9]{64}\.json$/.test(name)) {
      const selection = await readSelection(file);
      if (selection === undefined) continue;
      if (current(selection.binding)) hold(selection);
      else stale.set(selection.stagedHandle, [...(stale.get(selection.stagedHandle) ?? []), file]);
    } else if (/^[a-f0-9]{64}\.json\.replacement$/.test(name)) {
      const intent = await readSelectionFile(file, decodeReplacementIntent);
      if (intent !== undefined) {
        hold(intent.previous);
        hold(intent.next);
      }
    } else if (!/^[a-f0-9]{64}\.json(?:\.replacement)?\.[a-f0-9-]{36}\.tmp$/.test(name)) {
      throw new Error("Unknown staged selection evidence. Update storage cleanup is held.");
    }
  }
  // Establish durability if a previous pointer unlink lost its fsync acknowledgement.
  await syncSelectionHierarchy(directory);
  return { referenced: handles, versions, stale };
}

/**
 * Unlinks pointers reported stale for `handle` before its private payload is removed, so a later
 * return to that binding finds no selection instead of a pointer to deleted bytes. The caller
 * holds the qualified runtime lock; writers only publish the current binding's pointer.
 */
export async function retireStaleStagedSelections(
  handle: string,
  paths: ReadonlyArray<string>,
): Promise<void> {
  for (const path of paths) {
    const stored = await readSelection(path);
    if (stored === undefined) continue;
    if (stored.stagedHandle !== handle)
      throw new Error("A stale staged selection changed during cleanup; it was preserved.");
    await NodeFSP.unlink(path);
  }
  const [first] = paths;
  if (first !== undefined) await syncSelectionHierarchy(NodePath.dirname(first));
}

function assertReplacementBinding(binding: QualifiedRuntimeBinding, intent: ReplacementIntent) {
  if (
    JSON.stringify(binding) !== JSON.stringify(intent.previous.binding) ||
    JSON.stringify(binding) !== JSON.stringify(intent.next.binding) ||
    intent.previous.stagedHandle === intent.next.stagedHandle ||
    intent.previous.receipt.sourceSha === intent.next.receipt.sourceSha
  )
    throw new Error("The staged replacement does not match this exact native binding.");
  const { authority, next } = intent;
  if (authority === undefined || authority.kind === "local") return;
  const [source, tree] =
    authority.kind === "reviewed-directive"
      ? [authority.targetSource, authority.targetTree]
      : [authority.leader.committedSource, authority.leader.committedTree];
  if (source !== next.receipt.sourceSha || tree !== next.receipt.sourceTree)
    throw new Error("The staged replacement differs from its recorded source authority.");
}

async function readReplacementIntent(binding: QualifiedRuntimeBinding) {
  const intent = await readSelectionFile(replacementPath(binding), decodeReplacementIntent);
  if (intent !== undefined) assertReplacementBinding(binding, intent);
  return intent;
}

/** Called with automatic replacement admission held across the enrollment write. */
export async function stageRetirementAuthoritySettled(
  baseDir: string,
  activeVersion: string,
  priorEnrollmentId: string,
  host: Parameters<typeof restoreStagedSelection>[2],
  options: QualifiedDigestOptions,
  proof: Pick<ReplacementRecovery, "retirementRecorded" | "confirmRetirementOrdering">,
): Promise<boolean> {
  const binding = await currentQualifiedRuntimeBinding(baseDir, activeVersion, host, options);
  const intent = await readReplacementIntent(binding);
  if (intent === undefined) return true;
  const { authority, operationId, previous } = intent;
  // Older or local intents lack an enrollment ID, so their unresolved dispatch also holds.
  if (
    authority !== undefined &&
    authority.kind !== "local" &&
    authority.followerEnrollmentId !== priorEnrollmentId
  )
    return true;
  if (await proof.retirementRecorded(operationId, previous)) return true;
  const ordered = await proof.confirmRetirementOrdering?.(operationId);
  // The launcher may have published the receipt while the query was pending.
  return (await proof.retirementRecorded(operationId, previous)) || ordered === true;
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

async function finishReplacement(
  intent: ReplacementIntent,
  recovery: ReplacementRecovery,
  host: Parameters<typeof restoreStagedSelection>[2],
  options: QualifiedDigestOptions,
  attempt?: { readonly beforeRetirement?: () => Promise<void>; readonly replayOnly?: true },
): Promise<{ readonly selection: StagedQualifiedRuntime; readonly refusal?: unknown }> {
  const { operationId, previous, next, authority } = intent;
  const binding = next.binding;
  const path = selectionPath(binding);
  const selected = await readSelection(path);
  const nextSelected = sameSelection(selected, next);
  if (selected !== undefined && !sameSelection(selected, previous) && !nextSelected)
    throw new Error("Another staged selection occupies the replacement binding; it was preserved.");
  const syncDirectory = recovery.syncDirectory ?? syncSelectionHierarchy;
  let recorded = await recovery.retirementRecorded(operationId, previous);
  if (!recorded && attempt?.beforeRetirement === undefined) {
    if (!(await recovery.confirmRetirementOrdering?.(operationId)))
      throw new Error("Staged replacement is held pending ordered native retirement proof.");
    // The barrier drained earlier launcher requests. An exact late receipt still owns replay.
    recorded = await recovery.retirementRecorded(operationId, previous);
  }
  const discardUnused = async (refusal?: unknown) => {
    // Callers have either ordered native absence or this attempt's positive pre-dispatch refusal.
    const retained = await restoreStagedSelection(
      binding.baseDir,
      binding.activeVersion,
      host,
      options,
    );
    if (!sameSelection(retained, previous))
      throw new Error("The unused replacement no longer retains its exact predecessor.");
    await recovery.assertAvailable(previous);
    await syncSelection(path, syncDirectory);
    if (!sameSelection(await readSelection(path), previous))
      throw new Error("The predecessor changed before the unused replacement could be cleared.");
    await clearReplacementIntent(binding, syncDirectory);
    return { selection: previous, refusal };
  };
  if (!recorded && !sameSelection(selected, previous))
    throw new Error("The staged replacement has no matching native retirement receipt.");
  if (
    !recorded &&
    (authority === undefined ||
      attempt?.replayOnly === true ||
      (attempt === undefined && authority.kind !== "automatic-leader"))
  )
    return discardUnused();

  if (!recorded && authority !== undefined && attempt?.beforeRetirement === undefined) {
    try {
      // A withdrawn route can release its unused intent even if B can no longer be verified.
      await recovery.admit(next, authority);
    } catch (cause) {
      return discardUnused(cause);
    }
  }
  await verifyReplacement(next, host, options);
  await recovery.assertAvailable(next);
  if (nextSelected) {
    // The prior dispatch already retired A and published this exact B.
    await syncSelection(path, syncDirectory);
  } else {
    if (recorded) {
      await recovery.retire(retirementFor(intent));
    } else if (authority !== undefined) {
      await verifyReplacement(previous, host, options);
      await recovery.assertAvailable(previous);
      await syncSelection(replacementPath(binding), syncSelectionHierarchy);
      let dispatched = false;
      try {
        await recovery.admit(next, authority, async () => {
          if (!sameSelection(await readSelection(path), previous))
            throw new Error("The exact predecessor changed before native retirement.");
          await attempt?.beforeRetirement?.();
          dispatched = true;
          await recovery.retire(retirementFor(intent));
        });
        if (!dispatched)
          throw new Error("Replacement admission did not dispatch native retirement.");
      } catch (cause) {
        if (dispatched) throw cause;
        return discardUnused(cause);
      }
    }
    // Retirement is irreversible. Complete its selected stage even after the route changes.
    // A later Install still checks current follower policy and host consent.
    await recovery.assertAvailable(next);
    await retainStagedSelection(next, syncDirectory);
  }
  if (!sameSelection(await readSelection(path), next))
    throw new Error("The staged replacement could not be read back.");
  await clearReplacementIntent(binding, syncDirectory);
  return { selection: next };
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
    readonly authority: StageReplacementAuthority;
    readonly beforeIntent?: () => void;
    readonly beforeRetirement?: () => Promise<void>;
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
    schema: 2,
    operationId: retirement.operationId,
    previous,
    next,
    authority: recovery.authority,
  };
  if (!isReplacementAuthority(intent.authority)) throw new Error("Invalid replacement authority.");
  assertReplacementBinding(binding, intent);
  await verifyReplacement(next, host, options);
  await recovery.assertAvailable(next);
  await recovery.admit(next, intent.authority);
  // Older launchers may accept retirement but cannot drain an unanswered request.
  if (
    intent.authority.kind === "automatic-leader" &&
    !(await recovery.retirementRecorded(intent.operationId, previous)) &&
    !(await recovery.confirmRetirementOrdering?.(intent.operationId))
  )
    throw new Error("Automatic staged replacement requires ordered native retirement proof.");
  const path = replacementPath(binding);
  let linked = false;
  let outcome: Awaited<ReturnType<typeof finishReplacement>>;
  try {
    await publishSelectionFile(path, intent, recovery.beforeIntent);
    linked = true;
    outcome = await finishReplacement(intent, recovery, host, options, {
      beforeRetirement: recovery.beforeRetirement ?? (async () => {}),
    });
  } catch (cause) {
    try {
      const retained = await readSelectionFile(path, decodeReplacementIntent);
      if (retained !== undefined && !NodeUtil.isDeepStrictEqual(retained, intent))
        throw new Error("Another staged replacement intent occupies this binding.", { cause });
      if (retained === undefined && !linked) throw cause;
      outcome = await finishReplacement(intent, recovery, host, options, { replayOnly: true });
    } catch (reconciliationFailure) {
      if (reconciliationFailure !== cause || linked) recovery.onUnconfirmed();
      throw cause;
    }
    if (!sameSelection(outcome.selection, next)) throw cause;
  }
  if (!sameSelection(outcome.selection, next))
    throw outcome.refusal ?? new Error("The replacement was withdrawn before native retirement.");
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

async function syncSelectionHierarchy(directory: string): Promise<void> {
  // First retention can create both selections and jones-updates under runtime.
  for (let depth = 0; depth < 3; depth++) {
    await syncSelectionDirectory(directory);
    directory = NodePath.dirname(directory);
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
