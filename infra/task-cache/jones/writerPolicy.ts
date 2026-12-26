// Jones-owned: the pinned writer policy of the Jones deployment. Pure and dependency-free so
// the deployment (Node) and the Worker bundle can both load it.
import { isCleanEndpoint } from "./clientEndpoint.ts";
import { profileError } from "./deploymentProfile.ts";
import * as Identity from "./identity.ts";
import type { ExpansionProject } from "./projects.ts";

/** Worker environment variable (deployment input) holding the allowed `workflow_ref` claims. */
export const workflowRefsKey = "ALLOWED_WRITER_WORKFLOW_REFS";

export interface WriterPolicy {
  readonly repositoryId: string;
  readonly repositoryOwnerId: string;
  readonly branch: string;
  readonly endpoint?: string;
  readonly visibility?: "public" | "private";
  /** Exact `workflow_ref` claims of the workflows that may publish shared main-branch entries. */
  readonly workflowRefs: readonly string[];
}

/** The scope fields the policy pins; structurally compatible with the vendored `Scope`. */
export interface PinnedScope {
  readonly endpoint: string;
  readonly repository_id: string;
  readonly repository_owner_id: string;
  readonly branch: string;
  readonly pull_requests: number;
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

// GitHub's `workflow_ref` claim: <owner>/<repo>/.github/workflows/<file>@<ref>.
const workflowRefPattern = new RegExp(
  `^${escape(Identity.repository.repository)}/\\.github/workflows/[A-Za-z0-9._-]+\\.ya?ml@${escape(Identity.repository.branch)}$`,
);

/**
 * Parses the explicit, comma- or whitespace-separated workflow allowlist. Every entry must be
 * a canonical workflow of this repository on the shared branch; there is no default.
 */
export function parseWriterWorkflowRefs(raw: string): readonly string[] {
  const refs = [...new Set(raw.split(/[\s,]+/).filter(Boolean))];
  if (refs.length === 0) throw profileError(`${workflowRefsKey} must list at least one workflow.`);
  for (const ref of refs) {
    if (!workflowRefPattern.test(ref))
      throw profileError(
        `${workflowRefsKey} entry ${JSON.stringify(ref)} must look like ${Identity.repository.repository}/.github/workflows/<file>.yml@${Identity.repository.branch}.`,
      );
  }
  return refs;
}

export const makeWriterPolicy = (rawWorkflowRefs: string): WriterPolicy => ({
  repositoryId: Identity.repository.repositoryId,
  repositoryOwnerId: Identity.repository.repositoryOwnerId,
  branch: Identity.repository.branch,
  workflowRefs: parseWriterWorkflowRefs(rawWorkflowRefs),
});

/**
 * The D1 scope row is operator-editable, so the Worker re-checks that it still names this
 * repository and the shared branch, and that pull requests cannot write.
 */
export function scopeMatchesPolicy(scope: PinnedScope, policy: WriterPolicy) {
  return (
    scope.repository_id === policy.repositoryId &&
    scope.repository_owner_id === policy.repositoryOwnerId &&
    scope.branch === policy.branch &&
    (policy.endpoint === undefined
      ? isCleanEndpoint(scope.endpoint)
      : scope.endpoint === policy.endpoint) &&
    scope.pull_requests === 0
  );
}

export function projectWriterPolicy(project: ExpansionProject): WriterPolicy {
  return {
    repositoryId: String(project.repositoryId),
    repositoryOwnerId: String(project.repositoryOwnerId),
    branch: project.branch,
    workflowRefs: project.allowedWriterWorkflowRefs,
    endpoint: project.endpoint,
    visibility: project.visibility,
  };
}

export function scopeMatchesProject(
  scope: PinnedScope & { readonly scope_id: string },
  project: ExpansionProject,
) {
  return scope.scope_id === project.slug && scopeMatchesPolicy(scope, projectWriterPolicy(project));
}
