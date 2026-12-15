// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
// Only the launcher acceptance queue publishes revocations or retires stage pointers.
import { makePrivateDirectory } from "@t3tools/shared/jones/privateUpdateDirectory";
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import type { ServiceUpdateRecord, ServiceUpdateRetirement } from "../../cloud/serviceProtocol.ts";
import {
  readStagedQualifiedReceipt,
  verifyStagedQualifiedRuntime,
  type StagedQualifiedRuntime,
} from "../cloud/qualifiedRuntime.ts";
import { retireStagedSelection, restoreStagedSelection } from "./stagedSelection.ts";
import {
  assertNoUnreconciledUpdateOperations,
  isUpdateOperationId,
  operationBinding,
  reconcileUpdateOperation,
  sameOperationBinding,
  settleAbandonedUpdateOperations,
  type NativeOperationBinding,
} from "./launcherOperation.ts";

interface Revocation {
  readonly schema: 1;
  readonly operationId: string;
  readonly binding: NativeOperationBinding;
}
const bindingKeys = [
  "environmentId",
  "currentVersion",
  "expectedInstalledSource",
  "targetSource",
  "stagedHandle",
  "baseDir",
  "dbPath",
  "targetVersion",
] as const;
const directoryPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", "jones-update-revocations");

async function readRevocation(
  directory: string,
  id: string,
  baseDir: string,
  uid: number,
  durableBinding?: NativeOperationBinding,
): Promise<Revocation> {
  const path = NodePath.join(directory, `${id}.json`);
  const validFile = (stat: NodeFS.Stats) =>
    stat.isFile() && stat.size <= 65536 && stat.uid === uid && (stat.mode & 0o077) === 0;
  if (!validFile(await NodeFSP.lstat(path))) throw new Error("Invalid stage revocation file.");
  const file = await NodeFSP.open(path, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    if (!validFile(await file.stat())) throw new Error("Invalid stage revocation file.");
    const bytes = Buffer.alloc(65537);
    let length = 0;
    while (length < bytes.length) {
      const next = await file.read(bytes, length, bytes.length - length, length);
      if (next.bytesRead === 0) break;
      length += next.bytesRead;
    }
    if (length > 65536) throw new Error("Stage revocation exceeds its byte limit.");
    const row = JSON.parse(bytes.subarray(0, length).toString("utf8")) as Revocation;
    if (
      row?.schema !== 1 ||
      row.operationId !== id ||
      row.binding == null ||
      Object.keys(row.binding).length !== bindingKeys.length ||
      bindingKeys.some((key) => typeof row.binding[key] !== "string" || row.binding[key] === "") ||
      row.binding.baseDir !== baseDir
    )
      throw new Error("Stage revocation binding is unknown; acceptance held.");
    if (durableBinding !== undefined) {
      if (!sameOperationBinding(row.binding, durableBinding))
        throw new Error("Stage revocation differs from the immutable replacement binding.");
      await file.sync();
    }
    return row;
  } finally {
    await file.close();
  }
}

