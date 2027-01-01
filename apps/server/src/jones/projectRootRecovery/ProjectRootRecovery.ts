// oxlint-disable effecttsgo/node-builtin-import -- Resolves one registered project root path; Git and filesystem work stays in Checkout.ts.
import * as NodePath from "node:path";
import type { NodeId, ProviderThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { withWorkspaceLease } from "../../workspace/workspaceLease.ts";
import { exists } from "../workspaceRetirement/Filesystem.ts";
import * as Checkout from "./Checkout.ts";

class ProjectRootRecoveryError extends Schema.TaggedError<ProjectRootRecoveryError>()(
  "ProjectRootRecoveryError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Project root recovery could not ${this.operation}.`;
  }
}

/** A thread notice saying how a missing project root was handled. */
export interface Notice {
  readonly signal: "project-root-recreated" | "project-root-recovery-failed";
  readonly title: string;
  readonly message: string;
  readonly level: "info" | "warning";
}

// Facts change rarely; one probe per project per interval keeps turn starts cheap.
const RECORD_INTERVAL_MS = 10 * 60_000;
const lastRecorded = new Map<string, { readonly root: string; readonly at: number }>();

const io = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new ProjectRootRecoveryError({ operation, cause }),
  });

const sqlFailure = (operation: string) =>
  Effect.mapError((cause: unknown) => new ProjectRootRecoveryError({ operation, cause }));

interface FactsRow {
  readonly checkout_kind: string;
  readonly git_common_dir: string;
  readonly branch: string | null;
  readonly head: string | null;
  readonly origin_url: string | null;
}

const readFacts = Effect.fn("ProjectRootRecovery.readFacts")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  workspaceRoot: string,
) {
  const rows = yield* sql<FactsRow>`
    SELECT checkout_kind, git_common_dir, branch, head, origin_url
    FROM jones_project_root_facts
    WHERE project_id = ${projectId} AND workspace_root = ${workspaceRoot}
  `.pipe(sqlFailure("read recorded facts"));
  const row = rows[0];
  if (row === undefined) return null;
  return {
    kind: row.checkout_kind === "linked_worktree" ? "linked_worktree" : "main_checkout",
    commonDir: row.git_common_dir,
    branch: row.branch,
    head: row.head,
    originUrl: row.origin_url,
  } satisfies Checkout.RootFacts;
});

// Written only while the project row still names this root; no reference to the upstream table.
const writeFacts = Effect.fn("ProjectRootRecovery.writeFacts")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  workspaceRoot: string,
  facts: Checkout.RootFacts,
) {
  const observedAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO jones_project_root_facts (
      project_id, workspace_root, checkout_kind, git_common_dir, branch, head, origin_url,
      observed_at
    )
    SELECT ${projectId}, ${workspaceRoot}, ${facts.kind}, ${facts.commonDir}, ${facts.branch},
      ${facts.head}, ${facts.originUrl}, ${observedAt}
    WHERE EXISTS (
      SELECT 1 FROM projection_projects
      WHERE project_id = ${projectId} AND workspace_root = ${workspaceRoot} AND deleted_at IS NULL
    )
    ON CONFLICT (project_id) DO UPDATE SET
      workspace_root = excluded.workspace_root,
      checkout_kind = excluded.checkout_kind,
      git_common_dir = excluded.git_common_dir,
      branch = excluded.branch,
      head = excluded.head,
      origin_url = excluded.origin_url,
      observed_at = excluded.observed_at
  `.pipe(sqlFailure("record facts"));
});

const writeRecovery = Effect.fn("ProjectRootRecovery.writeRecovery")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly projectId: string;
    readonly workspaceRoot: string;
    readonly runId: string;
    readonly state: "attempting" | "recreated" | "failed";
    readonly plan: string;
    readonly outcome: string | null;
  },
) {
  const updatedAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO jones_project_root_recoveries (
      project_id, workspace_root, run_id, state, plan_json, outcome, updated_at
    ) VALUES (
      ${input.projectId}, ${input.workspaceRoot}, ${input.runId}, ${input.state}, ${input.plan},
      ${input.outcome}, ${updatedAt}
    )
    ON CONFLICT (project_id) DO UPDATE SET
      workspace_root = excluded.workspace_root,
      run_id = excluded.run_id,
      state = excluded.state,
      plan_json = excluded.plan_json,
      outcome = excluded.outcome,
      updated_at = excluded.updated_at
  `.pipe(sqlFailure("record the recovery attempt"));
});

interface RootInput {
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly root: string;
}

const recordIfDue = Effect.fn("ProjectRootRecovery.recordIfDue")(function* (
  sql: SqlClient.SqlClient,
  input: RootInput,
) {
  const now = yield* Clock.currentTimeMillis;
  const last = lastRecorded.get(input.projectId);
  if (last?.root === input.root && now - last.at < RECORD_INTERVAL_MS) return;
  // Claimed before probing so concurrent starts in one project probe once.
  lastRecorded.set(input.projectId, { root: input.root, at: now });
  const facts = yield* io("observe the project checkout", () =>
    Checkout.observeRootFacts(input.root),
  );
  if (facts !== null) yield* writeFacts(sql, input.projectId, input.workspaceRoot, facts);
});

const planJson = (steps: readonly Checkout.RecoveryStep[]) =>
  JSON.stringify(
    steps.map((step) =>
      step.type === "clone" ? { ...step, url: Checkout.redactCredentials(step.url) } : step,
    ),
  );

