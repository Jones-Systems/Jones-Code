import type { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  WorktreeMcpHandoffResult,
  WorktreeMcpSetupScriptStatus,
} from "@t3tools/contracts/worktreeMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Path from "effect/Path";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { managedWorktreesDirectories } from "../../worktreesDirectory.ts";
import {
  checkConversationDirectoryPlacement,
  ConversationPlacementError,
  createConversationDirectory,
  placementRefusals,
  disposeConversationDirectory,
  identityChanged,
  inspectConversationDirectory,
  resumeConversationDirectory,
  ownsConversationPath,
  type DirectoryIdentity,
} from "./ConversationDirectory.ts";
import {
  readSource,
  resolveSource,
  type SourceRequest,
  type SourceSnapshot,
} from "./SourceBroker.ts";

export interface Binding extends DirectoryIdentity, SourceSnapshot {
  readonly threadId: string;
  readonly projectId: string;
  readonly state: "conversation" | "attached" | "disposed" | "conversation_dir_nonempty";
  readonly ownerThreadId: string;
}
export interface HandoffRecord {
  readonly revision: number;
  readonly members: readonly string[];
  readonly threadId: string;
  readonly requestId: string;
  readonly request: string;
  readonly commit: string;
  readonly baseRef: string;
  readonly startedFromOrigin: boolean;
  readonly phase:
    | "reserved"
    | "checkout_issued"
    | "checkout_created"
    | "bound"
    | "setup_issued"
    | "setup_done"
    | "continuation_issued"
    | "done";
  readonly path: string | null;
  readonly setup: WorktreeMcpSetupScriptStatus | null;
  readonly result: WorktreeMcpHandoffResult | null;
}
export const BindingRecord = Schema.Struct({
  path: Schema.String,
  device: Schema.String,
  inode: Schema.String,
  commonDirectory: Schema.String,
  commit: Schema.String,
  baseRef: Schema.String,
  threadId: Schema.String,
  projectId: Schema.String,
  ownerThreadId: Schema.String,
  state: Schema.Literals(["conversation", "attached", "disposed", "conversation_dir_nonempty"]),
});
const SnapshotRecord = Schema.Struct({
  commonDirectory: Schema.String,
  commit: Schema.String,
  baseRef: Schema.String,
});
const HandoffRecordSchema = Schema.Struct({
  threadId: Schema.String,
  requestId: Schema.String,
  request: Schema.String,
  commit: Schema.String,
  baseRef: Schema.String,
  startedFromOrigin: Schema.Boolean,
  members: Schema.Array(Schema.String),
  revision: Schema.Int,
  phase: Schema.Literals([
    "reserved",
    "checkout_issued",
    "checkout_created",
    "bound",
    "setup_issued",
    "setup_done",
    "continuation_issued",
    "done",
  ]),
  path: Schema.NullOr(Schema.String),
  setup: Schema.NullOr(WorktreeMcpSetupScriptStatus),
  result: Schema.NullOr(WorktreeMcpHandoffResult),
});
const decodeBinding = Schema.decodeEffect(Schema.fromJsonString(BindingRecord));
const decodeSnapshot = Schema.decodeEffect(Schema.fromJsonString(SnapshotRecord));
export const decodeHandoff = Schema.decodeEffect(Schema.fromJsonString(HandoffRecordSchema));
const encodeBinding = Schema.encodeEffect(Schema.fromJsonString(BindingRecord));
const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(SnapshotRecord));
const encodeHandoff = Schema.encodeEffect(Schema.fromJsonString(HandoffRecordSchema));
const decodeBranch = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ branch: Schema.String })),
);
export const unconfirmedSetup = {
  status: "failed",
  detail: "Project setup is unconfirmed. It may already have run.",
} as const;
export const setupNote = (setup: WorktreeMcpSetupScriptStatus | null) =>
  setup?.status === "failed"
    ? `${setup.detail} Check the checkout before relying on it. Do not blindly repeat setup.`
    : "";

