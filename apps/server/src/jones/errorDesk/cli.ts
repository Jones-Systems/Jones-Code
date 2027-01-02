import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  ERROR_DESK_ROUTE,
  ErrorDeskCode,
  ErrorDeskCommit,
  ErrorDeskFailure,
  type ErrorDeskIncident,
  ErrorDeskIncidentId,
  type ErrorDeskRequest,
  ErrorDeskResponse,
} from "@t3tools/contracts/jones/errorDesk";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "../../cli/config.ts";
import * as ServerConfig from "../../config.ts";
import { readLiveServerRuntimeState } from "../../serverRuntimeState.ts";

export class ErrorDeskCliError extends Schema.TaggedError<ErrorDeskCliError>()(
  "ErrorDeskCliError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
  override get [CliError.userMessage]() {
    return this.detail;
  }
}

/** Starting a fixer checks accounts and the base branch first. */
const START_TIMEOUT = "90 seconds";

const decodeResponse = Schema.decodeUnknownEffect(ErrorDeskResponse);
const decodeFailure = Schema.decodeUnknownOption(ErrorDeskFailure);

/** Asks the running server, over a session that ends with the command. */
const askServer = Effect.fn("cli.errors.ask")(function* (
  flags: { readonly baseDir: Option.Option<string> },
  request: ErrorDeskRequest,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
  const runtime = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtime))
    return yield* new ErrorDeskCliError({
      detail: `No running Jones Code server uses ${config.baseDir}. Start it, then retry.`,
    });
  const url = new URL(ERROR_DESK_ROUTE, runtime.value.origin).href;
  const unconfirmed = new ErrorDeskCliError({
    detail: "The server did not answer. Check `t3 errors list` before trying again.",
  });
  return yield* Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const http = yield* HttpClient.HttpClient;
    return yield* Effect.acquireUseRelease(
      auth.issueSession({
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        subject: "jones-errors-cli",
        label: "Jones Code errors CLI",
        ttl: Duration.minutes(1),
      }),
      (session) =>
        Effect.gen(function* () {
          const response = yield* http.execute(
            HttpClientRequest.post(url).pipe(
              HttpClientRequest.bearerToken(session.token),
              HttpClientRequest.bodyJsonUnsafe(request),
            ),
          );
          const body = yield* response.json.pipe(Effect.orElseSucceed(() => undefined));
          if (response.status === 200) return yield* decodeResponse(body);
          return yield* new ErrorDeskCliError({
            detail: Option.match(decodeFailure(body), {
              onNone: () => "The running Jones Code server does not have the Error Desk yet.",
              onSome: (failure) =>
                [
                  failure.message,
                  ...(failure.threadId === undefined ? [] : [`Thread: ${failure.threadId}`]),
                ].join("\n"),
            }),
          });
        }).pipe(
          Effect.timeout(request.action === "start" ? START_TIMEOUT : "15 seconds"),
          Effect.catchTags({
            HttpClientError: () => Effect.fail(unconfirmed),
            SchemaError: () => Effect.fail(unconfirmed),
            TimeoutError: () => Effect.fail(unconfirmed),
          }),
        ),
      (session) => auth.revokeSession(session.sessionId).pipe(Effect.ignore({ log: true })),
    );
  }).pipe(
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
  );
});

const incidentLine = (incident: ErrorDeskIncident) =>
  [
    incident.incidentId,
    incident.verdict,
    incident.state,
    `${incident.occurrenceCount}x`,
    incident.lastSeenAt,
    `${incident.source}/${incident.stage}/${incident.code} (${incident.driverOrPlatform})`,
    ...(incident.prUrl === null ? [] : [incident.prUrl]),
  ].join("  ");

const fixLine = ({ state, fix }: ErrorDeskIncident): ReadonlyArray<string> => {
  if (fix === undefined) return [];
  const commit = `Fix ${fix.mergedSha.slice(0, 12)}`;
  const uses = `${fix.successes} successful ${fix.successes === 1 ? "use" : "uses"}`;
  const watched = `installed since ${fix.watchingSince}, ${uses}`;
  switch (state) {
    case "merged_waiting_install":
      return [`${commit}: merged, but the running version is not known to contain it`];
    case "installed_watching":
      return [`${commit}: ${watched}, not verified yet`];
    case "verified_installed":
      return [`${commit}: verified, ${watched}`];
    case "unproven":
      return [`${commit}: too little use to prove it, ${watched}`];
    case "regressed":
      return [`${commit}: the error returned on a version that contains it`];
    default:
      return [commit];
  }
};

const describe = (response: ErrorDeskResponse): string => {
  const { incidents, incident, occurrences, status } = response;
  if (incidents !== undefined)
    return incidents.length === 0 ? "No errors recorded." : incidents.map(incidentLine).join("\n");
  if (status !== undefined)
    return [
      `Recording: ${status.mode === "off" ? "off" : status.collecting ? "on" : "starting"}`,
      `Open incidents: ${status.openIncidents}`,
      `Times recorded: ${status.occurrences}`,
      `Events still to check: ${status.eventsBehind}`,
      `Last check: ${status.lastCheckedAt ?? "none since the server started"}`,
      ...(status.lastFailure === null
        ? []
        : [`Last failed check: ${status.lastFailure.at} (${status.lastFailure.reason})`]),
    ].join("\n");
  if (incident === undefined) return "Done.";
  return [
    incidentLine(incident),
    ...(incident.fixer == null
      ? []
      : [`Fixer (${incident.fixer.state}): thread ${incident.fixer.threadId}`]),
    ...(response.notice === undefined ? [] : [response.notice]),
    ...(incident.priorIncidentId === null ? [] : [`Seen before as ${incident.priorIncidentId}`]),
    ...fixLine(incident),
    ...(occurrences ?? []).map((occurrence) =>
      [
        `  ${occurrence.occurredAt}`,
        `version ${occurrence.installedVersion}`,
        ...(occurrence.deliveryCertainty === null ? [] : [occurrence.deliveryCertainty]),
        ...(occurrence.threadId === null ? [] : [`thread ${occurrence.threadId}`]),
        ...(occurrence.runId === null ? [] : [`run ${occurrence.runId}`]),
        ...(occurrence.summary === null ? [] : [occurrence.summary]),
      ].join("  "),
    ),
  ].join("\n");
};