const recover = Effect.fn("ProjectRootRecovery.recover")(function* (
  sql: SqlClient.SqlClient,
  input: RootInput & { readonly runId: string; readonly repositoryRemoteUrl: string | null },
) {
  // A concurrent start may have restored it while this one waited for the lease.
  if (yield* io("check the project folder", () => exists(input.root))) return null;
  const facts = yield* readFacts(sql, input.projectId, input.workspaceRoot);
  const commonDirExists =
    facts !== null && (yield* io("check the repository", () => exists(facts.commonDir)));
  const steps = Checkout.planRecovery({
    facts,
    commonDirExists,
    repositoryRemoteUrl: input.repositoryRemoteUrl,
  });
  if (steps.length === 0) {
    yield* Effect.logWarning("Project folder is missing and has no recorded recovery source", {
      projectId: input.projectId,
      root: input.root,
    });
    return null;
  }
  const plan = planJson(steps);
  const base = { ...input, plan };
  // Durable intent precedes every Git side effect, so an interrupted attempt stays visible.
  yield* writeRecovery(sql, { ...base, state: "attempting", outcome: null });
  const result = yield* Effect.result(
    io("recreate the project folder", () => Checkout.recreateRoot(input.root, steps)),
  );
  const recreated = result._tag === "Success" ? result.success.recreated : null;
  if (recreated === null) {
    const failures = result._tag === "Success" ? result.success.failures : [];
    const reason = failures.length > 0 ? failures.join("; ") : "the recovery step did not finish";
    yield* writeRecovery(sql, { ...base, state: "failed", outcome: reason });
    yield* Effect.logWarning("Project folder recovery failed", {
      projectId: input.projectId,
      root: input.root,
      reason,
      ...(result._tag === "Failure" ? { cause: result.failure } : {}),
    });
    return {
      signal: "project-root-recovery-failed",
      title: "Couldn't restore project folder",
      level: "warning",
      message: `The project folder ${input.root} is missing and Jones Code could not recreate it (${reason}). Restore the folder at this path before retrying.`,
    } satisfies Notice;
  }
  const message = Checkout.describeRecreated(input.root, recreated);
  yield* writeRecovery(sql, { ...base, state: "recreated", outcome: message });
  yield* Effect.logInfo("Recreated missing project folder", {
    projectId: input.projectId,
    root: input.root,
    method: recreated.type,
  });
  lastRecorded.delete(input.projectId);
  yield* recordIfDue(sql, input).pipe(
    Effect.catchTags({
      ProjectRootRecoveryError: (cause) =>
        Effect.logWarning("Could not record the recreated project folder", cause),
    }),
  );
  return {
    signal: "project-root-recreated",
    title: "Project folder restored",
    level: "info",
    message,
  } satisfies Notice;
});

/**
 * Called before anything runs Git in a registered project root: a turn start, or a worktree spawn
 * or handoff. Records the root's facts while it exists and recreates it when missing. Any failure
 * leaves the folder missing, so the caller's own missing-workspace error still applies.
 */
export const ensureProjectRoot = Effect.fn("ProjectRootRecovery.ensureProjectRoot")(
  function* (input: {
    readonly projectId: string;
    readonly runId: string;
    readonly workspaceRoot: string;
    readonly repositoryRemoteUrl: string | null;
  }) {
    const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
    if (Option.isNone(sql)) return null;
    const root = NodePath.resolve(input.workspaceRoot);
    const target = { projectId: input.projectId, workspaceRoot: input.workspaceRoot, root };
    if (yield* io("check the project folder", () => exists(root))) {
      yield* recordIfDue(sql.value, target);
      return null;
    }
    return yield* withWorkspaceLease(
      root,
      recover(sql.value, {
        ...target,
        runId: input.runId,
        repositoryRemoteUrl: input.repositoryRemoteUrl,
      }),
    );
  },
  (effect) =>
    effect.pipe(
      Effect.catchTags({
        ProjectRootRecoveryError: (cause) =>
          Effect.logWarning("Project folder recovery was unavailable", cause).pipe(Effect.as(null)),
      }),
    ),
);

export function noticeEvent(input: {
  readonly run: Pick<OrchestrationV2Run, "id" | "threadId" | "providerInstanceId">;
  readonly itemId: TurnItemId;
  readonly nodeId: NodeId | null;
  readonly providerThreadId: ProviderThreadId | null;
  readonly turnItems: ReadonlyArray<Pick<OrchestrationV2TurnItem, "runId" | "ordinal">>;
  readonly now: DateTime.Utc;
  readonly notice: Omit<Notice, "signal"> & { readonly signal: string };
}): Omit<Extract<OrchestrationV2DomainEvent, { type: "turn-item.updated" }>, "id"> {
  const { run, now, notice } = input;
  const ordinal =
    Math.max(
      0,
      ...input.turnItems.filter((item) => item.runId === run.id).map((item) => item.ordinal),
    ) + 1;
  return {
    type: "turn-item.updated",
    threadId: run.threadId,
    runId: run.id,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
    payload: {
      id: input.itemId,
      type: "system_notice",
      threadId: run.threadId,
      runId: run.id,
      nodeId: input.nodeId,
      providerThreadId: input.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: notice.title,
      message: notice.message,
      level: notice.level,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
}