// The caller binds last. A committed resume therefore proves all shared checkouts were
// bound, even if the process died before recording the caller's attachment or setup.
export const recoverCommittedHandoff = Effect.fn("ConversationPolicy.recoverCommittedHandoff")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId, commandKey: string) {
    const [row] = yield* sql<{ record: string }>`
    SELECT record FROM jones_conversation_handoffs
    WHERE thread_id = COALESCE((
      SELECT json_extract(binding, '$.ownerThreadId') FROM jones_conversation_bindings
      WHERE thread_id = ${threadId}
    ), ${threadId})`;
    if (row === undefined) return unconfirmedSetup;
    const record = yield* decodeHandoff(row.record);
    if (
      commandKey !==
        `conversation-handoff:${encodeURIComponent(threadId)}:${encodeURIComponent(record.requestId)}` ||
      record.path === null
    )
      return unconfirmedSetup;
    if (record.phase === "done") return record.setup;
    const setup =
      record.setup ??
      (record.phase === "setup_issued"
        ? unconfirmedSetup
        : ({
            status: "failed",
            detail: "Project setup did not run before the handoff was interrupted.",
          } as const));
    const { branch } = yield* decodeBranch(record.request);
    const result: WorktreeMcpHandoffResult = {
      worktreePath: record.path,
      branch,
      baseRef: record.baseRef,
      startedFromOrigin: record.startedFromOrigin,
      setupScript: setup,
      continuation: { status: "scheduled", delivery: "queued" },
      note: `Recovered the checkout at ${record.commit}. Continuation scheduled. ${setupNote(setup)}`,
    };
    const next = yield* encodeHandoff({
      ...record,
      setup,
      result,
      phase: "done",
      revision: record.revision + 1,
    });
    if (record.phase === "checkout_created")
      yield* sql`UPDATE jones_conversation_bindings SET binding=json_set(binding, '$.state', 'attached')
      WHERE thread_id=${threadId} AND json_extract(binding,'$.state')='conversation'`;
    yield* sql`UPDATE jones_conversation_handoffs SET record=${next}
    WHERE thread_id=${record.threadId} AND record=${row.record}`;
    return setup;
  },
  (effect, sql) => effect.pipe(sql.withTransaction),
);

export class ConversationWorkspaceError extends Schema.TaggedError<ConversationWorkspaceError>()(
  "ConversationWorkspaceError",
  {
    reason: Schema.Literals([
      "storage",
      "source",
      "placement",
      "attach_required",
      "handoff_conflict",
      "handoff_unknown",
      "directory_nonempty",
      "shared_directory_busy",
    ]),
    threadId: Schema.String,
    placementRule: Schema.optional(
      Schema.Literals([
        "excluded_root",
        "git_checkout",
        "system_temp",
        "invalid_root",
        "reserved_root_registered",
      ]),
    ),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    if (this.reason === "shared_directory_busy")
      return "This thread's private folder has to be replaced, but an agent is still working in it. Wait for that work to finish, then send the message again.";
    return this.placementRule === undefined
      ? `Conversation workspace: ${this.reason}.`
      : `${placementRefusals[this.placementRule]}.`;
  }
}
const isConversationWorkspaceError = Schema.is(ConversationWorkspaceError);
const worktreePath =
  "CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END";
// Runs twice per launch on the only write connection. Repeating the exact
// expression of orchestration_v2_projection_threads_worktree_lookup_idx answers
// it from that index; any other form parses every thread's payload.
export const registeredCheckoutsQuery = `SELECT DISTINCT ${worktreePath} AS root
  FROM orchestration_v2_projection_threads
  WHERE deleted_at IS NULL AND ${worktreePath} IS NOT NULL`;
const decodeBindingOwner = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ id: Schema.String, projectId: Schema.String })),
);

const io = <A>(
  threadId: string,
  reason: ConversationWorkspaceError["reason"],
  run: () => Promise<A>,
) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      cause instanceof ConversationPlacementError
        ? new ConversationWorkspaceError({
            threadId,
            reason: "placement",
            placementRule: cause.rule,
            cause,
          })
        : new ConversationWorkspaceError({ threadId, reason, cause }),
  });

export const FailedLaunchCleanup = Context.Reference<DateTime.Utc | undefined>(
  "jones/conversationWorkspace/FailedLaunchCleanup",
  { defaultValue: () => undefined },
);

export interface ConversationAllocationInput {
  readonly threadId: string;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly baseRef?: string;
  readonly excluded?: readonly string[];
  readonly reopenRetired?: boolean;
}

export const ParentConversation = Context.Reference<string | undefined>(
  "jones/conversationWorkspace/ParentConversation",
  { defaultValue: () => undefined },
);

export const CurrentHandoffBinding = Context.Reference<CommandId | undefined>(
  "jones/conversationWorkspace/CurrentHandoffBinding",
  { defaultValue: () => undefined },
);

// Older versions persisted this transient refusal as a final command receipt.
export const backgroundWorkRefusal =
  "The current session is still running background agents or commands, and this change would end them. Wait for them to finish, or press Stop, then try again.";

export class HandoffBlocked extends Schema.TaggedError<
  HandoffBlocked,
  { readonly brand: unique symbol }
>()("HandoffBlocked", {
  threadId: Schema.String,
  reason: Schema.Literals(["busy", "unavailable"]),
  blocker: Schema.String,
}) {
  override get message(): string {
    const reason =
      this.reason === "busy"
        ? "The provider reports running background work."
        : "The provider could not confirm whether background work has finished.";
    return `Checkout preserved. Cannot attach thread ${this.threadId}. ${reason} ${this.blocker} Retry t3_worktree_handoff with the same clientRequestId and inputs once the session is idle.`;
  }
}

export const isHandoffBlocked = Schema.is(HandoffBlocked);

export interface TurnDirectoryInput {
  readonly threadId: string;
  /** Where the thread's current provider session was opened. */
  readonly sessionCwd: string | null;
  /** Whether a provider still runs work for this thread after its turn ended. */
  readonly hasBackgroundWork: (threadId: string) => Effect.Effect<boolean>;
}

