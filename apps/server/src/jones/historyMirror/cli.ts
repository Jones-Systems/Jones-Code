import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  HISTORY_MIRROR_LIMITS,
  HistoryMirrorError,
  type HistoryMirrorGrant,
  type HistoryMirrorRoute,
  type HistoryMirrorSubscription,
  type HistoryMirrorSyncReport,
  SetHistoryMirrorGrantInput,
  SetHistoryMirrorRouteInput,
  SetHistoryMirrorSubscriptionInput,
} from "@t3tools/contracts/jones/historyMirror";
import type { PeerLinkName } from "@t3tools/contracts/peerLink";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Predicate from "effect/Predicate";
import * as RpcClientError from "effect/rpc/RpcClientError";

import { projectLocationFlags } from "../../cli/config.ts";
import { jsonFlag } from "../../cli/thread.ts";
import {
  connectLocalServer,
  type HistoryMirrorConnection,
  type HistoryMirrorConnectionFlags,
  HistoryMirrorCliError,
  isHistoryMirrorCliError,
  type HistoryMirrorRpcClient,
} from "./cliConnection.ts";

/**
 * `t3 jones history-mirror`: inspect and manage the read-only thread-history mirror of the
 * running server through its authenticated `/ws` RPCs, as Settings → Connections does.
 */

export type HistoryMirrorConnector<R> = (
  flags: HistoryMirrorConnectionFlags,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) => Effect.Effect<HistoryMirrorConnection, HistoryMirrorCliError, R | Scope.Scope>;

const REQUEST_TIMEOUT = Duration.seconds(30);
// A sync burst pages the whole source; give it longer before reporting an unknown outcome.
const SYNC_TIMEOUT = Duration.minutes(5);

// Least privilege per command: RpcAuthorization still checks each call.
const SCOPES = {
  status: [AuthAccessReadScope, AuthOrchestrationReadScope],
  grants: [AuthAccessReadScope],
  grant: [AuthAccessReadScope, AuthAccessWriteScope],
  readMirror: [AuthOrchestrationReadScope],
  writeMirror: [AuthAccessWriteScope, AuthOrchestrationReadScope],
} as const satisfies Record<string, ReadonlyArray<AuthEnvironmentScope>>;

// ── Errors ──────────────────────────────────────────────────────────────────

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isMirrorError = Schema.is(HistoryMirrorError);
const isRpcClientError = Schema.is(RpcClientError.RpcClientError);

const usage = (detail: string) => new HistoryMirrorCliError({ code: "usage", detail });

const toCliError =
  (origin: string) =>
  (error: unknown): HistoryMirrorCliError => {
    if (isHistoryMirrorCliError(error)) return error;
    if (isAuthorizationError(error))
      return new HistoryMirrorCliError({
        code: "denied",
        detail: `The server refused the request: ${error.message}`,
        requiredScope: error.requiredScope,
      });
    if (isMirrorError(error))
      return new HistoryMirrorCliError({ code: error.reason, detail: error.message });
    if (isRpcClientError(error))
      return new HistoryMirrorCliError({
        code: "unreachable",
        // The socket can drop after a write was sent, so do not claim nothing changed.
        detail: `Lost the connection to the Jones Code server at ${origin} (${error.message}). If this was a change, check the current state before you retry.`,
      });
    const message = Predicate.hasProperty(error, "message") ? String(error.message) : String(error);
    return new HistoryMirrorCliError({
      code: "unexpected",
      detail: `The server sent an unexpected reply: ${message}`,
    });
  };

const errorJson = (error: HistoryMirrorCliError) => ({
  error: {
    code: error.code,
    message: error.message,
    ...(error.requiredScope === undefined ? {} : { requiredScope: error.requiredScope }),
  },
});

// ── Output ──────────────────────────────────────────────────────────────────

const printJson = (value: unknown) => Console.log(JSON.stringify(value, null, 2));
const emit = (json: boolean, value: unknown, text: () => string) =>
  json ? printJson(value) : Console.log(text());

const formatBytes = (bytes: number) => {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
};
const onOff = (value: boolean) => (value ? "on" : "off");

