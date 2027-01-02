import type {
  ErrorDeskIncident,
  ErrorDeskRequest,
  ErrorDeskResponse,
  ErrorDeskStatus,
  SuperwhisperLossReport,
} from "@t3tools/contracts/jones/errorDesk";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { bootWorkerStarted } from "../composition/BootWorkers.ts";
import { APP_IDENTITY } from "../runtimeIdentity/AppIdentity.ts";
import * as SourceRelation from "../updates/sourceRelation.ts";
import { makeFixTracker } from "./fixState.ts";
import { reportCode } from "./fingerprint.ts";
import { isDeskThread } from "./provenance.ts";
import { redactSummary } from "./redaction.ts";
import { makeStartCollector } from "./startCollector.ts";
import { makeStore } from "./store.ts";
import { makeSuperwhisperCollector } from "./superwhisperCollector.ts";
import { makeSwitchCollector } from "./switchCollector.ts";

const COLLECT_INTERVAL = Duration.minutes(1);

export class ErrorDeskRefused extends Schema.TaggedError<ErrorDeskRefused>()("ErrorDeskRefused", {
  code: Schema.Literals([
    "not_found",
    "recording_off",
    "desk_thread",
    "dismissed",
    "regressed",
    "empty_report",
  ]),
}) {
  override get message(): string {
    switch (this.code) {
      case "not_found":
        return "No incident has that ID.";
      case "recording_off":
        return 'The Error Desk is off. Turn it on with: t3 settings set errorDesk \'{"mode":"record"}\'';
      case "desk_thread":
        return "The Error Desk started this thread, so it cannot report to the desk.";
      case "dismissed":
        return "That incident was dismissed. If the error returns, it opens a new incident.";
      case "regressed":
        return "That error returned after its fix and has a newer incident. Use the newer one.";
      case "empty_report":
        return "Nothing was left of the report after private details were removed.";
    }
  }
}

type Failure = SqlError.SqlError | ServerSettingsError;

export class ErrorDesk extends Context.Service<
  ErrorDesk,
  {
    /** Everything except starting a fixer, which `ErrorDeskFixer` owns. */
    readonly handle: (
      request: Exclude<ErrorDeskRequest, { readonly action: "start" }>,
    ) => Effect.Effect<ErrorDeskResponse, ErrorDeskRefused | Failure>;
    /**
     * One pass over new events. Its own trouble goes to the log and to `status`, never to the
     * list, so the desk cannot report itself.
     */
    readonly collect: Effect.Effect<void>;
    /** Takes captures that a desktop lost. While the desk is off it accepts and drops them. */
    readonly recordSuperwhisperLosses: (
      report: SuperwhisperLossReport,
    ) => Effect.Effect<void, Failure>;
  }