export interface TurnDirectory {
  /** A folder this thread has left, where its provider session may still run. */
  readonly previousPath: string | null;
  /** The folder this call replaced. Its contents were not touched. */
  readonly replaced: {
    readonly path: string;
    readonly reason: "conversation_dir_nonempty" | "absent" | "replaced";
  } | null;
}

type TurnAttachment = (
  threadId: ThreadId,
  runId: string,
  text: string,
  attachments: ReadonlyArray<ChatAttachment>,
) => Effect.Effect<void, ConversationWorkspaceError>;

export class ConversationPolicy extends Context.Service<
  ConversationPolicy,
  {
    readonly registerTurnAttachment: (attach: TurnAttachment) => Effect.Effect<void>;
    readonly attachForTurn: (
      threadId: ThreadId,
      runId: string,
      text: string,
      attachments: ReadonlyArray<ChatAttachment>,
    ) => Effect.Effect<void, ConversationWorkspaceError>;
    readonly lookup: (
      threadId: string,
    ) => Effect.Effect<Binding | null, ConversationWorkspaceError>;
    readonly preflight: (
      input: ConversationAllocationInput,
    ) => Effect.Effect<void, ConversationWorkspaceError>;
    readonly allocate: (
      input: ConversationAllocationInput,
      onUnboundFailure?: Effect.Effect<void>,
    ) => Effect.Effect<Binding, ConversationWorkspaceError>;
    readonly fallback: (
      threadId: string,
      driver: string,
      reason: string,
    ) => Effect.Effect<void, ConversationWorkspaceError>;
    readonly sharing: (
      threadId: string,
    ) => Effect.Effect<readonly string[], ConversationWorkspaceError>;
    readonly inherit: (
      threadId: string,
      parentThreadId: string,
    ) => Effect.Effect<void, ConversationWorkspaceError>;
    /** Moves the thread to a new empty folder when its current one can no longer host a turn. */
    readonly prepareTurnDirectory: (
      input: TurnDirectoryInput,
    ) => Effect.Effect<TurnDirectory, ConversationWorkspaceError>;
    readonly startTurn: (
      threadId: string,
      runId: string,
    ) => Effect.Effect<{ binding: Binding; context: string } | null, ConversationWorkspaceError>;
    readonly snapshot: (
      threadId: string,
    ) => Effect.Effect<SourceSnapshot, ConversationWorkspaceError>;
    readonly readHandoff: (
      threadId: string,
    ) => Effect.Effect<HandoffRecord | null, ConversationWorkspaceError>;
    readonly source: (
      threadId: string,
      request: SourceRequest,
    ) => Effect.Effect<{ commit: string; content: string }, ConversationWorkspaceError>;
    readonly ownsPath: (cwd: string | null) => boolean;
    readonly acceptsCwd: (
      threadId: string,
      cwd: string | null,
    ) => Effect.Effect<boolean, ConversationWorkspaceError>;
    readonly markAttached: (threadId: string) => Effect.Effect<void, ConversationWorkspaceError>;
    readonly dispose: (
      threadId: string,
      attached: boolean,
    ) => Effect.Effect<string | null, ConversationWorkspaceError>;
    readonly assertAttached: (
      threadId: string,
      cwd?: string,
    ) => Effect.Effect<void, ConversationWorkspaceError>;
    readonly reserveHandoff: (input: {
      threadId: string;
      requestId: string;
      request: string;
      commit: string;
      baseRef: string;
      startedFromOrigin: boolean;
      members?: readonly string[];
    }) => Effect.Effect<HandoffRecord, ConversationWorkspaceError>;
    readonly updateHandoff: (
      record: HandoffRecord,
      patch: Partial<Pick<HandoffRecord, "phase" | "path" | "setup" | "result">>,
    ) => Effect.Effect<HandoffRecord, ConversationWorkspaceError>;
  }