const common = {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the result as JSON."),
    Flag.withDefault(false),
  ),
};
const incidentId = Argument.String("incident-id").pipe(Argument.withSchema(ErrorDeskIncidentId));

export const makeErrorsCommand = (ask: typeof askServer) => {
  const run = (
    flags: { readonly baseDir: Option.Option<string>; readonly json: boolean },
    request: ErrorDeskRequest,
  ) =>
    ask(flags, request).pipe(
      Effect.tap((response) =>
        Console.log(flags.json ? JSON.stringify(response, null, 2) : describe(response)),
      ),
    );
  const list = Command.make("list", {
    ...common,
    all: Flag.Boolean("all").pipe(
      Flag.withDescription("Include incidents that were dismissed or that a newer one replaced."),
      Flag.withDefault(false),
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
      Flag.withDefault(50),
    ),
  }).pipe(
    Command.withDescription("List recorded errors, latest first."),
    Command.withHandler((flags) =>
      run(flags, { action: "list", includeDismissed: flags.all, limit: flags.limit }),
    ),
  );
  const show = Command.make("show", { ...common, incidentId }).pipe(
    Command.withDescription("Show one incident and its latest occurrences."),
    Command.withHandler((flags) => run(flags, { action: "show", incidentId: flags.incidentId })),
  );
  const report = Command.make("report", {
    ...common,
    summary: Argument.String("summary").pipe(
      Argument.withDescription("What went wrong, in a sentence. Private details are removed."),
    ),
    code: Flag.String("code").pipe(
      Flag.withDescription("Groups reports of the same error, such as sidebar_freezes."),
      Flag.withSchema(ErrorDeskCode),
      Flag.optional,
    ),
    requestId: Flag.String("request-id").pipe(
      Flag.withDescription("Reuse an ID to retry without counting twice."),
      Flag.optional,
    ),
  }).pipe(
    Command.withDescription("Record an error you saw."),
    Command.withHandler(
      Effect.fnUntraced(function* (flags) {
        const threadId = (yield* HostProcess.Environment).T3CODE_THREAD_ID?.trim();
        const requestId = Option.isSome(flags.requestId)
          ? flags.requestId.value
          : yield* randomUuidV4;
        yield* run(flags, {
          action: "report",
          requestId,
          summary: flags.summary,
          ...(Option.isSome(flags.code) ? { code: flags.code.value } : {}),
          ...(threadId ? { threadId } : {}),
        });
      }),
    ),
  );
  const linkPr = Command.make("link-pr", {
    ...common,
    incidentId,
    prUrl: Argument.String("pull-request-url"),
    merged: Flag.String("merged").pipe(
      Flag.withDescription("The full commit ID on main that holds the fix, once it has merged."),
      Flag.withSchema(ErrorDeskCommit),
      Flag.optional,
    ),
  }).pipe(
    Command.withDescription("Note the pull request that fixes an incident."),
    Command.withHandler(
      Effect.fnUntraced(function* (flags) {
        const response = yield* run(flags, {
          action: "link-pr",
          incidentId: flags.incidentId,
          prUrl: flags.prUrl,
          ...(Option.isSome(flags.merged) ? { mergedSha: flags.merged.value } : {}),
        });
        // An older server drops what it does not know and links the pull request alone.
        if (Option.isSome(flags.merged) && response.incident?.fix === undefined)
          return yield* new ErrorDeskCliError({
            detail:
              "The running Jones Code server cannot follow a merged fix yet. Update it, then retry.",
          });
      }),
    ),
  );
  const dismiss = Command.make("dismiss", { ...common, incidentId }).pipe(
    Command.withDescription("Close an incident. If the error returns, it opens a new one."),
    Command.withHandler((flags) => run(flags, { action: "dismiss", incidentId: flags.incidentId })),
  );
  const start = Command.make("start", { ...common, incidentId }).pipe(
    Command.withDescription("Start one new thread that tries one fix for an incident."),
    Command.withHandler(
      Effect.fnUntraced(function* (flags) {
        const threadId = (yield* HostProcess.Environment).T3CODE_THREAD_ID?.trim();
        yield* run(flags, {
          action: "start",
          incidentId: flags.incidentId,
          ...(threadId ? { threadId } : {}),
        });
      }),
    ),
  );
  const status = Command.make("status", common).pipe(
    Command.withDescription("Show whether errors are being recorded and the desk's own trouble."),
    Command.withHandler((flags) => run(flags, { action: "status" })),
  );
  return Command.make("errors").pipe(
    Command.withDescription("See and record errors that happened in Jones Code."),
    Command.withSubcommands([list, show, report, start, linkPr, dismiss, status]),
  );
};

export const errorsCommand = makeErrorsCommand(askServer);