>()("t3/jones/errorDesk/ErrorDesk") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const installed = {
    environmentId: yield* environment.getEnvironmentId,
    installedVersion: APP_IDENTITY.version,
    installedSha: APP_IDENTITY.source?.sha ?? null,
  };
  const store = makeStore(sql);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const fixes = makeFixTracker(sql, store, {
    installed,
    serverStartedAt: yield* nowIso,
    relation: (yield* SourceRelation.JonesSourceRelation).relation,
  });
  const collector = makeStartCollector(sql, fixes, installed);
  const switches = makeSwitchCollector(sql, fixes, installed);
  // A desktop says which build lost a capture, so these skip the record of this server's builds.
  const recordLosses = makeSuperwhisperCollector(sql, store, installed);
  const health = yield* Ref.make<Pick<ErrorDeskStatus, "lastCheckedAt" | "lastFailure">>({
    lastCheckedAt: null,
    lastFailure: null,
  });
  const mode = settings.getSettings.pipe(Effect.map((current) => current.errorDesk.mode));

  const collect = Effect.gen(function* () {
    if ((yield* mode) === "record") {
      yield* fixes.noteBuild();
      yield* collector.collect();
      yield* switches.collect();
      yield* fixes.advance();
    } else {
      yield* collector.stop();
      yield* switches.stop;
      yield* fixes.pause();
    }
    const at = yield* nowIso;
    yield* Ref.update(health, (current) => ({ ...current, lastCheckedAt: at }));
  }).pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      Effect.fnUntraced(function* (cause) {
        const at = yield* nowIso;
        const failure = Cause.squash(cause);
        const reason =
          typeof failure === "object" && failure !== null && "_tag" in failure
            ? failure._tag === "SqlError"
              ? "database"
              : "settings"
            : "unexpected";
        yield* Ref.update(health, (current) => ({ ...current, lastFailure: { at, reason } }));
        yield* Effect.logWarning("Error Desk could not read new errors; it will try again", {
          cause,
        });
      }),
    ),
    Effect.orDie,
  );

  const report = Effect.fn("ErrorDesk.report")(function* (
    input: Extract<ErrorDeskRequest, { readonly action: "report" }>,
  ) {
    if ((yield* mode) === "off") return yield* new ErrorDeskRefused({ code: "recording_off" });
    const { threadId } = input;
    if (threadId !== undefined && (yield* isDeskThread(sql, threadId)))
      return yield* new ErrorDeskRefused({ code: "desk_thread" });
    const known =
      threadId === undefined
        ? []
        : yield* sql`SELECT 1 FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}`;
    const summary = redactSummary(input.summary);
    if (summary === "") return yield* new ErrorDeskRefused({ code: "empty_report" });
    const occurrence = {
      ...installed,
      source: "manual" as const,
      subsystem: "reported",
      stage: "reported",
      code: input.code ?? reportCode(summary),
      driverOrPlatform: "none",
      verdict: "unknown" as const,
      operationId: input.requestId,
      deliveryCertainty: null,
      threadId: threadId !== undefined && known.length > 0 ? threadId : null,
      runId: null,
      summary,
      occurredAt: yield* nowIso,
    };
    const incident =
      (yield* store.record(occurrence)) ??
      (yield* store.findByOperation(
        occurrence.environmentId,
        occurrence.source,
        occurrence.operationId,
      ));
    return incident === undefined ? {} : { incident };
  });

  const describe = (incident: ErrorDeskIncident) =>
    Effect.map(fixes.describe([incident]), ([described]) => described!);

  /** Answers with a changed incident, or refuses when it was closed before the change. */
  const changed = Effect.fn("ErrorDesk.changed")(function* (
    incident: ErrorDeskIncident | undefined,
    closes: boolean,
  ) {
    if (incident === undefined) return yield* new ErrorDeskRefused({ code: "not_found" });
    const { state } = incident;
    if (!closes && (state === "dismissed" || state === "regressed"))
      return yield* new ErrorDeskRefused({ code: state });
    return { incident: yield* describe(incident) };
  });

  const handle: ErrorDesk["Service"]["handle"] = Effect.fn("ErrorDesk.handle")(
    function* (request): Effect.fn.Return<ErrorDeskResponse, ErrorDeskRefused | Failure> {
      switch (request.action) {
        case "list":
          return { incidents: yield* fixes.describe(yield* store.list(request)) };
        case "show": {
          const incident = yield* store.find(request.incidentId);
          if (incident === undefined) return yield* new ErrorDeskRefused({ code: "not_found" });
          return {
            incident: yield* describe(incident),
            occurrences: yield* store.occurrences(request.incidentId),
          };
        }
        case "preview-report":
          return { preview: redactSummary(request.summary) };
        case "report":
          return yield* report(request);
        case "link-pr":
          return yield* changed(
            yield* fixes.link(request.incidentId, request.prUrl, request.mergedSha),
            false,
          );
        case "dismiss":
          return yield* changed(
            yield* store.setState(request.incidentId, { state: "dismissed" }),
            true,
          );
        case "status": {
          const totals = yield* store.totals();
          return {
            status: {
              mode: yield* mode,
              ...(yield* collector.progress()),
              ...(yield* Ref.get(health)),
              openIncidents: totals.open,
              occurrences: totals.occurrences,
            },
          };
        }
      }
    },
  );

  const recordSuperwhisperLosses: ErrorDesk["Service"]["recordSuperwhisperLosses"] = (report) =>
    Effect.flatMap(mode, (current) => (current === "record" ? recordLosses(report) : Effect.void));

  return ErrorDesk.of({ handle, collect, recordSuperwhisperLosses });
});

export const layer = Layer.effect(ErrorDesk, make).pipe(Layer.provide(SourceRelation.layer));

/** Reads new errors once the server is active and every minute after. */
export const collectorLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* bootWorkerStarted("error-desk");
    const desk = yield* ErrorDesk;
    yield* forkParked(desk.collect.pipe(Effect.repeat(Schedule.spaced(COLLECT_INTERVAL))));
  }),
);
