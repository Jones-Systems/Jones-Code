// oxlint-disable effecttsgo/node-builtin-import -- Request IDs match the desktop updater's own.
import * as NodeCrypto from "node:crypto";
import type { DesktopUpdateStatusReport } from "@t3tools/contracts/resourceTelemetry";
import type {
  JonesUpdateInstallInput,
  JonesUpdateState,
} from "@t3tools/contracts/jones/jonesUpdates";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { DesktopTelemetryReceiver } from "../../resourceTelemetry/DesktopTelemetryReceiver.ts";
import type { AdmissionTicket, UpdateAdmissionFence } from "../updates/UpdateAdmissionFence.ts";

export interface UnattendedSkip {
  readonly code: string;
  readonly reason: string;
}

/** Runs last before the commit; a reason ends the install with nothing handed over. */
export type BeforeDesktopCommit = (requestId: string) => Effect.Effect<string | undefined>;

export interface DesktopUnattended {
  /** The laptop's own guards for this stage, read without starting anything. */
  readonly readiness: (stagedHandle: string) => Effect.Effect<UnattendedSkip | undefined>;
  /** Swaps this stage for the newest build, unless that is one of `attemptedSources`. */
  readonly replace: (
    stagedHandle: string,
    attemptedSources: ReadonlyArray<string>,
  ) => Effect.Effect<{ readonly skip: UnattendedSkip } | { readonly state: JonesUpdateState }>;
  /**
   * Hands this stage to the desktop with new work fenced off. Returns a skip when nothing was
   * handed over, so the build keeps its one attempt.
   */
  readonly install: (
    input: JonesUpdateInstallInput,
    hooks: {
      /** The rules again, once no new work can start unseen. */
      readonly finalCheck: Effect.Effect<UnattendedSkip | undefined>;
      /** Durably spends the build's attempt; false when it was already spent. */
      readonly beginAttempt: Effect.Effect<boolean>;
      /** The desktop kept running after the handoff, so the attempt failed. */
      readonly onEnded: (reason: string) => Effect.Effect<void>;
    },
  ) => Effect.Effect<UnattendedSkip | undefined>;
}

/** Declared, because an inferred union gives both members an optional `skip`. */
type DesktopAnswer =
  | { readonly skip: UnattendedSkip }
  | { readonly state: JonesUpdateState | undefined };

/** The desktop's guards include a deep signature check of two app bundles. */
const READINESS_TIMEOUT = "5 minutes";
/** As long as an ordinary download may take. */
const REPLACE_TIMEOUT = "20 minutes";
/** Past this the desktop neither restarted nor reported, and holding new work back helps nobody. */
export const HANDOFF_TIMEOUT = "35 minutes";

const NOT_ANSWERED: UnattendedSkip = {
  code: "guards-unavailable",
  reason: "The desktop app did not answer whether this laptop is ready.",
};
const REPLACEMENT_UNKNOWN: UnattendedSkip = {
  code: "replacement-unknown",
  reason: "The desktop app did not report whether it replaced the build that failed.",
};

/**
 * Why the desktop stopped a committed install without restarting this server, once a report shows
 * it. A successful install ends this process instead.
 */
export function createHandoffWatch(requestId: string) {
  let started = false;
  return (report: DesktopUpdateStatusReport): string | undefined => {
    const message = report.reason ?? report.state.message ?? undefined;
    if (report.requestId === requestId && report.outcome === "failed")
      return message ?? "The desktop app could not start the installation.";
    const phase = report.state.jones?.phase;
    if (phase === "preparing" || phase === "installing") started = true;
    else if (started && phase !== undefined)
      return message ?? "The desktop app stopped the installation.";
    return undefined;
  };
}