type PeerNames = ReadonlyMap<string, string>;
const named = (peers: PeerNames, environmentId: string) => {
  const label = peers.get(environmentId);
  return label === undefined ? environmentId : `${label} (${environmentId})`;
};

const grantLines = (grants: ReadonlyArray<HistoryMirrorGrant>) =>
  grants.length === 0
    ? ["  (no active linked sessions)"]
    : grants.flatMap((grant) => [
        `  ${grant.label}  session ${grant.sessionId}  revision ${grant.revision}`,
        `    sync ${onOff(grant.allowMirrorSync)} · offline read ${onOff(grant.allowOfflineMirrorRead)} · retention ${grant.offlineRetentionDays}d`,
        `    excluded projects: ${grant.excludedProjectIds.length === 0 ? "none" : grant.excludedProjectIds.join(", ")}`,
        `    mirror environment: ${grant.mirrorEnvironmentId ?? "not bound yet"}`,
      ]);

const formatMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`);

export const syncLines = (name: string, sync: HistoryMirrorSyncReport | undefined) => {
  if (sync === undefined) return [];
  const { threads } = sync;
  const slowest = Object.entries(sync.steps)
    .filter(([, ms]) => ms >= 1)
    .toSorted((left, right) => right[1] - left[1])
    .slice(0, 3)
    .map(([step, ms]) => `${step} ${formatMs(ms)}`);
  return [
    `    ${name}: ${sync.startedAt} · ${sync.mode} · ${sync.outcome} · took ${formatMs(sync.durationMs)}, ${formatMs(sync.waitMs)} of it waiting`,
    `      ${threads.seen} threads (${threads.unchanged} unchanged, ${threads.refetched} refetched) · ${sync.messagesWritten} messages written · ${formatBytes(sync.responseBytes)} received`,
    `      longest pause ${formatMs(sync.longestBlockMs)}${sync.longestBlockStep === null ? "" : ` (${sync.longestBlockStep})`}${slowest.length === 0 ? "" : ` · most work: ${slowest.join(", ")}`}`,
  ];
};

const subscriptionLines = (
  subscriptions: ReadonlyArray<HistoryMirrorSubscription>,
  peers: PeerNames,
) =>
  subscriptions.length === 0
    ? ["  (no mirrors hosted here)"]
    : subscriptions.flatMap((row) => [
        `  ${named(peers, row.sourceEnvironmentId)}  ${row.enabled ? "enabled" : "disabled"} · ${row.syncState}`,
        `    ${row.threadCount} threads · ${formatBytes(row.storedBytes)} of ${formatBytes(row.maxBytes)} · poll ${row.pollIntervalSeconds}s`,
        `    last synced ${row.lastSyncedAt ?? "never"} · lease until ${row.leaseExpiresAt ?? "none"}`,
        ...(row.lastError === null ? [] : [`    last error: ${row.lastError}`]),
        ...syncLines("last sync", row.lastSync),
        ...syncLines(
          "slowest recent sync",
          row.slowestRecentSync?.startedAt === row.lastSync?.startedAt
            ? undefined
            : row.slowestRecentSync,
        ),
      ]);

const routeLines = (routes: ReadonlyArray<HistoryMirrorRoute>, peers: PeerNames) =>
  routes.length === 0
    ? ["  (no offline mirror routes)"]
    : routes.map(
        (route) =>
          `  ${named(peers, route.sourceEnvironmentId)} → ${named(peers, route.mirrorEnvironmentId)}  ${route.enabled ? "enabled" : "disabled"} · ticket until ${route.ticketExpiresAt ?? "none"}`,
      );

const peerMap = (links: ReadonlyArray<PeerLinkName>): PeerNames =>
  new Map(links.map((link) => [link.environmentId, link.label]));

// ── Resolution ──────────────────────────────────────────────────────────────

/** A unique match: exact first, then ignoring case. Ambiguity at either step fails closed. */
const uniqueByLabel = <A>(
  items: ReadonlyArray<A>,
  label: (item: A) => string,
  wanted: string,
): { readonly match?: A; readonly ambiguous?: ReadonlyArray<A> } => {
  for (const same of [
    (value: string) => value === wanted,
    (value: string) => value.toLowerCase() === wanted.toLowerCase(),
  ]) {
    const matches = items.filter((item) => same(label(item)));
    if (matches.length === 1) return { match: matches[0]! };
    if (matches.length > 1) return { ambiguous: matches };
  }
  return {};
};

const resolveEnvironment = (
  input: string,
  role: "source" | "mirror",
  peers: ReadonlyArray<PeerLinkName>,
  known: ReadonlyArray<EnvironmentId>,
  namesUnavailable: boolean,
): Effect.Effect<EnvironmentId, HistoryMirrorCliError> => {
  const wanted = input.trim();
  if (wanted.length === 0) return Effect.fail(usage(`Pass a ${role} environment ID or label.`));
  const byId = peers.find((peer) => peer.environmentId === wanted)?.environmentId;
  if (byId !== undefined) return Effect.succeed(byId);
  const knownId = known.find((environmentId) => environmentId === wanted);
  if (knownId !== undefined) return Effect.succeed(knownId);
  const { match, ambiguous } = uniqueByLabel(peers, (peer) => peer.label, wanted);
  if (match !== undefined) return Effect.succeed(match.environmentId);
  if (ambiguous !== undefined)
    return Effect.fail(
      new HistoryMirrorCliError({
        code: "ambiguous",
        detail: `"${wanted}" names ${ambiguous.length} linked environments (${ambiguous.map((peer) => peer.environmentId).join(", ")}). Pass the ${role} environment ID instead.`,
      }),
    );
  return Effect.fail(
    new HistoryMirrorCliError({
      code: "not_found",
      detail: namesUnavailable
        ? `"${wanted}" is not a known ${role} environment ID, and linked environment names could not be read to match it as a label.`
        : `No linked environment has the ID or label "${wanted}".`,
    }),
  );
};

// ── Runner ──────────────────────────────────────────────────────────────────

interface CommonFlags extends HistoryMirrorConnectionFlags {
  readonly json: boolean;
}

/** Connects with `scopes`, runs `body`, and prints a failure as one line (or JSON) on stderr. */
const runWith =
  <RC>(connect: HistoryMirrorConnector<RC>) =>
  <A, R>(
    flags: CommonFlags,
    scopes: ReadonlyArray<AuthEnvironmentScope>,
    body: (
      client: HistoryMirrorRpcClient,
      call: <B, E, R2>(
        effect: Effect.Effect<B, E, R2>,
      ) => Effect.Effect<B, HistoryMirrorCliError, R2>,
      origin: string,
    ) => Effect.Effect<A, HistoryMirrorCliError, R>,
    options?: { readonly timeout?: Duration.Duration; readonly onTimeout?: string },
  ) =>
    Effect.gen(function* () {
      const { client, origin } = yield* connect(flags, scopes);
      const call = <B, E, R2>(effect: Effect.Effect<B, E, R2>) =>
        effect.pipe(Effect.mapError(toCliError(origin)));
      return yield* body(client, call, origin);
    }).pipe(
      Effect.timeoutOrElse({
        duration: options?.timeout ?? REQUEST_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new HistoryMirrorCliError({
              code: "timeout",
              detail:
                options?.onTimeout ??
                "The server did not reply in time, so the outcome is unknown. Check the current state before you retry.",
            }),
          ),
      }),
      Effect.scoped,
      reportErrors(flags.json),
    );

const reportErrors =
  (json: boolean) =>
  <A, R>(effect: Effect.Effect<A, HistoryMirrorCliError, R>) =>
    effect.pipe(
      Effect.tapError((error) =>
        Console.error(json ? JSON.stringify(errorJson(error)) : `Error: ${error.message}`),
      ),
    );

/** Fails before connecting, reported like any other failure. */
const refuse = (json: boolean, error: HistoryMirrorCliError) =>
  Effect.fail(error).pipe(reportErrors(json));

const decodeInput =
  <S extends Schema.Decoder<unknown>>(schema: S) =>
  (input: unknown) =>
    Schema.decodeUnknownEffect(schema)(input).pipe(
      Effect.mapError((cause) => usage(`Invalid value: ${cause.message}`)),
    );

/** The linked environments' names; a refusal leaves label matching unavailable, not fatal. */
const readPeerNames = (
  client: HistoryMirrorRpcClient,
  call: <B, E, R2>(effect: Effect.Effect<B, E, R2>) => Effect.Effect<B, HistoryMirrorCliError, R2>,
) =>
  call(client["peerLinks.names"]({})).pipe(
    Effect.map(({ links }) => ({ links, unavailable: false })),
    Effect.catchIf(
      (error) => error.code !== "unreachable",
      () => Effect.succeed({ links: [] as ReadonlyArray<PeerLinkName>, unavailable: true }),
    ),
  );

// ── Flags ───────────────────────────────────────────────────────────────────

const common = { ...projectLocationFlags, json: jsonFlag };
const sourceFlag = Flag.String("source").pipe(
  Flag.withDescription("Source environment: its ID, or the unique label of a linked environment."),
  Flag.optional,
);

// ── Commands ────────────────────────────────────────────────────────────────

type Section<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: HistoryMirrorCliError };

const section = <A>(
  effect: Effect.Effect<A, HistoryMirrorCliError>,
): Effect.Effect<Section<A>, HistoryMirrorCliError> =>
  Effect.result(effect).pipe(
    Effect.flatMap((result): Effect.Effect<Section<A>, HistoryMirrorCliError> =>
      Result.isSuccess(result)
        ? Effect.succeed({ ok: true as const, value: result.success })
        : // An unreachable server fails the whole overview; a refused section only that section.
          result.failure.code === "unreachable"
          ? Effect.fail(result.failure)
          : Effect.succeed({ ok: false as const, error: result.failure }),
    ),
  );

const sectionText = <A>(title: string, value: Section<A>, lines: (value: A) => Array<string>) =>
  value.ok ? [title, ...lines(value.value)] : [title, `  unavailable: ${value.error.message}`];

export const makeHistoryMirrorCommand = <RC>(connect: HistoryMirrorConnector<RC>) => {
  const run = runWith(connect);

  const statusHandler = (flags: CommonFlags) =>
    run(flags, SCOPES.status, (client, call, origin) =>
      Effect.gen(function* () {
        const [grants, subscriptions, routes, peers] = yield* Effect.all(
          [
            section(call(client["jones.historyMirror.listGrants"]({}))),
            section(call(client["jones.historyMirror.listSubscriptions"]({}))),
            section(call(client["jones.historyMirror.listRoutes"]({}))),
            section(call(client["peerLinks.names"]({}))),
          ],
          { concurrency: "unbounded" },
        );
        const sections = { grants, subscriptions, routes };
        const failed = Object.values(sections).filter((value) => !value.ok);
        if (failed.length === Object.keys(sections).length && !failed[0]!.ok)
          return yield* failed[0]!.error;
        const unavailable = Object.fromEntries(
          Object.entries({ ...sections, peers }).flatMap(([key, value]) =>
            value.ok ? [] : [[key, errorJson(value.error).error]],
          ),
        );
        const names = peerMap(peers.ok ? peers.value.links : []);
        yield* emit(
          flags.json,
          {
            grants: grants.ok ? grants.value.grants : null,
            subscriptions: subscriptions.ok ? subscriptions.value.subscriptions : null,
            routes: routes.ok ? routes.value.routes : null,
            peers: peers.ok ? peers.value.links : null,
            ...(Object.keys(unavailable).length === 0 ? {} : { unavailable }),
          },
          () =>
            [
              `History mirror on ${origin}`,
              "",
              ...sectionText(
                "Inbound grants (linked environments that may mirror this one):",
                grants,
                (value) => grantLines(value.grants),
              ),
              "",
              ...sectionText("Mirrors hosted on this server:", subscriptions, (value) =>
                subscriptionLines(value.subscriptions, names),
              ),
              "",
              ...sectionText("Offline mirror routes:", routes, (value) =>
                routeLines(value.routes, names),
              ),
            ].join("\n"),
        );
      }),
    );

  const status = Command.make("status", common).pipe(
    Command.withDescription("Show grants, hosted mirrors and offline routes (the default)."),
    Command.withHandler(statusHandler),
  );

  const grants = Command.make("grants", common).pipe(
    Command.withDescription(
      "List inbound grants: linked sessions that may mirror this environment.",
    ),
    Command.withHandler((flags) =>
      run(flags, SCOPES.grants, (client, call) =>
        call(client["jones.historyMirror.listGrants"]({})).pipe(
          Effect.flatMap((result) =>
            emit(flags.json, result, () =>
              ["Inbound grants:", ...grantLines(result.grants)].join("\n"),
            ),
          ),
        ),
      ),
    ),
  );

  const grant = Command.make("grant", {
    ...common,
    sessionId: Flag.String("session-id").pipe(
      Flag.withDescription("The linked session to change."),
      Flag.optional,
    ),
    label: Flag.String("label").pipe(
      Flag.withDescription("The linked session's label; must match exactly one active session."),
      Flag.optional,
    ),
    expectedRevision: Flag.Int("expected-revision").pipe(
      Flag.withDescription(
        "Refuse the change unless the grant is still at this revision. Defaults to the revision read.",
      ),
      Flag.optional,
    ),
    sync: Flag.Boolean("sync").pipe(
      Flag.withAlias("allow-sync"),
      Flag.withDescription("Allow the linked environment to sync a mirror (--no-sync to stop)."),
      Flag.optional,
    ),
    offlineRead: Flag.Boolean("offline-read").pipe(
      Flag.withAlias("allow-offline-read"),
      Flag.withDescription(
        "Allow the mirror to answer reads while this environment is offline (--no-offline-read to stop).",
      ),
      Flag.optional,
    ),
    retentionDays: Flag.Int("retention-days").pipe(
      Flag.withDescription(
        `Days a mirror may serve offline reads (1-${HISTORY_MIRROR_LIMITS.maxRetentionDays}).`,
      ),
      Flag.optional,
    ),
    excludeProject: Flag.String("exclude-project").pipe(
      Flag.withDescription("Keep this project out of the mirror. Repeatable."),
      Flag.atLeast(0),
    ),
    includeProject: Flag.String("include-project").pipe(
      Flag.withDescription("Stop excluding this project. Repeatable."),
      Flag.atLeast(0),
    ),
    clearExcludedProjects: Flag.Boolean("clear-excluded-projects").pipe(
      Flag.withDescription("Stop excluding every project before applying --exclude-project."),
      Flag.withDefault(false),
    ),
  }).pipe(
    Command.withDescription("Change an inbound grant, keeping every setting not named."),
    Command.withHandler((flags) => {
      const changes =
        Option.isSome(flags.sync) ||
        Option.isSome(flags.offlineRead) ||
        Option.isSome(flags.retentionDays) ||
        flags.excludeProject.length > 0 ||
        flags.includeProject.length > 0 ||
        flags.clearExcludedProjects;
      if (Option.isSome(flags.sessionId) === Option.isSome(flags.label))
        return refuse(flags.json, usage("Pass exactly one of --session-id or --label."));
      if (!changes)
        return refuse(
          flags.json,
          usage(
            "Name a change: --sync/--no-sync, --offline-read/--no-offline-read, --retention-days, --exclude-project, --include-project or --clear-excluded-projects.",
          ),
        );
      if (
        Option.isSome(flags.retentionDays) &&
        (flags.retentionDays.value < 1 ||
          flags.retentionDays.value > HISTORY_MIRROR_LIMITS.maxRetentionDays)
      )
        return refuse(
          flags.json,
          usage(
            `--retention-days must be a whole number from 1 to ${HISTORY_MIRROR_LIMITS.maxRetentionDays}.`,
          ),
        );
      const overlap = flags.excludeProject.filter((id) => flags.includeProject.includes(id));
      if (overlap.length > 0)
        return refuse(
          flags.json,
          usage(`A project cannot be both excluded and included: ${overlap.join(", ")}.`),
        );
      return run(flags, SCOPES.grant, (client, call) =>
        Effect.gen(function* () {
          const { grants } = yield* call(client["jones.historyMirror.listGrants"]({}));
          const current = yield* Option.match(flags.sessionId, {
            onSome: (sessionId) => {
              const found = grants.find((row) => row.sessionId === sessionId);
              return found === undefined
                ? Effect.fail(
                    new HistoryMirrorCliError({
                      code: "inactive_link",
                      detail: `No active linked session has the ID ${sessionId}.`,
                    }),
                  )
                : Effect.succeed(found);
            },
            onNone: () => {
              const wanted = Option.getOrElse(flags.label, () => "");
              const { match, ambiguous } = uniqueByLabel(grants, (row) => row.label, wanted);
              if (match !== undefined) return Effect.succeed(match);
              return Effect.fail(
                ambiguous === undefined
                  ? new HistoryMirrorCliError({
                      code: "not_found",
                      detail: `No active linked session is labeled "${wanted}".`,
                    })
                  : new HistoryMirrorCliError({
                      code: "ambiguous",
                      detail: `"${wanted}" labels ${ambiguous.length} active linked sessions (${ambiguous.map((row) => row.sessionId).join(", ")}). Pass --session-id instead.`,
                    }),
              );
            },
          });
          const excluded = new Set<string>(
            flags.clearExcludedProjects ? [] : current.excludedProjectIds,
          );
          for (const id of flags.excludeProject) excluded.add(id);
          for (const id of flags.includeProject) excluded.delete(id);
          const input = yield* decodeInput(SetHistoryMirrorGrantInput)({
            sessionId: current.sessionId,
            expectedRevision: Option.getOrElse(flags.expectedRevision, () => current.revision),
            allowMirrorSync: Option.getOrElse(flags.sync, () => current.allowMirrorSync),
            allowOfflineMirrorRead: Option.getOrElse(
              flags.offlineRead,
              () => current.allowOfflineMirrorRead,
            ),
            excludedProjectIds: [...excluded],
            offlineRetentionDays: Option.getOrElse(
              flags.retentionDays,
              () => current.offlineRetentionDays,
            ),
          });
          const updated = yield* call(client["jones.historyMirror.setGrant"](input));
          yield* emit(flags.json, updated, () =>
            ["Grant updated:", ...grantLines([updated])].join("\n"),
          );
        }),
      );
    }),
  );

  const subscriptions = Command.make("subscriptions", common).pipe(
    Command.withDescription("List mirrors this server hosts for linked source environments."),
    Command.withHandler((flags) =>
      run(flags, SCOPES.readMirror, (client, call) =>
        Effect.gen(function* () {
          const result = yield* call(client["jones.historyMirror.listSubscriptions"]({}));
          const peers = yield* readPeerNames(client, call);
          yield* emit(flags.json, result, () =>
            [
              "Mirrors hosted on this server:",
              ...subscriptionLines(result.subscriptions, peerMap(peers.links)),
            ].join("\n"),
          );
        }),
      ),
    ),
  );

  /** Resolves `--source` against linked names and this server's subscriptions and routes. */
  const resolveSource = Effect.fn("historyMirror.cli.resolveSource")(function* (
    client: HistoryMirrorRpcClient,
    call: <B, E, R2>(
      effect: Effect.Effect<B, E, R2>,
    ) => Effect.Effect<B, HistoryMirrorCliError, R2>,
    source: Option.Option<string>,
    known: ReadonlyArray<EnvironmentId> = [],
  ) {
    if (Option.isNone(source)) return yield* usage("Pass --source <environment ID or label>.");
    const peers = yield* readPeerNames(client, call);
    const id = yield* resolveEnvironment(
      source.value,
      "source",
      peers.links,
      known,
      peers.unavailable,
    );
    return { id, peers };
  });

  const knownSources = (
    client: HistoryMirrorRpcClient,
    call: <B, E, R2>(
      effect: Effect.Effect<B, E, R2>,
    ) => Effect.Effect<B, HistoryMirrorCliError, R2>,
  ) =>
    call(client["jones.historyMirror.listSubscriptions"]({})).pipe(
      Effect.map(({ subscriptions }) => subscriptions.map((row) => row.sourceEnvironmentId)),
    );

  const subscribe = Command.make("subscribe", {
    ...common,
    source: sourceFlag,
    enable: Flag.Boolean("enable").pipe(
      Flag.withAlias("enabled"),
      Flag.withNegation("disable"),
      Flag.withDescription("Enable mirroring the source here (--disable to stop)."),
      Flag.optional,
    ),
    maxBytes: Flag.Int("max-bytes").pipe(
      Flag.withDescription("Storage cap for this mirror, in bytes (16 MiB to 64 GiB)."),
      Flag.optional,
    ),
    pollInterval: Flag.Int("poll-interval").pipe(
      Flag.withDescription("Seconds between syncs (60 to 3600)."),
      Flag.optional,
    ),
  }).pipe(
    Command.withDescription("Enable or disable mirroring a linked source environment here."),
    Command.withHandler((flags) => {
      if (Option.isNone(flags.enable))
        return refuse(flags.json, usage("Pass --enable or --disable."));
      const enabled = flags.enable.value;
      return run(flags, SCOPES.writeMirror, (client, call) =>
        Effect.gen(function* () {
          const known = yield* knownSources(client, call);
          const { id, peers } = yield* resolveSource(client, call, flags.source, known);
          const input = yield* decodeInput(SetHistoryMirrorSubscriptionInput)({
            sourceEnvironmentId: id,
            enabled,
            ...(Option.isSome(flags.maxBytes) ? { maxBytes: flags.maxBytes.value } : {}),
            ...(Option.isSome(flags.pollInterval)
              ? { pollIntervalSeconds: flags.pollInterval.value }
              : {}),
          });
          const updated = yield* call(client["jones.historyMirror.setSubscription"](input));
          yield* emit(flags.json, updated, () =>
            [
              `Mirror ${enabled ? "enabled" : "disabled"}:`,
              ...subscriptionLines([updated], peerMap(peers.links)),
            ].join("\n"),
          );
        }),
      );
    }),
  );

  const syncNow = Command.make("sync-now", { ...common, source: sourceFlag }).pipe(
    Command.withDescription("Sync a hosted mirror now and show its state."),
    Command.withHandler((flags) =>
      run(
        flags,
        SCOPES.writeMirror,
        (client, call) =>
          Effect.gen(function* () {
            const known = yield* knownSources(client, call);
            const { id, peers } = yield* resolveSource(client, call, flags.source, known);
            const updated = yield* call(
              client["jones.historyMirror.syncNow"]({ sourceEnvironmentId: id }),
            );
            yield* emit(flags.json, updated, () =>
              ["Mirror synced:", ...subscriptionLines([updated], peerMap(peers.links))].join("\n"),
            );
          }),
        {
          timeout: SYNC_TIMEOUT,
          onTimeout:
            "The sync did not finish in time and may still be running. Check `t3 jones history-mirror subscriptions`.",
        },
      ),
    ),
  );

  const purge = Command.make("purge", {
    ...common,
    source: sourceFlag,
    yes: Flag.Boolean("yes").pipe(
      Flag.withDescription("Confirm deleting this server's mirror of the source."),
      Flag.withDefault(false),
    ),
  }).pipe(
    Command.withDescription("Delete the mirror this server keeps of a source environment."),
    Command.withHandler((flags) => {
      if (!flags.yes)
        return refuse(
          flags.json,
          new HistoryMirrorCliError({
            code: "confirmation_required",
            detail:
              "Purging deletes this server's mirrored threads for the source. Pass --yes to confirm. The source keeps its own history.",
          }),
        );
      return run(flags, SCOPES.writeMirror, (client, call) =>
        Effect.gen(function* () {
          const known = yield* knownSources(client, call);
          const { id, peers } = yield* resolveSource(client, call, flags.source, known);
          const { purged } = yield* call(
            client["jones.historyMirror.purgeMirror"]({ sourceEnvironmentId: id }),
          );
          yield* emit(flags.json, { sourceEnvironmentId: id, purged }, () =>
            purged
              ? `Purged the mirror of ${named(peerMap(peers.links), id)}.`
              : `No mirror of ${named(peerMap(peers.links), id)} was stored.`,
          );
        }),
      );
    }),
  );

  const routes = Command.make("routes", common).pipe(
    Command.withDescription(
      "List offline mirror routes: where to read a source while it is offline.",
    ),
    Command.withHandler((flags) =>
      run(flags, SCOPES.readMirror, (client, call) =>
        Effect.gen(function* () {
          const result = yield* call(client["jones.historyMirror.listRoutes"]({}));
          const peers = yield* readPeerNames(client, call);
          yield* emit(flags.json, result, () =>
            ["Offline mirror routes:", ...routeLines(result.routes, peerMap(peers.links))].join(
              "\n",
            ),
          );
        }),
      ),
    ),
  );

  const route = Command.make("route", {
    ...common,
    source: sourceFlag,
    mirror: Flag.String("mirror").pipe(
      Flag.withDescription(
        "Mirror environment: its ID, or the unique label of a linked environment.",
      ),
      Flag.optional,
    ),
    enable: Flag.Boolean("enable").pipe(
      Flag.withAlias("enabled"),
      Flag.withNegation("disable"),
      Flag.withDescription(
        "Enable the route (the default; --disable keeps it but stops using it).",
      ),
      Flag.optional,
    ),
    clear: Flag.Boolean("clear").pipe(
      Flag.withDescription("Remove the source's route."),
      Flag.withDefault(false),
    ),
  }).pipe(
    Command.withDescription(
      "Set, toggle or clear the linked mirror this server reads a source from while it is offline.",
    ),
    Command.withHandler((flags) => {
      if (flags.clear && (Option.isSome(flags.mirror) || Option.isSome(flags.enable)))
        return refuse(flags.json, usage("--clear takes no --mirror, --enable or --disable."));
      if (!flags.clear && Option.isNone(flags.mirror))
        return refuse(flags.json, usage("Pass --mirror <environment ID or label>, or --clear."));
      return run(flags, SCOPES.writeMirror, (client, call) =>
        Effect.gen(function* () {
          const { routes } = yield* call(client["jones.historyMirror.listRoutes"]({}));
          const { id: source, peers } = yield* resolveSource(
            client,
            call,
            flags.source,
            routes.map((row) => row.sourceEnvironmentId),
          );
          const mirror = Option.isSome(flags.mirror)
            ? yield* resolveEnvironment(
                flags.mirror.value,
                "mirror",
                peers.links,
                routes.map((row) => row.mirrorEnvironmentId),
                peers.unavailable,
              )
            : null;
          const input = yield* decodeInput(SetHistoryMirrorRouteInput)({
            sourceEnvironmentId: source,
            mirrorEnvironmentId: mirror,
            ...(Option.isSome(flags.enable) ? { enabled: flags.enable.value } : {}),
          });
          const result = yield* call(client["jones.historyMirror.setRoute"](input));
          const names = peerMap(peers.links);
          yield* emit(flags.json, result, () =>
            result.route === null
              ? `Cleared the offline mirror route for ${named(names, source)}.`
              : ["Route set:", ...routeLines([result.route], names)].join("\n"),
          );
        }),
      );
    }),
  );

  return Command.make("history-mirror", common).pipe(
    Command.withDescription(
      "Inspect and manage the read-only thread-history mirror of the running server.",
    ),
    Command.withHandler(statusHandler),
    Command.withSubcommands([
      status,
      grants,
      grant,
      subscriptions,
      subscribe,
      syncNow,
      purge,
      routes,
      route,
    ]),
  );
};

export const historyMirrorCommand = makeHistoryMirrorCommand(connectLocalServer);