>()("t3/jones/conversationWorkspace/ConversationPolicy") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;
  const paths = yield* Path.Path;
  const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const home = yield* HostProcess.HomeDirectory;
  // Registration breaks the construction cycle: ThreadManagement owns the
  // orchestrator which constructs ProviderTurnStart before WorktreeMcpService.
  // No attachment can run until the outer production service layer is ready.
  let turnAttachment: TurnAttachment | undefined;
  const directoryLocks = yield* KeyedLock.make<string>();
  const wrap = (threadId: string) =>
    Effect.mapError((cause: unknown) =>
      isConversationWorkspaceError(cause)
        ? cause
        : new ConversationWorkspaceError({ threadId, reason: "storage", cause }),
    );
  const lookup = Effect.fn("ConversationPolicy.lookup")(
    function* (threadId: string) {
      const rows = yield* sql<{
        binding: string;
      }>`SELECT binding FROM jones_conversation_bindings WHERE thread_id = ${threadId}`;
      return rows[0] === undefined ? null : yield* decodeBinding(rows[0].binding);
    },
    (effect, threadId) => effect.pipe(NodeSqliteClient.readOnly, wrap(threadId)),
  );
  // Threads that share a folder share its owner, so one lock orders every change to that folder.
  const withFolderLock = <A, E, R>(threadId: string, effect: Effect.Effect<A, E, R>) =>
    lookup(threadId).pipe(
      Effect.flatMap((binding) =>
        directoryLocks.withLock(binding?.ownerThreadId ?? threadId, effect),
      ),
    );
  const assertOwner = Effect.fn("ConversationPolicy.assertOwner")(function* (input: {
    readonly threadId: string;
    readonly projectId: string;
  }) {
    const owners = yield* sql<{
      payload_json: string;
    }>`SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id=${input.threadId} AND deleted_at IS NULL`;
    const owner =
      owners[0] === undefined ? null : yield* decodeBindingOwner(owners[0].payload_json);
    if (owner?.id !== input.threadId || owner.projectId !== input.projectId)
      return yield* new ConversationWorkspaceError({ threadId: input.threadId, reason: "storage" });
  });
  const save = Effect.fn("ConversationPolicy.save")(
    function* (binding: Binding) {
      yield* assertOwner(binding);
      yield* sql`INSERT INTO jones_conversation_bindings(thread_id,binding) VALUES(${binding.threadId},${yield* encodeBinding(binding)}) ON CONFLICT(thread_id) DO UPDATE SET binding=excluded.binding`;
    },
    (effect, binding) => effect.pipe(sql.withTransaction, wrap(binding.threadId)),
  );
  const resolvePlacement = Effect.fn("ConversationPolicy.resolvePlacement")(function* (
    input: ConversationAllocationInput,
  ) {
    const snapshot = yield* io(input.threadId, "source", () =>
      resolveSource(input.projectRoot, input.baseRef),
    );
    const projectRoots = yield* sql<{
      root: string;
    }>`SELECT workspace_root AS root FROM projection_projects WHERE deleted_at IS NULL`;
    const checkoutRoots = yield* sql.unsafe<{ root: string }>(registeredCheckoutsQuery);
    const settings =
      settingsService._tag === "Some"
        ? yield* settingsService.value.getSettings
        : { worktreesDirectory: "", previousWorktreesDirectories: [] };
    const excluded = [
      input.projectRoot,
      snapshot.commonDirectory,
      ...managedWorktreesDirectories(settings, config.worktreesDir, paths, home),
      ...(input.excluded ?? []),
    ];
    const registered = [
      ...projectRoots.map((row) => row.root),
      ...checkoutRoots.map((row) => row.root),
    ];
    return { snapshot, excluded, registered };
  });
  const preflight = Effect.fn("ConversationPolicy.preflight")(
    function* (input: ConversationAllocationInput) {
      if ((yield* lookup(input.threadId)) !== null) return;
      const { excluded, registered } = yield* resolvePlacement(input);
      yield* io(input.threadId, "storage", () =>
        checkConversationDirectoryPlacement(config.stateDir, excluded, registered),
      );
    },
    (effect, input) => effect.pipe(wrap(input.threadId)),
  );
  // Removes a new folder only while it is empty and no binding names it.
  const discardUnpublished = (threadId: string, directory: DirectoryIdentity) =>
    lookup(threadId).pipe(
      Effect.flatMap((persisted) =>
        persisted?.path === directory.path
          ? Effect.succeed("retained" as const)
          : io(threadId, "storage", () => disposeConversationDirectory(directory)),
      ),
      Effect.tap((outcome) =>
        outcome === "conversation_dir_nonempty"
          ? Effect.logError("conversation_dir_nonempty", {
              threadId,
              path: directory.path,
              owner: threadId,
            })
          : Effect.void,
      ),
      Effect.catch((cause) =>
        Effect.logError("conversation_directory_cleanup_unknown", {
          threadId,
          path: directory.path,
          owner: threadId,
          cause,
        }),
      ),
    );
  const allocate = Effect.fn("ConversationPolicy.allocate")(function* (
    input: ConversationAllocationInput,
  ) {
    yield* assertOwner(input);
    const previous = yield* lookup(input.threadId);
    const reopening =
      input.reopenRetired === true &&
      (previous?.state === "attached" || previous?.state === "disposed");
    if (previous !== null && !reopening) return previous;
    const { snapshot, excluded, registered } = yield* resolvePlacement(input);
    const directory = yield* io(input.threadId, "storage", () =>
      createConversationDirectory(config.stateDir, excluded, registered),
    );
    const binding: Binding = {
      ...directory,
      ...snapshot,
      threadId: input.threadId,
      projectId: input.projectId,
      ownerThreadId: input.threadId,
      state: "conversation",
    };
    const publish = reopening
      ? Effect.gen(function* () {
          const current = yield* lookup(input.threadId);
          if (current?.path !== previous.path || current.state !== previous.state)
            return yield* new ConversationWorkspaceError({
              threadId: input.threadId,
              reason: "handoff_conflict",
            });
          const rows = yield* sql<{
            record: string;
          }>`SELECT record FROM jones_conversation_handoffs WHERE thread_id=${input.threadId}`;
          const handoff = rows[0] === undefined ? null : yield* decodeHandoff(rows[0].record);
          if (handoff !== null && handoff.phase !== "done")
            return yield* new ConversationWorkspaceError({
              threadId: input.threadId,
              reason: "handoff_conflict",
            });
          if (handoff !== null)
            yield* sql`DELETE FROM jones_conversation_handoffs WHERE thread_id=${input.threadId}`;
          yield* save(binding);
        }).pipe(sql.withTransaction, wrap(input.threadId))
      : save(binding);
    yield* publish.pipe(Effect.onError(() => discardUnpublished(input.threadId, directory)));
    return binding;
  });
  const inherit = Effect.fn("ConversationPolicy.inherit")(function* (
    threadId: string,
    parentThreadId: string,
  ) {
    if ((yield* lookup(threadId)) !== null) return;
    const binding = yield* lookup(parentThreadId);
    if (binding !== null) {
      const handoff = yield* readHandoff(binding.ownerThreadId);
      if (handoff !== null && handoff.phase !== "done")
        return yield* new ConversationWorkspaceError({ threadId, reason: "attach_required" });
      yield* save({ ...binding, threadId });
    }
  });
  const sharing = Effect.fn("ConversationPolicy.sharing")(
    function* (threadId: string) {
      const binding = yield* lookup(threadId);
      if (binding === null) return [threadId];
      const rows = yield* sql<{
        thread_id: string;
      }>`SELECT b.thread_id FROM jones_conversation_bindings b JOIN orchestration_v2_projection_threads t ON t.thread_id=b.thread_id WHERE json_extract(b.binding, '$.path')=${binding.path} AND t.deleted_at IS NULL ORDER BY b.thread_id`;
      return rows.map((row) => row.thread_id);
    },
    (effect, threadId) => effect.pipe(wrap(threadId)),
  );
  /** The threads still assigned to a folder. Attached and deleted ones have left it. */
  const folderMembers = Effect.fn("ConversationPolicy.folderMembers")(function* (path: string) {
    // A start that has not taken this folder yet reads its binding again under the folder lock,
    // so only a start that recorded its turn here counts as working in it.
    const rows = yield* sql<{ binding: string; working: number }>`
      SELECT b.binding, EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id=b.thread_id AND (
          r.status IN ('running','waiting')
          OR (r.status IN ('preparing','starting') AND r.run_id=b.active_run_id))
      ) AS working
      FROM jones_conversation_bindings b
      JOIN orchestration_v2_projection_threads t ON t.thread_id=b.thread_id
      WHERE json_extract(b.binding, '$.path')=${path}
        AND json_extract(b.binding, '$.state') != 'attached' AND t.deleted_at IS NULL
      ORDER BY b.thread_id`;
    return yield* Effect.forEach(rows, (row) =>
      decodeBinding(row.binding).pipe(
        Effect.map((binding) => ({ binding, working: row.working === 1 })),
      ),
    );
  });
  const prepareTurnDirectory = Effect.fn("ConversationPolicy.prepareTurnDirectory")(
    function* (input: TurnDirectoryInput) {
      const { threadId } = input;
      const binding = yield* lookup(threadId);
      const unchanged: TurnDirectory = { previousPath: null, replaced: null };
      if (binding === null || binding.state === "attached") return unchanged;
      const disk = yield* io(threadId, "storage", () => inspectConversationDirectory(binding));
      if (disk === "empty" || (disk === "absent" && binding.state !== "conversation")) {
        // Settlement kept this folder for files that are gone now. Reopen it like any settled one.
        if (binding.state === "conversation_dir_nonempty")
          yield* save({ ...binding, state: "disposed" });
        if (input.sessionCwd === null || input.sessionCwd === binding.path) return unchanged;
        // An interrupted start can have moved the thread without ending its old session.
        const left = yield* sql`SELECT 1 FROM jones_conversation_obligations
          WHERE path=${input.sessionCwd} AND thread_id=${binding.ownerThreadId}`;
        return left.length === 0 ? unchanged : { ...unchanged, previousPath: input.sessionCwd };
      }
      const busy = new ConversationWorkspaceError({ threadId, reason: "shared_directory_busy" });
      const idleMembers = Effect.fn("ConversationPolicy.idleMembers")(function* () {
        const members = yield* folderMembers(binding.path);
        if (members.some((member) => member.working && member.binding.threadId !== threadId))
          return yield* busy;
        return members;
      });
      for (const member of yield* idleMembers())
        if (yield* input.hasBackgroundWork(member.binding.threadId)) return yield* busy;
      const { excluded, registered } = yield* resolvePlacement({
        threadId,
        projectId: binding.projectId,
        projectRoot: binding.commonDirectory,
        baseRef: binding.baseRef,
      });
      const publish = Effect.fn("ConversationPolicy.publishTurnDirectory")(
        function* (directory: DirectoryIdentity) {
          const members = yield* idleMembers();
          if (!members.some((member) => member.binding.threadId === threadId))
            return yield* new ConversationWorkspaceError({ threadId, reason: "handoff_conflict" });
          yield* sql`INSERT INTO jones_conversation_obligations(thread_id,path,reason)
            VALUES(${binding.ownerThreadId},${binding.path},${disk}) ON CONFLICT(path) DO NOTHING`;
          // Every sharer moves, so a later worktree handoff still finds the whole group.
          for (const { binding: member } of members)
            yield* save({
              ...member,
              ...directory,
              state:
                member.threadId === threadId
                  ? "conversation"
                  : member.state === "conversation_dir_nonempty"
                    ? "disposed"
                    : member.state,
            });
        },
        (effect) => effect.pipe(sql.withTransaction),
      );
      yield* io(threadId, "storage", () =>
        createConversationDirectory(config.stateDir, excluded, registered),
      ).pipe(
        Effect.flatMap((directory) =>
          publish(directory).pipe(Effect.onError(() => discardUnpublished(threadId, directory))),
        ),
        Effect.uninterruptible,
      );
      yield* Effect.logWarning("conversation_directory_replaced", {
        threadId,
        owner: binding.ownerThreadId,
        reason: disk,
      });
      const replaced: TurnDirectory = {
        previousPath: binding.path,
        replaced: { path: binding.path, reason: disk },
      };
      return replaced;
    },
    (effect, { threadId }) => effect.pipe(wrap(threadId)),
  );
  const startTurn = Effect.fn("ConversationPolicy.startTurn")(
    function* (threadId: string, runId: string) {
      let binding = yield* lookup(threadId);
      if (binding === null || binding.state === "attached") return null;
      if (binding.state === "disposed") {
        const resumed = yield* io(threadId, "storage", () => resumeConversationDirectory(binding!));
        binding = { ...binding, ...resumed, state: "conversation" };
        yield* save(binding);
      }
      const turnBinding = binding;
      const directoryState = yield* io(threadId, "storage", () =>
        inspectConversationDirectory(turnBinding),
      );
      if (
        directoryState === "conversation_dir_nonempty" ||
        binding.state === "conversation_dir_nonempty"
      )
        return yield* new ConversationWorkspaceError({ threadId, reason: "directory_nonempty" });
      if (directoryState !== "empty")
        return yield* new ConversationWorkspaceError({
          threadId,
          reason: "storage",
          ...(directoryState === "replaced" ? { cause: new Error(identityChanged) } : {}),
        });
      const previous = yield* sql<{
        snapshot: string;
      }>`SELECT snapshot FROM jones_conversation_turns WHERE run_id=${runId} AND thread_id=${threadId}`;
      const snapshot =
        previous[0] === undefined
          ? yield* io(threadId, "source", () =>
              resolveSource(turnBinding.commonDirectory, turnBinding.baseRef),
            )
          : yield* decodeSnapshot(previous[0].snapshot);
      yield* Effect.gen(function* () {
        yield* sql`INSERT OR IGNORE INTO jones_conversation_turns(run_id,thread_id,snapshot) VALUES(${runId},${threadId},${yield* encodeSnapshot(snapshot)})`;
        yield* sql`UPDATE jones_conversation_bindings SET active_run_id=${runId} WHERE thread_id=${threadId}`;
      }).pipe(sql.withTransaction);
      const instructions: string[] = [];
      const rootListing = yield* io(threadId, "source", () =>
        readSource(snapshot, { operation: "list" }),
      );
      for (const file of ["AGENTS.md", "CLAUDE.md"]) {
        const exists = rootListing.split("\0").some((entry) => entry.endsWith(`\t${file}`));
        if (exists) instructions.push(file);
      }
      return {
        binding: { ...turnBinding, ...snapshot },
        context: `Conversation workspace: cwd ${turnBinding.path}. Source commit ${snapshot.commit} (base ${snapshot.baseRef}), recorded for run ${runId}. Read source with t3_source_read, t3_source_list, t3_source_search and t3_source_history. Root instructions at this commit: ${instructions.join(", ") || "none"}; read them through t3_source_read. If you know you will write, attach early, before long work. Before writing or opening a terminal, call t3_worktree_handoff with a stable clientRequestId. It checks out this recorded commit and ends this turn. The thread resumes automatically in the new worktree. If background work blocks attachment, wait for it to finish and repeat the same request. You can delegate before attachment with a new child worktree (workspaceStrategy.type "worktree" or isolation "worktree"). Project instructions and memory are not automatically loaded in this directory. This is not an OS or provider filesystem barrier.`,
      };
    },
    (effect, threadId) => effect.pipe(wrap(threadId)),
  );
  const snapshot = Effect.fn("ConversationPolicy.snapshot")(
    function* (threadId: string) {
      const rows = yield* sql<{
        snapshot: string;
      }>`SELECT t.snapshot FROM jones_conversation_turns t JOIN jones_conversation_bindings b ON b.active_run_id=t.run_id AND b.thread_id=t.thread_id WHERE b.thread_id=${threadId}`;
      if (rows[0]) return yield* decodeSnapshot(rows[0].snapshot);
      const binding = yield* lookup(threadId);
      if (binding === null)
        return yield* new ConversationWorkspaceError({ threadId, reason: "source" });
      return {
        commonDirectory: binding.commonDirectory,
        commit: binding.commit,
        baseRef: binding.baseRef,
      };
    },
    (effect, threadId) => effect.pipe(wrap(threadId)),
  );
  const source = Effect.fn("ConversationPolicy.source")(function* (
    threadId: string,
    request: SourceRequest,
  ) {
    const recorded = yield* snapshot(threadId);
    return {
      commit: recorded.commit,
      content: yield* io(threadId, "source", () => readSource(recorded, request)),
    };
  });
  const dispose = Effect.fn("ConversationPolicy.dispose")(
    function* (threadId: string, attached: boolean) {
      const binding = yield* lookup(threadId);
      if (binding === null || (binding.state === "attached" && !attached)) return null;
      // Shared delegates keep the directory until every binding has attached or settled.
      const peers =
        yield* sql`SELECT 1 FROM jones_conversation_bindings WHERE thread_id != ${threadId} AND json_extract(binding, '$.path') = ${binding.path} AND json_extract(binding, '$.state') NOT IN ('attached','disposed') LIMIT 1`;
      const shared = peers.length !== 0;
      const outcome = shared
        ? "shared"
        : yield* io(threadId, "storage", () => disposeConversationDirectory(binding));
      const state = attached
        ? "attached"
        : outcome === "conversation_dir_nonempty"
          ? "conversation_dir_nonempty"
          : "disposed";
      yield* save({ ...binding, state });
      if (outcome === "conversation_dir_nonempty") {
        yield* sql`INSERT INTO jones_conversation_obligations(thread_id,path,reason) VALUES(${binding.ownerThreadId},${binding.path},'conversation_dir_nonempty') ON CONFLICT(path) DO NOTHING`;
        yield* Effect.logWarning("conversation_dir_nonempty", {
          threadId,
          owner: binding.ownerThreadId,
          path: binding.path,
        });
      }
      return outcome;
    },
    (effect, threadId) => effect.pipe(wrap(threadId)),
  );
  const assertAttached = Effect.fn("ConversationPolicy.assertAttached")(function* (
    threadId: string,
    cwd?: string,
  ) {
    const binding = yield* lookup(threadId);
    if (
      ownsConversationPath(config.stateDir, cwd ?? null) ||
      (binding !== null && binding.state !== "attached")
    )
      return yield* new ConversationWorkspaceError({ threadId, reason: "attach_required" });
  });
  const readHandoff = Effect.fn("ConversationPolicy.readHandoff")(
    function* (threadId: string) {
      const rows = yield* sql<{
        record: string;
      }>`SELECT record FROM jones_conversation_handoffs WHERE thread_id=${threadId}`;
      return rows[0] === undefined ? null : yield* decodeHandoff(rows[0].record);
    },
    (effect, threadId) => effect.pipe(wrap(threadId)),
  );
  const reserveHandoff = Effect.fn("ConversationPolicy.reserveHandoff")(
    function* (input: {
      threadId: string;
      requestId: string;
      request: string;
      commit: string;
      baseRef: string;
      startedFromOrigin: boolean;
      members?: readonly string[];
    }) {
      const rows = yield* sql<{
        record: string;
      }>`SELECT record FROM jones_conversation_handoffs WHERE thread_id=${input.threadId}`;
      if (rows[0]) {
        const record = yield* decodeHandoff(rows[0].record);
        if (record.requestId !== input.requestId || record.request !== input.request)
          return yield* new ConversationWorkspaceError({
            threadId: input.threadId,
            reason: "handoff_conflict",
          });
        return record;
      }
      const record: HandoffRecord = {
        ...input,
        members: input.members ?? [input.threadId],
        revision: 0,
        phase: "reserved",
        path: paths.join(
          config.worktreesDir,
          `conversation-${yield* random.uuidV4().pipe(Effect.orDie)}`,
        ),
        setup: null,
        result: null,
      };
      yield* sql`INSERT INTO jones_conversation_handoffs(thread_id,record) VALUES(${input.threadId},${yield* encodeHandoff(record)})`;
      return record;
    },
    (effect, input) => effect.pipe(sql.withTransaction, wrap(input.threadId)),
  );
  const updateHandoff = Effect.fn("ConversationPolicy.updateHandoff")(
    function* (
      record: HandoffRecord,
      patch: Partial<Pick<HandoffRecord, "phase" | "path" | "setup" | "result">>,
    ) {
      const next = { ...record, ...patch, revision: record.revision + 1 };
      const rows =
        yield* sql`UPDATE jones_conversation_handoffs SET record=${yield* encodeHandoff(next)} WHERE thread_id=${record.threadId} AND json_extract(record, '$.revision')=${record.revision} RETURNING thread_id`;
      if (rows.length !== 1)
        return yield* new ConversationWorkspaceError({
          threadId: record.threadId,
          reason: "handoff_conflict",
        });
      return next;
    },
    (effect, record) => effect.pipe(wrap(record.threadId)),
  );
  const acceptsCwd = Effect.fn("ConversationPolicy.acceptsCwd")(function* (
    threadId: string,
    cwd: string | null,
  ) {
    const binding = yield* lookup(threadId);
    if (
      binding === null ||
      binding.threadId !== threadId ||
      binding.state !== "conversation" ||
      binding.path !== cwd
    )
      return false;
    return (
      (yield* io(threadId, "storage", () => inspectConversationDirectory(binding))) === "empty"
    );
  });
  const markAttached = Effect.fn("ConversationPolicy.markAttached")(function* (threadId: string) {
    const binding = yield* lookup(threadId);
    if (binding !== null) yield* save({ ...binding, state: "attached" });
  });
  return ConversationPolicy.of({
    registerTurnAttachment: Effect.fn("ConversationPolicy.registerTurnAttachment")((attach) =>
      Effect.sync(() => {
        turnAttachment = attach;
      }),
    ),
    attachForTurn: Effect.fn("ConversationPolicy.attachForTurn")(
      (threadId, runId, text, attachments) =>
        Effect.suspend(() =>
          turnAttachment === undefined
            ? Effect.fail(new ConversationWorkspaceError({ threadId, reason: "attach_required" }))
            : turnAttachment(threadId, runId, text, attachments).pipe(wrap(threadId)),
        ),
    ),
    ownsPath: (cwd) => ownsConversationPath(config.stateDir, cwd),
    lookup,
    sharing,
    preflight,
    allocate: Effect.fn("ConversationPolicy.allocate")((input, onUnboundFailure) =>
      directoryLocks.withLock(
        input.threadId,
        allocate(input).pipe(
          wrap(input.threadId),
          Effect.tapError(() =>
            onUnboundFailure === undefined
              ? Effect.void
              : lookup(input.threadId).pipe(
                  Effect.matchEffect({
                    onFailure: (cause) =>
                      Effect.logError(
                        "Conversation binding outcome is unresolved after launch failure",
                        {
                          threadId: input.threadId,
                          cause,
                        },
                      ),
                    onSuccess: (binding) => (binding === null ? onUnboundFailure : Effect.void),
                  }),
                ),
          ),
          Effect.uninterruptible,
        ),
      ),
    ),
    inherit: Effect.fn("ConversationPolicy.inherit")((threadId, parentThreadId) =>
      withFolderLock(parentThreadId, inherit(threadId, parentThreadId)),
    ),
    prepareTurnDirectory: Effect.fn("ConversationPolicy.prepareTurnDirectory")((input) =>
      withFolderLock(input.threadId, prepareTurnDirectory(input)),
    ),
    startTurn: Effect.fn("ConversationPolicy.startTurn")((threadId, runId) =>
      withFolderLock(threadId, startTurn(threadId, runId)),
    ),
    snapshot,
    readHandoff,
    source,
    acceptsCwd,
    markAttached: Effect.fn("ConversationPolicy.markAttached")((threadId) =>
      withFolderLock(threadId, markAttached(threadId)),
    ),
    dispose: Effect.fn("ConversationPolicy.dispose")((threadId, attached) =>
      withFolderLock(threadId, dispose(threadId, attached)),
    ),
    assertAttached,
    reserveHandoff,
    updateHandoff,
    fallback: Effect.fn("ConversationPolicy.fallback")(
      (threadId: string, driver: string, reason: string) =>
        sql`INSERT OR IGNORE INTO jones_conversation_fallbacks(thread_id,driver,reason) VALUES(${threadId},${driver},${reason})`.pipe(
          Effect.asVoid,
          wrap(threadId),
        ),
    ),
  });
});
export const layer = Layer.effect(ConversationPolicy, make);

// General SqlClient persistence has no proved cancellable 100ms boundary. Keep
// the explicit fallback API above, but do not start it on ordinary launch/start
// paths or leave a write running after a timeout. This bounded diagnostic records
// the eager decision and explicitly omits its optional durable enrichment.
export const observeEagerFallback = Effect.fn("ConversationPolicy.observeEagerFallback")(
  (input: { threadId: string; runId?: string; driver: string; reason: string }) =>
    Effect.logWarning("Conversation workspace uses eager allocation", {
      threadId: input.threadId.slice(0, 1024),
      ...(input.runId === undefined ? {} : { runId: input.runId.slice(0, 1024) }),
      driver: input.driver.slice(0, 128),
      reason: input.reason.slice(0, 256),
      observation: "omitted",
      observationReason: "unbounded_sink",
    }).pipe(Effect.ignoreCause),
);
