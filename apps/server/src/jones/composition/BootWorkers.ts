import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * Jones workers server.ts must start: layers whose only output is a started background effect, or
 * a service variant that adds a loop. Dropping one still typechecks, so each calls
 * {@link bootWorkerStarted} where it starts and serverBoot.test.ts builds the real root to compare.
 * Keep the list sorted; `boot-manifest.json` mirrors it.
 */
export const BOOT_WORKERS = [
  "destructive-guard-sweep",
  "error-desk",
  "held-queue-expiry",
  "history-mirror",
  "provider-auto-updater",
  "remote-admission-origin",
  "remote-admission-resume",
  "remote-delegation-follower",
  "settlement-origin-retention",
  "slot-pool-reconciler",
  "thread-result-dependencies",
  "unattended-updates",
  "work-mode",
  "workstream-fleet",
  "worktree-publish-reconcile",
] as const;

export type BootWorkerId = (typeof BOOT_WORKERS)[number];

/** Observes boot workers as they start. Production keeps the default, which records nothing. */
export const BootWorkerRecorder = Context.Reference<{
  readonly started: (id: BootWorkerId) => void;
}>("t3/jones/composition/BootWorkerRecorder", {
  defaultValue: () => ({ started: () => {} }),
});

/** Records that the composition started this worker; call it where the worker starts. */
export const bootWorkerStarted = Effect.fn("BootWorkers.started")(function* (id: BootWorkerId) {
  const recorder = yield* BootWorkerRecorder;
  recorder.started(id);
});
