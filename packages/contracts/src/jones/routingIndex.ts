import * as Schema from "effect/Schema";
import { NonNegativeInt, ProjectId, ThreadId } from "../baseSchemas.ts";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpThreadStatus,
} from "../orchestratorMcp.ts";
import { PersonalWorkstreamDescription, PersonalWorkstreamId } from "./workstreamsPersonal.ts";

export const RoutingIndexInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
  includeAll: Schema.optionalKey(Schema.Boolean),
  workstreamId: Schema.optionalKey(PersonalWorkstreamId),
  projectId: Schema.optionalKey(ProjectId),
  updatedSince: Schema.optionalKey(
    Schema.String.check(
      Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/),
      Schema.makeFilter((value) => Number.isFinite(Date.parse(value))),
    ),
  ),
});
export type RoutingIndexInput = typeof RoutingIndexInput.Type;

const RoutingMatchReason = Schema.Literals([
  "exact_title",
  "branch",
  "project",
  "workstream",
  "title",
  "description",
  "owner_excerpt",
  "recent",
]);
const RoutingIndexThread = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  projectTitle: Schema.NullOr(Schema.String),
  title: Schema.String,
  branch: Schema.NullOr(Schema.String),
  workstreamId: Schema.NullOr(PersonalWorkstreamId),
  workstreamName: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  status: OrchestratorMcpThreadStatus,
  lastNonTrivialOwnerExcerpt: Schema.NullOr(Schema.String.check(Schema.isMaxLength(120))),
  /** `owner_excerpt` also stands for a request an agent passed on, which no excerpt shows. */
  matchReason: RoutingMatchReason,
  /** Set only on a settled thread, which only a query returns. */
  settled: Schema.optionalKey(Schema.Boolean),
});
export const RoutingIndexResult = Schema.Struct({
  threads: Schema.Array(RoutingIndexThread).check(Schema.isMaxLength(50)),
  workstreams: Schema.Array(
    Schema.Struct({
      id: PersonalWorkstreamId,
      name: Schema.String,
      description: Schema.NullOr(PersonalWorkstreamDescription),
      unsettledCount: NonNegativeInt,
      recentTitles: Schema.Array(Schema.String).check(Schema.isMaxLength(5)),
    }),
  ),
  /** Set when a query also searched settled threads. Servers that never do omit it. */
  settledSearched: Schema.optionalKey(Schema.Literal(true)),
  totalUnsettled: NonNegativeInt,
  returnedCount: NonNegativeInt,
  truncated: Schema.Boolean,
});
export type RoutingIndexResult = typeof RoutingIndexResult.Type;