export const makeDesktopUnattended = (options: {
  readonly receiver: Pick<
    DesktopTelemetryReceiver["Service"],
    "desktopUpdates" | "requestDesktopUpdate"
  >;
  readonly fence: UpdateAdmissionFence["Service"];
  /** The ordinary staged install, with `beforeCommit` run between its rebind and its commit. */
  readonly install: (
    input: JonesUpdateInstallInput,
    beforeCommit: BeforeDesktopCommit,
  ) => Effect.Effect<JonesUpdateState>;
  /** Starts queued runs the fence refused while it was up. */
  readonly reopened: Effect.Effect<void>;
}): DesktopUnattended => {
  const { receiver, fence } = options;
  /** The desktop's answer to one request: its state, or why it refused. */
  const ask = Effect.fn("UnattendedUpdates.ask")(function* (
    target: Parameters<typeof receiver.requestDesktopUpdate>[1],
    timeout: Duration.Input,
    unanswered: UnattendedSkip,
  ) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const requestId = NodeCrypto.randomUUID();
        const { changes } = yield* receiver.desktopUpdates;
        yield* receiver.requestDesktopUpdate(requestId, target);
        const answer = yield* changes.pipe(
          Stream.filter((report) => report.requestId === requestId && report.outcome !== undefined),
          Stream.runHead,
          Effect.timeoutOption(timeout),
        );
        const report = Option.getOrUndefined(Option.flatten(answer));
        if (report === undefined) return { skip: unanswered };
        return report.outcome === "ready-to-install"
          ? { state: report.state.jones }
          : {
              skip: {
                code: report.unattendedGuard ?? unanswered.code,
                reason: report.reason ?? unanswered.reason,
              },
            };
      }),
    ).pipe(Effect.orElseSucceed(() => ({ skip: unanswered })));
  });
  const readiness: DesktopUnattended["readiness"] = (stagedHandle) =>
    ask({ action: "unattended-readiness", stagedHandle }, READINESS_TIMEOUT, NOT_ANSWERED).pipe(
      Effect.map((answer) => ("skip" in answer ? answer.skip : undefined)),
    );
  const replace: DesktopUnattended["replace"] = (stagedHandle, attemptedSources) =>
    ask(
      { action: "unattended-replace", stagedHandle, attemptedSources },
      REPLACE_TIMEOUT,
      REPLACEMENT_UNKNOWN,
    ).pipe(
      Effect.map((answer: DesktopAnswer) => {
        if ("skip" in answer) return answer;
        const { state } = answer;
        return state === undefined ? { skip: REPLACEMENT_UNKNOWN } : { state };
      }),
    );

  const install: DesktopUnattended["install"] = Effect.fn("UnattendedUpdates.install")(
    function* (input, hooks) {
      const result: { skip?: UnattendedSkip; handedOver?: Deferred.Deferred<string> } = {};
      const release = (ticket: AdmissionTicket) =>
        ticket.release.pipe(
          Effect.flatMap((refused) => (refused ? options.reopened : Effect.void)),
        );
      const beforeCommit: BeforeDesktopCommit = Effect.fnUntraced(function* (requestId) {
        const withdraw = (next: UnattendedSkip) => {
          result.skip = next;
          return next.reason;
        };
        if (!(yield* fence.attached))
          return withdraw({
            code: "admission-unavailable",
            reason: "New work on this computer cannot be held back during an installation.",
          });
        const raised = yield* Effect.option(fence.raise("automatic"));
        if (Option.isNone(raised))
          return withdraw({
            code: "update-in-progress",
            reason: "Another installation was already handing off.",
          });
        const ticket = raised.value;
        let held = true;
        return yield* Effect.gen(function* () {
          const refused = yield* hooks.finalCheck;
          if (refused !== undefined) return withdraw(refused);
          if (!(yield* ticket.handOff))
            return withdraw({
              code: "work-arrived",
              reason: "New work started just before the installation, so it was withdrawn.",
            });
          // Spent before the desktop can act, so nothing that follows can lead to a second try.
          if (!(yield* hooks.beginAttempt))
            return withdraw({
              code: "already-attempted",
              reason: "This build already had its one unattended attempt.",
            });
          const ended = yield* Deferred.make<string>();
          const listening = yield* Deferred.make<void>();
          result.handedOver = ended;
          held = false;
          yield* ticket.settle(
            Effect.scoped(
              Effect.gen(function* () {
                const { changes } = yield* receiver.desktopUpdates;
                yield* Deferred.succeed(listening, undefined);
                const watch = createHandoffWatch(requestId);
                const reported = changes.pipe(
                  Stream.map(watch),
                  Stream.filter((reason) => reason !== undefined),
                  Stream.runHead,
                  Effect.flatMap(
                    Option.match({ onNone: () => Effect.never, onSome: Effect.succeed }),
                  ),
                );
                return yield* Effect.raceFirst(reported, Deferred.await(ended)).pipe(
                  Effect.timeoutOrElse({
                    duration: HANDOFF_TIMEOUT,
                    orElse: () =>
                      Effect.succeed("The desktop app neither restarted nor reported an outcome."),
                  }),
                );
              }),
            ).pipe(Effect.flatMap(hooks.onEnded), Effect.ensuring(release(ticket))),
          );
          yield* Deferred.await(listening);
          return undefined;
        }).pipe(Effect.ensuring(Effect.suspend(() => (held ? release(ticket) : Effect.void))));
      });
      const state = yield* options.install(input, beforeCommit);
      if (result.skip !== undefined) return result.skip;
      if (state.phase === "installing") return undefined;
      const reason = state.message ?? "The staged build could not be prepared for installation.";
      if (result.handedOver !== undefined) {
        // The commit never reached the desktop. The attempt stays spent.
        yield* Deferred.succeed(result.handedOver, reason);
        return undefined;
      }
      return { code: "stage-unavailable", reason };
    },
  );
  return { readiness, replace, install };
};