async function readRevocations(
  baseDir: string,
  stagedHandle: string,
  operationId?: string,
  binding?: NativeOperationBinding,
) {
  const path = directoryPath(baseDir);
  let directory: Awaited<ReturnType<typeof NodeFSP.opendir>>;
  let prior: Revocation | undefined;
  let revoked = false;
  let conflictingHandle = false;
  const uid = NodeOS.userInfo().uid;
  try {
    const stat = await NodeFSP.lstat(path);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0)
      throw new Error("Invalid stage revocation directory.");
    directory = await NodeFSP.opendir(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT")
      return { prior, revoked, conflictingHandle };
    throw cause;
  }
  for await (const entry of directory) {
    const name = entry.name;
    const id = String(name).replace(/\.json$/, "");
    if (!entry.isFile() || name !== `${id}.json` || !isUpdateOperationId(id))
      throw new Error("Unknown stage revocation entry.");
    const row = await readRevocation(path, id, baseDir, uid);
    const sameHandle = row.binding.stagedHandle === stagedHandle;
    if (sameHandle && binding !== undefined) {
      if (!sameOperationBinding(row.binding, binding)) conflictingHandle = true;
      if (operationId === undefined) {
        if (prior !== undefined) conflictingHandle = true;
        prior = row;
      }
    }
    if (row.operationId === operationId) prior = row;
    if (sameHandle || row.operationId === operationId) revoked = true;
  }
  return { prior, revoked, conflictingHandle };
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await NodeFSP.open(path, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function publishRevocation(directory: string, row: Revocation): Promise<void> {
  const parent = NodePath.dirname(directory);
  await makePrivateDirectory(directory, { recursive: true });
  await syncDirectory(parent);
  // Interrupted scratch writes remain outside the directory of authoritative records.
  const scratch = NodePath.join(parent, `.jones-revocation-${NodeCrypto.randomUUID()}.tmp`);
  const file = await NodeFSP.open(scratch, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(row) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await NodeFSP.link(scratch, NodePath.join(directory, `${row.operationId}.json`));
  } finally {
    await NodeFSP.unlink(scratch);
  }
  await syncDirectory(directory);
  await syncDirectory(parent);
}

/** Retired payloads remain on disk but can never authorize another delayed install. */
export async function assertStageNotRevoked(
  baseDir: string,
  stagedHandle: string,
  operationId?: string,
): Promise<void> {
  baseDir = await NodeFSP.realpath(baseDir);
  if ((await readRevocations(baseDir, stagedHandle, operationId)).revoked)
    throw new Error(
      "The staged handle was durably retired; stage a new selection before installing.",
    );
}

async function readMatchingStageRevocation(staged: StagedQualifiedRuntime, operationId?: string) {
  if (operationId !== undefined && !isUpdateOperationId(operationId))
    throw new Error("Invalid stage retirement operation ID.");
  const binding = operationBinding(staged);
  const baseDir = await NodeFSP.realpath(binding.baseDir);
  const { prior, conflictingHandle } = await readRevocations(
    baseDir,
    staged.stagedHandle,
    operationId,
    binding,
  );
  if (conflictingHandle || (prior !== undefined && !sameOperationBinding(prior.binding, binding)))
    throw new Error("Stage revocation differs from the immutable replacement binding.");
  return { baseDir, binding, prior };
}

async function confirmRevocation(
  baseDir: string,
  operationId: string,
  binding: NativeOperationBinding,
): Promise<void> {
  const directory = directoryPath(baseDir);
  await readRevocation(directory, operationId, baseDir, NodeOS.userInfo().uid, binding);
  await syncDirectory(directory);
  await syncDirectory(NodePath.dirname(directory));
}

/** A matching visible receipt permits exact replay. The launcher still has to sync it. */
export async function hasNativeStageRevocation(
  operationId: string,
  staged: StagedQualifiedRuntime,
): Promise<boolean> {
  return (await readMatchingStageRevocation(staged, operationId)).prior !== undefined;
}

/** A visible link can precede directory fsync. Only confirmed durability settles the first revoke. */
export async function confirmNativeStageRevocation(
  staged: StagedQualifiedRuntime,
  operationId?: string,
): Promise<string | undefined> {
  const { baseDir, binding, prior } = await readMatchingStageRevocation(staged, operationId);
  if (prior === undefined) return undefined;
  await confirmRevocation(baseDir, prior.operationId, binding);
  return prior.operationId;
}

/** Caller must hold the same launcher transition queue used for native acceptance. */
export async function retireNativeStage(
  baseDir: string,
  activeVersion: string,
  current: ServiceUpdateRecord | undefined,
  input: ServiceUpdateRetirement,
): Promise<void> {
  baseDir = await NodeFSP.realpath(baseDir);
  if (!isUpdateOperationId(input.operationId) || input.currentVersion !== activeVersion)
    throw new Error("Retirement does not match the active operation binding.");
  if ((await reconcileUpdateOperation(baseDir, input.operationId, current)).state !== "absent")
    throw new Error("The operation may have been accepted; retirement held.");
  await settleAbandonedUpdateOperations(baseDir, current);
  await assertNoUnreconciledUpdateOperations(baseDir, current);
  if (current?.status === "pending") throw new Error("An update is pending; retirement held.");
  const staged = await readStagedQualifiedReceipt(baseDir, input.stagedHandle);
  if (staged.binding.baseDir !== baseDir || staged.binding.activeVersion !== activeVersion)
    throw new Error("Retirement does not match the active native environment.");
  const binding = operationBinding(staged);
  if (
    [
      "environmentId",
      "currentVersion",
      "expectedInstalledSource",
      "targetSource",
      "stagedHandle",
    ].some(
      (key) =>
        binding[key as keyof NativeOperationBinding] !==
        input[key as keyof ServiceUpdateRetirement],
    )
  )
    throw new Error("Retirement differs from the immutable staged binding.");
  const { prior, conflictingHandle } = await readRevocations(
    baseDir,
    input.stagedHandle,
    input.operationId,
    binding,
  );
  if (prior !== undefined && !sameOperationBinding(prior.binding, binding))
    throw new Error("Retirement operation ID already names another immutable binding.");
  if (conflictingHandle) throw new Error("Retired stage binding differs; reconciliation required.");
  const confirm = () => confirmRevocation(baseDir, input.operationId, binding);
  // An ambiguous publication may be replayed only after exact readback and fsync.
  if (prior !== undefined) {
    await confirm();
  } else {
    const verified = await verifyStagedQualifiedRuntime(
      baseDir,
      activeVersion,
      input.stagedHandle,
      undefined,
      { mode: "receipt", role: "revocation" },
    );
    if (JSON.stringify(verified) !== JSON.stringify(staged))
      throw new Error("The staged receipt changed before retirement.");
    const selected = await restoreStagedSelection(baseDir, activeVersion);
    if (selected !== undefined && !sameOperationBinding(operationBinding(selected), binding))
      throw new Error("Another staged selection occupies the active binding; retirement held.");
    try {
      await publishRevocation(directoryPath(baseDir), {
        schema: 1,
        operationId: input.operationId,
        binding,
      });
    } catch (cause) {
      await confirm().catch(() => {
        throw cause;
      });
    }
  }
  // Publication must succeed before pointer removal. An interrupted publication
  // remains a fail-closed receipt; it never licenses supersession.
  await retireStagedSelection(baseDir, activeVersion, input);
}
