// oxlint-disable effecttsgo/node-builtin-import -- Canonicalizes worktree paths like t3_thread_launch's existing-worktree check without adding a FileSystem requirement to OrchestratorMcpService's layer.
import * as NodeFSP from "node:fs/promises";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ConversationPolicy from "../../conversationWorkspace/ConversationPolicy.ts";
import type * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import type * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";

type ExplicitWorkspace = NonNullable<OrchestratorMcpDelegateTaskInput["workspaceStrategy"]>;

export interface DelegatedTaskWorkspaceInput {
  readonly request: Pick<OrchestratorMcpDelegateTaskInput, "isolation" | "workspaceStrategy">;
  /** The child's project (see resolveDelegatedTaskProject); loaded only when a strategy needs validating. */
  readonly project: Effect.Effect<
    { readonly id: ProjectId; readonly workspaceRoot: string },
    OrchestratorMcpFailure
  >;
  readonly git: Pick<
    GitVcsDriver.GitVcsDriver["Service"],
    "listWorktreePaths" | "findWorktreePath"
  >;
  readonly launches: Pick<ThreadLaunchService.ThreadLaunchService["Service"], "checkWorktreeBase">;
}

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const realPath = (path: string) =>
  // oxlint-disable-next-line effecttsgo/effect-try-without-catch -- legacy Jones code keeps the default UnknownError mapping
  Effect.tryPromise(() => NodeFSP.realpath(path)).pipe(Effect.orElseSucceed(() => path));

/** Return the registered canonical path so an alternate input spelling is never persisted. */
export const registeredDelegatedWorktree = Effect.fn(
  "jones.delegatedTaskWorkspace.registeredWorktree",
)(function* (
  git: DelegatedTaskWorkspaceInput["git"],
  project: { readonly id: ProjectId; readonly workspaceRoot: string },
  worktreePath: string,
) {
  const listingError = (error: { readonly message: string }) =>
    new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: `Could not list the git worktrees of project ${project.id}, so worktreePath was not checked: ${error.message} No task was created.`,
    });
  const registered = yield* git
    .findWorktreePath(project.workspaceRoot, worktreePath)
    .pipe(Effect.mapError(listingError));
  if (registered === null) {
    // findWorktreePath returns null before invoking Git when worktreePath is missing on disk.
    // Check that the project repository is still listable with zero candidate probes so repository
    // failures keep precedence over invalid_request.
    yield* git
      .listWorktreePaths(project.workspaceRoot, () => false)
      .pipe(Effect.mapError(listingError));
  } else {
    // Git can return an alias. Dispatch compares the result with the account's physical binding.
    const requested = yield* realPath(worktreePath);
    const canonical = yield* realPath(registered);
    if (canonical === requested) return canonical;
  }
  return yield* invalid(
    `worktreePath must be one of the git worktrees of project ${project.id}. t3_worktree_list shows them. No task was created.`,
  );
});

export interface DelegatedTaskProjectInput {
  readonly request: Pick<OrchestratorMcpDelegateTaskInput, "projectId" | "workspaceStrategy">;
  readonly parentProjectId: ProjectId;
  /** Fails with invalid_request when the project does not exist. */
  readonly loadProject: (
    projectId: ProjectId,
  ) => Effect.Effect<{ readonly deletedAt: string | null }, OrchestratorMcpFailure>;
}

export interface DelegatedTaskProject {
  /** Project whose settings, worktrees and setup apply to the child. */
  readonly projectId: ProjectId;
  /** Set only for another project, so same-project commands are unchanged. */
  readonly commandProjectId: ProjectId | undefined;
}

/**
 * Selects the project a delegated child runs in. Another project is explicit
 * cross-project delegation: the child is still this thread's subagent, but it
 * cannot share or copy this thread's checkout, so it needs a workspaceStrategy
 * naming a worktree of that project.
 */
export const resolveDelegatedTaskProject = Effect.fn("jones.delegatedTaskWorkspace.resolveProject")(
  function* (
    input: DelegatedTaskProjectInput,
  ): Effect.fn.Return<DelegatedTaskProject, OrchestratorMcpFailure> {
    const requested = input.request.projectId;
    if (requested === undefined || requested === input.parentProjectId)
      return { projectId: input.parentProjectId, commandProjectId: undefined };
    if (input.request.workspaceStrategy === undefined)
      return yield* invalid(
        `Project ${requested} is not this thread's project, so pass workspaceStrategy with a new or existing worktree of that project; a child cannot share or copy this thread's checkout there. No task was created.`,
      );
    const project = yield* input.loadProject(requested);
    if (project.deletedAt !== null)
      return yield* invalid(`Project ${requested} was deleted. No task was created.`);
    return { projectId: requested, commandProjectId: requested };
  },
);

