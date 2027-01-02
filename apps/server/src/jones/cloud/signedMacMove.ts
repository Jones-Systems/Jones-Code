// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Imported by the detached launcher: Node built-ins only, and never serviceProtocol, which imports the runtime receipts this guards.
// A Mac service host leaves ad-hoc builds only by one supervised approval. It names one source, runs
// out, and is spent by the first install the launcher accepts, whatever that install's outcome.
import {
  ownedDirectory,
  readPrivateJson,
  replacePrivateJson,
} from "@t3tools/shared/jones/privateJournal";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export const SIGNED_MAC_MOVE_FILE = "jones-signed-mac-move.json";
/** Long enough to download, install and watch; short enough that it cannot surprise anyone later. */
export const SIGNED_MAC_MOVE_LIFETIME_MS = 2 * 60 * 60_000;
const SOURCE = /^[a-f0-9]{40}$/;

export interface SignedMacMoveHost {
  readonly baseDir: string;
  readonly environmentId: string;
  readonly activeVersion: string;
  readonly activeSourceSha: string;
}

export interface SignedMacMove extends Omit<SignedMacMoveHost, "baseDir"> {
  readonly schema: 1;
  readonly targetSourceSha: string;
  /** The last install attempt when this was approved. Any later attempt spends the approval. */
  readonly afterUpdateId: string | null;
  readonly approvedAt: string;
  readonly expiresAt: string;
}

export type SignedMacMoveState =
  | { readonly state: "none" }
  | { readonly state: "valid" | "expired" | "used" | "other-host"; readonly move: SignedMacMove };

const movePath = (baseDir: string) => NodePath.join(baseDir, "runtime", SIGNED_MAC_MOVE_FILE);

function decodeMove(value: unknown): SignedMacMove | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const move = value as Record<string, unknown>;
  if (
    move.schema !== 1 ||
    typeof move.environmentId !== "string" ||
    typeof move.activeVersion !== "string" ||
    typeof move.activeSourceSha !== "string" ||
    !SOURCE.test(move.activeSourceSha) ||
    typeof move.targetSourceSha !== "string" ||
    !SOURCE.test(move.targetSourceSha) ||
    (move.afterUpdateId !== null && typeof move.afterUpdateId !== "string") ||
    typeof move.approvedAt !== "string" ||
    !Number.isFinite(Date.parse(move.approvedAt)) ||
    typeof move.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(move.expiresAt))
  )
    return undefined;
  return move as unknown as SignedMacMove;
}

/** The launcher's last accepted install attempt, or null when there was none. */
async function lastUpdateId(baseDir: string): Promise<string | null> {
  const state: unknown = JSON.parse(
    await NodeFSP.readFile(NodePath.join(baseDir, "runtime", "service-state.json"), "utf8"),
  );
  if (typeof state !== "object" || state === null)
    throw new Error("The service state is unreadable.");
  const update = (state as { readonly update?: unknown }).update;
  if (update === undefined) return null;
  const id =
    typeof update === "object" && update !== null
      ? (update as { readonly id?: unknown }).id
      : undefined;
  if (typeof id !== "string") throw new Error("The last install attempt is unreadable.");
  return id;
}

export async function readSignedMacMove(
  host: SignedMacMoveHost,
  now = Date.now(),
): Promise<SignedMacMoveState> {
  const value = await readPrivateJson(movePath(host.baseDir), 4096);
  if (value === null) return { state: "none" };
  const move = decodeMove(value);
  if (move === undefined) throw new Error("The signed build approval is unreadable.");
  if ((await lastUpdateId(host.baseDir)) !== move.afterUpdateId) return { state: "used", move };
  if (
    move.environmentId !== host.environmentId ||
    move.activeVersion !== host.activeVersion ||
    move.activeSourceSha !== host.activeSourceSha
  )
    return { state: "other-host", move };
  return {
    state:
      now >= Date.parse(move.approvedAt) && now < Date.parse(move.expiresAt) ? "valid" : "expired",
    move,
  };
}

/** Why this ad-hoc host may not take the signed build of `targetSourceSha`, if it may not. */
export async function signedMacMoveRefusal(
  host: SignedMacMoveHost,
  targetSourceSha: string,
  now = Date.now(),
): Promise<string | undefined> {
  const approval = await readSignedMacMove(host, now);
  if (approval.state === "valid" && approval.move.targetSourceSha === targetSourceSha)
    return undefined;
  const why = {
    none: "it was not approved",
    valid: "the approval names another source",
    expired: "the approval ran out",
    used: "an install attempt already used the approval",
    "other-host": "the approval belongs to another installed build",
  }[approval.state];
  return `This Mac runs ad-hoc builds and moves to the signed build only once, with approval: ${why}. Run \`t3 jones host signed-build approve\` on this Mac.`;
}

export async function approveSignedMacMove(
  host: SignedMacMoveHost,
  targetSourceSha: string,
  now = Date.now(),
): Promise<SignedMacMove> {
  const move: SignedMacMove = {
    schema: 1,
    environmentId: host.environmentId,
    activeVersion: host.activeVersion,
    activeSourceSha: host.activeSourceSha,
    targetSourceSha,
    afterUpdateId: await lastUpdateId(host.baseDir),
    approvedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SIGNED_MAC_MOVE_LIFETIME_MS).toISOString(),
  };
  if (decodeMove(move) === undefined) throw new Error("The approval does not name one source.");
  await ownedDirectory(NodePath.join(host.baseDir, "runtime"), false);
  await replacePrivateJson(movePath(host.baseDir), move, 4096);
  return move;
}
