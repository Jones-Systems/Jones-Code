// oxlint-disable effecttsgo/node-builtin-import -- reads agy's own records without following links.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  AntigravityChildWorkReadError,
  decodeSwarmRoster,
  instructedSinceReport,
  listInbox,
  readDetachedSubagent,
  readDiskSwarmMembersByConversationId,
  readInbox,
  readParentInbox,
  stoppedByNotice,
  stoppedSwarmWorker,
} from "../../provider/acp/AntigravityChildWork.ts";
import {
  antigravityManagedPath,
  antigravityProfileRoot,
} from "../../provider/acp/AntigravityProfilePaths.ts";

const NATIVE_ID = /^[A-Za-z0-9-]{1,64}$/;
const MAX_CHILDREN = 1_024;
const MAX_ANCESTORS = 5;

const isMissing = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

/** A record's path, or undefined only if it provably does not exist. */
async function findRecord(
  profileRoot: string,
  conversationId: string,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
) {
  const all = ["antigravity-acp", "brain", conversationId, ".system_generated", ...segments];
  const found = await antigravityManagedPath(profileRoot, all, kind);
  if (found !== undefined) return found.path;
  let current = profileRoot;
  for (const segment of all) {
    current = NodePath.join(current, segment);
    try {
      if ((await NodeFSP.lstat(current)).isSymbolicLink()) break;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }
  throw new Error("An agent record cannot be read.");
}

async function readChildIds(profileRoot: string, parentId: string) {
  const directory = await findRecord(profileRoot, parentId, ["subagents"], "directory");
  if (directory === undefined) return [];
  const childIds = (await NodeFSP.readdir(directory))
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length));
  if (childIds.length > MAX_CHILDREN || !childIds.every((id) => NATIVE_ID.test(id)))
    throw new Error("The agent's child records cannot be listed.");
  return childIds;
}

type Roster = Awaited<ReturnType<typeof readDiskSwarmMembersByConversationId>>;

async function readRoster(profileRoot: string, parentId: string): Promise<Roster> {
  const file = await findRecord(profileRoot, parentId, ["swarm", "members.json"], "file");
  if (file === undefined) return new Map();
  const roster = Option.getOrThrow(decodeSwarmRoster(await NodeFSP.readFile(file, "utf8")));
  const members = await readDiskSwarmMembersByConversationId(profileRoot, parentId);
  for (const { conversation_id: id, role } of Object.values(roster.members ?? {})) {
    if (role === "coordinator" || id === parentId) continue;
    if (id === undefined || !members.has(id)) throw new Error("A swarm worker cannot be read.");
  }
  return members;
}

/** Follows the rules of `readAntigravityDetachedChildrenAtWork`, but throws where that skips. */
async function anyMayWork(
  profileRoot: string,
  parentId: string,
  ancestorIds: ReadonlyArray<string> = [],
): Promise<boolean> {
  const family = [...ancestorIds, parentId];
  const childIds = await readChildIds(profileRoot, parentId);
  const roster = await readRoster(profileRoot, parentId);
  if (childIds.length > 0 && family.length > MAX_ANCESTORS) return true;
  for (const [id, member] of roster)
    if (!member.killed && !member.stopped && !childIds.includes(id)) return true;
  let inbox: ReturnType<typeof readParentInbox> | undefined;
  const readParent = () => (inbox ??= readParentInbox(profileRoot, parentId));
  for (const childId of childIds) {
    const record = await readDetachedSubagent(profileRoot, parentId, childId);
    if (record === undefined) throw new Error("A child record cannot be read.");
    if (record.state === "SUBAGENT_STATE_KILLED") continue;
    const member = roster.get(childId);
    if (member !== undefined) {
      if (member.killed || member.stopped) continue;
      if (member.working && (await stoppedSwarmWorker(profileRoot, childId, readParent))) continue;
      return true;
    }
    // Every child is launched through its inbox, so a missing one is not an empty one.
    if ((await listInbox(profileRoot, childId)) === undefined)
      throw new Error("A child inbox cannot be read.");
    const messages = await readInbox(profileRoot, childId);
    const parent = await readParent();
    const mayWork =
      instructedSinceReport(parent.reported, childId, messages, family) ||
      (await anyMayWork(profileRoot, childId, family));
    if (mayWork && !(await stoppedByNotice(profileRoot, childId, messages, parent.stoppedAt)))
      return true;
  }
  return false;
}

/**
 * Whether subagents of this session may still work, for a switch that must not leave a writer
 * behind. Only records that can all be read, or that do not exist, answer no.
 */
export const antigravitySubagentsMayOutliveClose = Effect.fn("jones.antigravitySubagents")(
  function* (input: { readonly profileDirectory: string; readonly sessionId: string }) {
    if (!NATIVE_ID.test(input.sessionId)) return true;
    return yield* Effect.tryPromise({
      try: async () => {
        const profileRoot = await antigravityProfileRoot(input.profileDirectory);
        if (profileRoot === undefined) throw new Error("The agent's profile cannot be read.");
        return await anyMayWork(profileRoot, input.sessionId);
      },
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not rule out running Antigravity subagents", { cause }).pipe(
          Effect.as(true),
        ),
      ),
    );
  },
);