/** Names the field to correct. The other refusals already say what is wrong with the project. */
const worktreeRefusalHint = (
  error: Effect.Error<ReturnType<DelegatedTaskWorkspaceInput["launches"]["checkWorktreeBase"]>>,
  strategy: { readonly startFromOrigin?: boolean | undefined },
) => {
  switch (error._tag) {
    case "ThreadLaunchBaseRefError":
      return ` Pass a branch, tag, or commit that exists there${
        strategy.startFromOrigin === true
          ? "; the project has no origin remote to fetch it from."
          : ", or set startFromOrigin:true if it exists only on origin."
      }`;
    case "ThreadLaunchBranchExistsError":
      return " Pass a branch name that does not exist yet, or omit branch to get a generated name.";
    case "ThreadLaunchBranchConflictError":
      return ` Pass a branch name that does not nest under or contain "${error.conflictingBranch}", or omit branch to get a generated name.`;
    default:
      return "";
  }
};

/**
 * Explicit workspaceStrategy defers launch until checkout preparation; delegated_task.request still owns
 * the subagent, lineage, completion wake, task_status and task_cancel.
 * Return undefined without an explicit strategy, preserving legacy isolation resolution.
 */
export const resolveExplicitDelegatedTaskWorkspace = Effect.fn(
  "jones.delegatedTaskWorkspace.resolveExplicit",
)(function* (
  input: DelegatedTaskWorkspaceInput,
): Effect.fn.Return<ExplicitWorkspace | undefined, OrchestratorMcpFailure> {
  const strategy = input.request.workspaceStrategy;
  if (strategy === undefined) return undefined;
  if (input.request.isolation !== undefined)
    return yield* invalid(
      'Pass either isolation or workspaceStrategy, not both. isolation:"worktree" starts from the parent commit; workspaceStrategy names a base, branch, or existing worktree.',
    );
  const project = yield* input.project;
  if (strategy.type === "existing_worktree") {
    const worktreePath = yield* registeredDelegatedWorktree(
      input.git,
      project,
      strategy.worktreePath,
    );
    return { ...strategy, worktreePath };
  }
  // The child is accepted before its worktree is provisioned, so a base that
  // cannot resolve is refused while the caller can still correct it.
  yield* input.launches
    .checkWorktreeBase({ projectId: project.id, workspaceStrategy: strategy })
    .pipe(
      Effect.mapError((error) =>
        invalid(`${error.message} No task was created.${worktreeRefusalHint(error, strategy)}`),
      ),
    );
  return strategy;
});

export interface UnattachedDelegationInput {
  readonly parentThreadId: ThreadId;
  readonly strategy: OrchestratorMcpDelegateTaskInput["workspaceStrategy"];
  /** Omitted for another environment, whose shared folders this server cannot check. */
  readonly project?: DelegatedTaskWorkspaceInput["project"];
  readonly git: DelegatedTaskWorkspaceInput["git"];
}

/**
 * A conversation without a checkout may give a child an existing worktree only when that folder is
 * the child's own: not a project's shared checkout, nor the one this conversation is attaching.
 */
export const assertUnattachedDelegation = Effect.fn(
  "jones.delegatedTaskWorkspace.assertUnattached",
)(function* (input: UnattachedDelegationInput): Effect.fn.Return<void, OrchestratorMcpFailure> {
  const { parentThreadId, strategy } = input;
  if (strategy?.type !== "existing_worktree") return;
  const policy = yield* Effect.serviceOption(ConversationPolicy.ConversationPolicy);
  if (Option.isNone(policy)) return;
  const conversations = policy.value;
  const attached = yield* conversations.assertAttached(parentThreadId).pipe(Effect.result);
  if (attached._tag === "Success") return;
  const refused = new OrchestratorMcpFailure({
    code: "attach_required",
    message:
      "attach_required: without a checkout, a task can use only a linked worktree of this project that is not its main folder. Request a new worktree, or call t3_worktree_handoff first. No task was created.",
  });
  if (input.project === undefined) return yield* refused;
  const { workspaceRoot } = yield* input.project;
  const requested = yield* realPath(strategy.worktreePath);
  if (requested === (yield* realPath(workspaceRoot))) return yield* refused;
  const handoff = yield* conversations
    .readHandoff(parentThreadId)
    .pipe(Effect.mapError(() => refused));
  if (handoff !== null && handoff.path !== null && requested === (yield* realPath(handoff.path)))
    return yield* refused;
  // Naming the path leaves out the repository's main checkout.
  const linked = yield* input.git
    .listWorktreePaths(workspaceRoot, { linkedPath: requested })
    .pipe(Effect.mapError(() => refused));
  if (linked.length === 0) return yield* refused;
});
