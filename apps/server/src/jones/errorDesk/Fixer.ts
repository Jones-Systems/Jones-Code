import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { FamilyLaunchSelection } from "@t3tools/contracts/jones/accountRouting";
import type {
  ErrorDeskIncident,
  ErrorDeskRequest,
  ErrorDeskResponse,
} from "@t3tools/contracts/jones/errorDesk";
import type { ClientLaunchLookup } from "@t3tools/contracts/jones/clientLaunch";
import type { Project } from "@t3tools/contracts/project";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import {
  clientModeCeiling,
  withRuntimeModeCeiling,
  type McpInvocationScope,
} from "../../mcp/McpInvocationContext.ts";
import type { ThreadStartGate } from "../../mcp/McpToolAccess.ts";
import type { Caller } from "../../mcp/threadAccess.ts";
import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderInstances from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { RoutingPolicyStore } from "../accountRouting/routingPolicyStore.ts";
import { clientLaunchIds } from "../mcp/clientLaunch/ClientLaunchIdentity.ts";
import * as ClientLaunch from "../mcp/clientLaunch/ClientLaunchService.ts";
import * as AgentWorkstreams from "../workstreams/personal/agentService.ts";
import * as PersonalWorkstreams from "../workstreams/personal/service.ts";
import { faultRepo } from "./fingerprint.ts";
import { fixerMessage, fixerTitle } from "./fixerMessage.ts";
import { resolveFixerModel } from "./fixerModel.ts";
import { isDeskThread } from "./provenance.ts";
import { makeStore } from "./store.ts";

/** Fixed for good: launch receipts are found again by this name and the incident's attempt. */
const LAUNCH_NAMESPACE = "error-desk";
/** A merged fix covers these. An `unproven` one may not work, so it can be tried again. */
const FIXED: ReadonlySet<string> = new Set([
  "merged_waiting_install",
  "installed_watching",
  "verified_installed",
]);
export const ERROR_DESK_WORKSTREAM_ID = "jones-error-desk";
const PROJECT_PAGE = 100;

export class FixerRefused extends Schema.TaggedError<FixerRefused>()("FixerRefused", {
  code: Schema.Literals([
    "not_found",
    "desk_thread",
    "dismissed",
    "needs_person",
    "pr_open",
    "fix_merged",
    "regressed",
    "fixer_active",
    "no_project",
    "no_model",
    "no_allowance",
    "not_started",
    "unconfirmed",
  ]),
  message: Schema.String,
  threadId: Schema.optionalKey(Schema.String),
  prUrl: Schema.optionalKey(Schema.String),
}) {}

/** Everything the launch needs, saved so that finishing it later sends the identical request. */
const SavedRequest = Schema.fromJsonString(
  Schema.Struct({
    clientRequestId: Schema.String,
    projectId: ProjectId,
    title: Schema.String,
    message: Schema.String,
    modelSelection: Schema.Union([FamilyLaunchSelection, ModelSelection]),
  }),
);
type SavedRequest = typeof SavedRequest.Type;
const encodeRequest = Schema.encodeEffect(SavedRequest);
const decodeRequest = Schema.decodeUnknownEffect(SavedRequest);

type StartRequest = Extract<ErrorDeskRequest, { readonly action: "start" }>;

export class ErrorDeskFixer extends Context.Service<
  ErrorDeskFixer,
  {
    /**
     * Starts one thread for an incident. The thread ID is saved first, so its errors never reach
     * the desk, and a repeat after a lost answer finishes the same launch.
     */
    readonly start: (
      request: StartRequest,
    ) => Effect.Effect<ErrorDeskResponse, FixerRefused | SqlError.SqlError>;
  }
>()("t3/jones/errorDesk/Fixer/ErrorDeskFixer") {}

const notStarted = (error: OrchestratorMcpFailure) =>
  error.details?.accountRouting?.code === "no_available_allowance"
    ? new FixerRefused({
        code: "no_allowance",
        message: `No account for this model has allowance left, so no fixer was started. ${error.message}`,
      })
    : new FixerRefused({ code: "not_started", message: `No fixer was started. ${error.message}` });

type LaunchServices =
  | Effect.Services<ReturnType<typeof ClientLaunch.launch>>
  | Effect.Services<ReturnType<typeof ClientLaunch.lookup>>
  | Effect.Services<ReturnType<typeof resolveFixerModel>>
  // Auto account routing reads these as optional services. Naming them makes a missing one a
  // type error here instead of a refusal at the first press.
  | ManagedProjectFolders.ManagedProjectFolders
  | ProjectStore.ProjectStoreV2
  | ProviderInstances.ProviderInstanceRegistry
  | RoutingPolicyStore;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const personal = yield* PersonalWorkstreams.PersonalWorkstreams;
  const workstreams = yield* AgentWorkstreams.AgentWorkstreams;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* environment.getEnvironmentId;
  const services = yield* Effect.context<LaunchServices>();
  const store = makeStore(sql);
  /** One start at a time, so two presses cannot plan two attempts. */
  const starting = yield* Semaphore.make(1);

  /** An ordinary client of this server, so the launch gets the usual modes, queue and checks. */
  const caller = ((): Caller => {
    const scope: McpInvocationScope = withRuntimeModeCeiling(
      {
        environmentId,
        requestNamespace: LAUNCH_NAMESPACE,
        issuedAt: 0,
        capabilities: new Set(["orchestration" as const]),
        thread: undefined,
        client: { sessionId: LAUNCH_NAMESPACE, label: "Error Desk", access: "full-access" },
      },
      settings.managedPolicy?.limits?.maxRuntimeMode,
    );
    return { scope, threads, caller: undefined, limits: clientModeCeiling(scope.client) };
  })();
  const modes = { ...caller.limits, linkOrigin: undefined };
  const gate: ThreadStartGate = {
    start: Effect.succeed(modes),
    continueWithin: (_target, effect) =>
      effect.pipe(Effect.provideService(DispatchModeLimit, caller.limits)),
  };

  const launch = (request: SavedRequest) =>
    ClientLaunch.launch(
      {
        ...request,
        accountRouting: { mode: "auto" },
        interactionMode: "default",
        workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
      },
      caller,
      modes,
      gate,
      true,
    ).pipe(Effect.provideContext(services));

  /** What the server's own launch records say. `unknown` covers records that cannot be read. */
  const outcome = <E>(
    lookup: Effect.Effect<
      ClientLaunchLookup,
      E,
      Effect.Services<ReturnType<typeof ClientLaunch.lookup>>
    >,
  ) =>
    lookup.pipe(
      Effect.map((found) => {
        if (found.state === "no_effect" || found.threadDeleted) return "rejected" as const;
        if (found.state === "launched") return "launched" as const;
        return found.claimed ? ("unknown" as const) : ("nothing" as const);
      }),
      Effect.orElseSucceed(() => "unknown" as const),
      Effect.provideContext(services),
    );
  const evidence = (clientRequestId: string) =>
    outcome(ClientLaunch.lookup(LAUNCH_NAMESPACE, clientRequestId));
  /** Closes a start that left a claim and no thread, unless the thread turns out to exist. */
  const close = (clientRequestId: string) =>
    outcome(ClientLaunch.fence(LAUNCH_NAMESPACE, clientRequestId));

  const findProject = Effect.fn("ErrorDeskFixer.findProject")(function* () {
    let cursor: number | null = 0;
    const found = [];
    while (cursor !== null) {
      const page: {
        readonly projects: ReadonlyArray<Project>;
        readonly nextCursor: number | null;
      } = yield* projects.listPage({ cursor, limit: PROJECT_PAGE });
      found.push(
        ...page.projects.filter(
          ({ repositoryIdentity, deletedAt }) =>
            deletedAt === null &&
            repositoryIdentity?.canonicalKey.toLowerCase() ===
              `github.com/${faultRepo}`.toLowerCase(),
        ),
      );
      cursor = page.nextCursor;
    }
    // Several folders can hold this repository. The first one added is the lasting one.
    return found.sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
  });

  const plan = Effect.fn("ErrorDeskFixer.plan")(function* (
    incident: ErrorDeskIncident,
    attempt: number,
  ) {
    const project = yield* findProject().pipe(Effect.orElseSucceed(() => undefined));
    if (project === undefined)
      return yield* new FixerRefused({
        code: "no_project",
        message: `This server has no project for ${faultRepo}. Add it, then start the fixer.`,
      });
    const preferred = yield* resolveFixerModel().pipe(
      Effect.provideContext(services),
      Effect.mapError((error) => new FixerRefused({ code: "no_model", message: error.message })),
    );
    const modelSelection =
      preferred ??
      (yield* settings.getSettings.pipe(
        Effect.map(
          (current) =>
            resolveProjectSettings(current, project.id, project).settings.defaultModelSelection,
        ),
        Effect.orElseSucceed(() => null),
      ));
    if (modelSelection === null || modelSelection === undefined)
      return yield* new FixerRefused({
        code: "no_model",
        message: "This server has no default model. Choose one in Settings, then start the fixer.",
      });
    const request: SavedRequest = {
      clientRequestId: `${incident.incidentId}:attempt-${attempt}`,
      projectId: project.id,
      title: fixerTitle(incident),
      message: fixerMessage(incident, yield* store.occurrences(incident.incidentId)),
      modelSelection,
    };
    return request;
  });

  /** Files the thread with the desk's other fixers. Returns what to tell the person, if anything. */
  const file = Effect.fn("ErrorDeskFixer.file")(
    function* (threadId: ThreadId) {
      const [definition] = yield* personal.readDefinitions([ERROR_DESK_WORKSTREAM_ID]);
      if (definition === undefined) {
        yield* settings.updateSettings({}, ({ workstreamAutoRouteExcludedIds: excluded }) =>
          Effect.succeed({
            patch: {
              workstreamAutoRouteExcludedIds: [
                ...excluded.filter((id) => id !== ERROR_DESK_WORKSTREAM_ID),
                ERROR_DESK_WORKSTREAM_ID,
              ],
            },
          }),
        );
        yield* workstreams.create({
          id: ERROR_DESK_WORKSTREAM_ID,
          name: "Error Desk",
          description: "Fixers started from the Error Desk.",
        });
      }
      const { assignment } = yield* personal.readThread(threadId);
      if (assignment.workstreamId === ERROR_DESK_WORKSTREAM_ID) return undefined;
      yield* workstreams.set({
        threadId,
        workstreamId: ERROR_DESK_WORKSTREAM_ID,
        expectedRevision: assignment.revision,
      });
      return undefined;
    },
    Effect.catch((cause) =>
      Effect.logWarning("Error Desk could not file its fixer in a workstream", { cause }).pipe(
        Effect.as("The fixer started, but it could not be put in the Error Desk workstream."),
      ),
    ),
  );

  const finish = Effect.fn("ErrorDeskFixer.finish")(function* (
    incidentId: string,
    threadId: ThreadId,
    request: SavedRequest,
  ) {
    const launched = yield* launch(request).pipe(Effect.result);
    if (launched._tag === "Failure") {
      yield* Effect.logWarning("Error Desk fixer launch failed", {
        incidentId,
        cause: launched.failure,
      });
      const found = yield* evidence(request.clientRequestId);
      if (found === "nothing") {
        yield* store.forgetFixer(threadId);
        return yield* notStarted(launched.failure);
      }
      const settled = found === "unknown" ? yield* close(request.clientRequestId) : found;
      if (settled === "rejected") {
        yield* store.confirmFixer(threadId);
        return yield* notStarted(launched.failure);
      }
      if (settled !== "launched")
        return yield* new FixerRefused({
          code: "unconfirmed",
          message:
            "The fixer may have started, but the server could not confirm it. Start it again to check: this finishes the same start and never makes a second thread.",
          threadId,
        });
    }
    yield* store.confirmFixer(threadId);
    const unsent =
      launched._tag === "Failure"
        ? "The fixer thread exists, but its message may not have been sent. Open the thread to check."
        : undefined;
    const notice = unsent ?? (yield* file(threadId));
    const incident = yield* store.find(incidentId);
    return {
      ...(incident === undefined ? {} : { incident }),
      ...(notice === undefined ? {} : { notice }),
    };
  });

  const start = Effect.fn("ErrorDeskFixer.start")(function* (input: StartRequest) {
    const { incidentId } = input;
    if (input.threadId !== undefined && (yield* isDeskThread(sql, input.threadId)))
      return yield* new FixerRefused({
        code: "desk_thread",
        message: "The Error Desk started this thread, so it cannot start another fixer.",
      });
    const incident = yield* store.find(incidentId);
    if (incident === undefined)
      return yield* new FixerRefused({
        code: "not_found",
        message: "No incident has that ID.",
      });
    if (incident.state === "dismissed")
      return yield* new FixerRefused({
        code: "dismissed",
        message: "That incident was dismissed. If the error returns, it opens a new incident.",
      });
    let latest = yield* store.latestFixer(incidentId);
    if (latest !== undefined && latest.requestJson !== null) {
      const threadId = ThreadId.make(latest.threadId);
      const saved = yield* decodeRequest(latest.requestJson).pipe(Effect.orDie);
      switch (yield* evidence(saved.clientRequestId)) {
        case "nothing":
          // The server stopped before it launched anything. Plan again with today's model.
          yield* store.forgetFixer(threadId);
          latest = yield* store.latestFixer(incidentId);
          break;
        case "rejected":
          yield* store.confirmFixer(threadId);
          break;
        default:
          return yield* finish(incidentId, threadId, saved);
      }
    } else if (incident.fixer?.state === "active")
      return yield* new FixerRefused({
        code: "fixer_active",
        message: "A fixer for this error is still open. Settle its thread to start another.",
        threadId: incident.fixer.threadId,
      });
    if (incident.state === "pr_open" && incident.prUrl !== null)
      return yield* new FixerRefused({
        code: "pr_open",
        message: `A pull request already covers this error: ${incident.prUrl}`,
        prUrl: incident.prUrl,
      });
    if (incident.state === "regressed")
      return yield* new FixerRefused({
        code: "regressed",
        message: "That error returned after its fix and has a newer incident. Use the newer one.",
      });
    if (FIXED.has(incident.state))
      return yield* new FixerRefused({
        code: "fix_merged",
        message: "A fix for this error has already merged, so no fixer was started.",
        ...(incident.prUrl === null ? {} : { prUrl: incident.prUrl }),
      });
    if (incident.verdict === "needs_owner")
      return yield* new FixerRefused({
        code: "needs_person",
        message: "This error needs a person, not a code change. Run t3 errors show for details.",
      });
    const attempt = (latest?.attempt ?? 0) + 1;
    const request = yield* plan(incident, attempt);
    const { threadId } = clientLaunchIds(LAUNCH_NAMESPACE, request.clientRequestId);
    yield* store.saveFixer(incidentId, {
      threadId,
      attempt,
      requestJson: yield* encodeRequest(request).pipe(Effect.orDie),
    });
    return yield* finish(incidentId, threadId, request);
  }, starting.withPermits(1));

  return ErrorDeskFixer.of({ start });
});

export const layer = Layer.effect(ErrorDeskFixer, make).pipe(
  Layer.provide(Layer.mergeAll(AgentWorkstreams.layer, ProcessRunner.layer)),
);
