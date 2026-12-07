import type {
  ProjectId,
  ProjectSettingsOverrides,
  ServerSettings,
  ServerSettingsError,
} from "@t3tools/contracts";
import type {
  LocalDefaultHealth,
  RepoFreshnessProjectHealth,
} from "@t3tools/contracts/jones/repoFreshness";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettingsService from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import {
  skipRepoFreshnessCheckout,
  type RepoFreshnessCheckout,
  type RepoFreshnessCheckoutSkipReason,
} from "./repoFreshnessCheckout.ts";
import type { RepoFreshnessRemote, VerifiedRepoDefault } from "./repoFreshnessGit.ts";

type Cadence = NonNullable<ProjectSettingsOverrides["repoFreshnessCadenceSeconds"]>;
type Verification = VerifiedRepoDefault & { readonly checkedAtMs: number };
type Attempt =
  | { readonly status: "succeeded"; readonly verification: Verification }
  | { readonly status: "failed"; readonly checkedAtMs: number };
type Evidence = { readonly latestVerified: Verification | null; readonly latestAttempt: Attempt };

export interface RepoFreshnessStatus {
  readonly projectId: ProjectId;
  readonly cadenceSeconds: Cadence;
  readonly target:
    | { readonly status: "resolved"; readonly remoteName: string }
    | {
        readonly status: "unavailable";
        readonly reason:
          | "project-missing"
          | "project-state-unavailable"
          | "remote-unresolved"
          | "target-changed";
      };
  readonly latestVerified: Verification | null;
  readonly latestAttempt: Attempt | null;
  readonly freshness: "unknown" | "fresh" | "stale" | "cadence-off";
  readonly localDefault?: LocalDefaultHealth;
}

type ProjectBinding =
  | {
      readonly cadence: Cadence;
      readonly autoPull: boolean;
      readonly projectTitle: string;
      readonly remote: RepoFreshnessRemote;
      readonly workspaceRoot: string;
    }
  | {
      readonly cadence: Cadence;
      readonly reason: Extract<RepoFreshnessStatus["target"], { status: "unavailable" }>["reason"];
    };

interface RefreshResult {
  readonly status: RepoFreshnessStatus;
  readonly checkout: RepoFreshnessCheckout;
}

export class RepoFreshness extends Context.Service<
  RepoFreshness,
  {
    readonly status: (projectId: ProjectId) => Effect.Effect<RepoFreshnessStatus>;
    /** Fetch-only verification for launch. */
    readonly checkForLaunch: (projectId: ProjectId) => Effect.Effect<RepoFreshnessStatus>;
    readonly activateWorkspace: (cwd: string) => Effect.Effect<void>;
    readonly health: Stream.Stream<ReadonlyArray<RepoFreshnessProjectHealth>>;
    readonly checkHealth: (
      projectId: ProjectId,
      action: "check" | "fast-forward",
    ) => Effect.Effect<RefreshResult>;
    readonly refresh: (projectId: ProjectId) => Effect.Effect<RefreshResult>;
  }
>()("t3/jones/git/RepoFreshness") {}

const cadenceFor = (settings: ServerSettings, id: ProjectId): Cadence =>
  settings.projectSettingsOverrides[id]?.repoFreshnessCadenceSeconds ?? 0;

const cadenceMs = (seconds: Cadence) => seconds * 1_000;
const attemptTime = (attempt: Attempt) =>
  attempt.status === "succeeded" ? attempt.verification.checkedAtMs : attempt.checkedAtMs;

const TICK_MS = 5_000;
const ACTIVE_CADENCE_SECONDS = 300;
const ACTIVE_LIFETIME_MS = 60 * 60 * 1_000;
const MAX_EVIDENCE = 2_048;
const staggerMs = (projectId: ProjectId) => {
  let hash = 0;
  for (const character of projectId) hash = Math.imul(31, hash) + character.charCodeAt(0);
  return (Math.abs(hash) % 6) * TICK_MS;
};

const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const scope = yield* Effect.scope;
  const evidence = new Map<string, { observed?: Evidence }>();
  const flights = new Map<string, Fiber.Fiber<Evidence>>();
  const due = new Map<ProjectId, { cadence: Cadence; at: number }>();
  const scheduledProjects = new Set<ProjectId>();
  const active = new Map<ProjectId, number>();
  const health = yield* SubscriptionRef.make<ReadonlyArray<RepoFreshnessProjectHealth>>([]);
  const localBindings = new Map<ProjectId, { identity: string; root: string }>();
  const projectChecks = yield* KeyedLock.make<ProjectId>();

  const publish = (row: RepoFreshnessProjectHealth) =>
    SubscriptionRef.update(health, (rows) => [
      ...rows.filter((item) => item.projectId !== row.projectId),
      row,
    ]);

  const markActive = Effect.fn("RepoFreshness.markActive")(function* (projectId: ProjectId) {
    active.set(projectId, (yield* Clock.currentTimeMillis) + ACTIVE_LIFETIME_MS);
  });

  const activateWorkspace = Effect.fn("RepoFreshness.activateWorkspace")(
    function* (cwd: string) {
      const project = yield* projects.findActiveByWorkspaceRoot(cwd);
      if (Option.isSome(project)) yield* markActive(project.value.projectId);
    },
    (effect) => Effect.ignore(effect),
  );

  const resolve = Effect.fn("RepoFreshness.resolve")(
    function* (
      projectId: ProjectId,
    ): Effect.fn.Return<ProjectBinding, ProjectStore.ProjectStoreV2Error | ServerSettingsError> {
      const [current, project] = yield* Effect.all([
        settings.getSettings,
        projects.getShell(projectId),
      ]);
      const cadence = cadenceFor(current, projectId);
      if (Option.isNone(project) || project.value.archivedAt != null)
        return { cadence, reason: "project-missing" } as const;
      const remote = yield* git.resolveRepoFreshnessRemote(project.value.workspaceRoot);
      return remote === null
        ? ({ cadence, reason: "remote-unresolved" } as const)
        : {
            cadence,
            autoPull: resolveProjectSettings(current, projectId).settings.defaultAutoPull,
            projectTitle: project.value.title,
            remote,
            workspaceRoot: project.value.workspaceRoot,
          };
    },
    Effect.orElseSucceed(() => ({ cadence: 0, reason: "project-state-unavailable" }) as const),
  );

  const snapshot = Effect.fn("RepoFreshness.snapshot")(function* (
    projectId: ProjectId,
    cadenceSeconds: Cadence,
    target: RepoFreshnessStatus["target"],
    observed?: Evidence,
    localDefault?: LocalDefaultHealth,
  ) {
    const latestVerified = observed?.latestVerified ?? null;
    const now = yield* Clock.currentTimeMillis;
    return {
      projectId,
      cadenceSeconds,
      target,
      latestVerified,
      latestAttempt: observed?.latestAttempt ?? null,
      ...(localDefault === undefined ? {} : { localDefault }),
      freshness:
        latestVerified === null
          ? "unknown"
          : cadenceSeconds === 0
            ? "cadence-off"
            : now - latestVerified.checkedAtMs >= 2.5 * cadenceMs(cadenceSeconds)
              ? "stale"
              : "fresh",
    } satisfies RepoFreshnessStatus;
  });

  const startCheck = Effect.fn("RepoFreshness.startCheck")(function* (remote: RepoFreshnessRemote) {
    const pending = flights.get(remote.identity);
    if (pending) return pending;
    const entry = evidence.get(remote.identity) ?? {};
    evidence.delete(remote.identity);
    evidence.set(remote.identity, entry);
    const oldest = evidence.keys().next().value;
    if (evidence.size > MAX_EVIDENCE && oldest !== undefined) evidence.delete(oldest);
    const check = Effect.gen(function* () {
      const selected = yield* remote.check.pipe(Effect.option);
      const checkedAtMs = yield* Clock.currentTimeMillis;
      const observed: Evidence = Option.match(selected, {
        onNone: () => ({
          latestVerified: entry.observed?.latestVerified ?? null,
          latestAttempt: { status: "failed", checkedAtMs },
        }),
        onSome: (value) => {
          const verification = { ...value, checkedAtMs };
          return {
            latestVerified: verification,
            latestAttempt: { status: "succeeded", verification },
          };
        },
      });
      entry.observed = observed;
      return observed;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          flights.delete(remote.identity);
        }),
      ),
    );
    const fiber = yield* Effect.forkIn(check, scope, {
      startImmediately: false,
      uninterruptible: false,
    });
    flights.set(remote.identity, fiber);
    return fiber;
  }, Effect.uninterruptible);

  const status = Effect.fn("RepoFreshness.status")(function* (projectId: ProjectId) {
    const binding = yield* resolve(projectId);
    const local = (yield* SubscriptionRef.get(health)).find((row) => row.projectId === projectId);
    const cachedBinding = localBindings.get(projectId);
    return "remote" in binding
      ? yield* snapshot(
          projectId,
          binding.cadence,
          { status: "resolved", remoteName: binding.remote.remoteName },
          evidence.get(binding.remote.identity)?.observed,
          cachedBinding?.identity === binding.remote.identity &&
            cachedBinding.root === binding.workspaceRoot &&
            local?.localDefault
            ? { ...local.localDefault, autoPull: binding.autoPull }
            : undefined,
        )
      : yield* snapshot(projectId, binding.cadence, {
          status: "unavailable",
          reason: binding.reason,
        });
  });

  const checkProject = Effect.fn("RepoFreshness.checkProject")(function* (
    projectId: ProjectId,
    scheduledRoot?: string,
  ) {
    const binding = yield* resolve(projectId);
    if (!("remote" in binding)) {
      return {
        status: yield* snapshot(projectId, binding.cadence, {
          status: "unavailable",
          reason: binding.reason,
        }),
        reason: "target-unavailable",
      } as const;
    }
    const target = { status: "resolved", remoteName: binding.remote.remoteName } as const;
    if (
      scheduledRoot !== undefined &&
      (scheduledRoot !== binding.workspaceRoot ||
        (!binding.cadence && !binding.autoPull && !active.has(projectId)))
    ) {
      return {
        status: yield* snapshot(projectId, binding.cadence, target),
        reason: binding.cadence ? "target-changed" : "cadence-disabled",
      } as const;
    }
    const identity = binding.remote.identity;
    const prior = evidence.get(identity)?.observed;
    const pending = flights.get(identity);
    const now = yield* Clock.currentTimeMillis;
    const cadence = binding.cadence || ACTIVE_CADENCE_SECONDS;
    const dueAt = prior === undefined ? 0 : attemptTime(prior.latestAttempt) + cadenceMs(cadence);
    // Only the remote evidence is shared. Each due project evaluates its own checkout and opt-in.
    const checked =
      scheduledRoot !== undefined && pending === undefined && prior !== undefined && dueAt > now
        ? prior
        : yield* Fiber.join(yield* startCheck(binding.remote));
    if (scheduledRoot !== undefined) {
      due.set(projectId, {
        cadence,
        at: attemptTime(checked.latestAttempt) + cadenceMs(cadence),
      });
    }
    const current = yield* resolve(projectId);
    if (!("remote" in current) || current.remote.identity !== identity) {
      return {
        status: yield* snapshot(projectId, current.cadence, {
          status: "unavailable",
          reason: "target-changed",
        }),
        reason: "target-changed",
      } as const;
    }
    const status = yield* snapshot(projectId, current.cadence, target, checked);
    if (
      current.workspaceRoot !== binding.workspaceRoot ||
      current.remote.checkoutIdentity !== binding.remote.checkoutIdentity
    ) {
      return { status, reason: "target-changed" } as const;
    }
    return { status, current, checked };
  });

  const refreshProject = Effect.fn("RepoFreshness.refreshProject")(function* (
    projectId: ProjectId,
    action: "auto" | "check" | "fast-forward",
    scheduledRoot?: string,
  ): Effect.fn.Return<RefreshResult> {
    const outcome = yield* checkProject(projectId, scheduledRoot);
    const { status } = outcome;
    if ("reason" in outcome && outcome.reason !== undefined)
      return { status, checkout: skipRepoFreshnessCheckout(outcome.reason) };
    const { current: binding, checked } = outcome;
    const previousBinding = localBindings.get(projectId);
    const prior =
      previousBinding?.identity === binding.remote.identity &&
      previousBinding.root === binding.workspaceRoot
        ? (yield* SubscriptionRef.get(health)).find((row) => row.projectId === projectId)
            ?.localDefault
        : null;
    const finish = Effect.fnUntraced(function* (
      localDefault: LocalDefaultHealth | null,
      checkout: RepoFreshnessCheckout,
    ) {
      localBindings.set(projectId, {
        identity: binding.remote.identity,
        root: binding.workspaceRoot,
      });
      yield* publish({
        projectId,
        projectTitle: binding.projectTitle,
        checking: false,
        localDefault,
      });
      return {
        status: { ...status, ...(localDefault === null ? {} : { localDefault }) },
        checkout,
      };
    });

    if (!binding.remote.isPrimaryCheckout) {
      return yield* finish(
        null,
        skipRepoFreshnessCheckout(
          checked.latestAttempt.status === "failed" ? "verification-failed" : "linked-worktree",
        ),
      );
    }

    if (checked.latestAttempt.status === "failed") {
      return yield* finish(
        {
          branchName: prior?.branchName ?? checked.latestVerified?.branchName ?? null,
          aheadCount: prior?.aheadCount ?? null,
          behindCount: prior?.behindCount ?? null,
          behindSinceMs: prior?.behindSinceMs ?? null,
          lastVerifiedAtMs: prior?.lastVerifiedAtMs ?? null,
          autoPull: binding.autoPull,
          blocker: "fetch_or_auth_failed",
        },
        skipRepoFreshnessCheckout("verification-failed"),
      );
    }
    const verified = checked.latestAttempt.verification;

    const authorize = Effect.gen(function* () {
      const project = yield* projects.getShell(projectId);
      if (
        Option.isNone(project) ||
        project.value.archivedAt != null ||
        project.value.workspaceRoot !== binding.workspaceRoot ||
        evidence.get(binding.remote.identity)?.observed !== checked
      )
        return "target-changed";
      const policy = yield* settings.getSettings;
      return action === "fast-forward" ||
        resolveProjectSettings(policy, projectId).settings.defaultAutoPull
        ? null
        : "auto-pull-disabled";
    }).pipe(
      Effect.orElseSucceed(() => "target-unavailable" as const),
    ) satisfies Effect.Effect<RepoFreshnessCheckoutSkipReason | null>;
    const permission = action === "check" ? "inspection-only" : yield* authorize;
    const checkout =
      permission === null
        ? yield* binding.remote.updateCheckout(verified, authorize)
        : skipRepoFreshnessCheckout(permission);
    const measurement = yield* binding.remote.inspectCheckout(
      verified,
      permission === null ? checkout : undefined,
    );
    const usePrior = measurement.behindCount === null && prior?.branchName === verified.branchName;
    return yield* finish(
      {
        ...measurement,
        ...(usePrior
          ? {
              aheadCount: prior.aheadCount,
              behindCount: prior.behindCount,
              behindSinceMs: prior.behindSinceMs ?? null,
            }
          : {}),
        branchName: verified.branchName,
        lastVerifiedAtMs:
          measurement.behindCount === null
            ? usePrior
              ? prior.lastVerifiedAtMs
              : null
            : verified.checkedAtMs,
        autoPull: binding.autoPull,
      },
      checkout,
    );
  });

  const runProject = Effect.fn("RepoFreshness.runProject")(function* (
    projectId: ProjectId,
    action: "auto" | "check" | "fast-forward",
    scheduledRoot?: string,
  ) {
    return yield* projectChecks.withLock(
      projectId,
      Effect.gen(function* () {
        const existing = (yield* SubscriptionRef.get(health)).find(
          (row) => row.projectId === projectId,
        );
        if (existing) yield* publish({ ...existing, checking: true });
        return yield* refreshProject(projectId, action, scheduledRoot);
      }).pipe(
        Effect.ensuring(
          SubscriptionRef.update(health, (rows) =>
            rows.some((row) => row.projectId === projectId && row.checking)
              ? rows.map((row) => (row.projectId === projectId ? { ...row, checking: false } : row))
              : rows,
          ),
        ),
      ),
    );
  });

  const tick = Effect.fn("RepoFreshness.tick")(function* () {
    const current = yield* settings.getSettings;
    const now = yield* Clock.currentTimeMillis;
    for (const [id, until] of active) if (until <= now) active.delete(id);
    if (
      active.size === 0 &&
      localBindings.size === 0 &&
      !Object.values(current.projectSettingsOverrides).some(
        (entry) => entry.repoFreshnessCadenceSeconds,
      )
    ) {
      due.clear();
      return;
    }
    const registered = yield* projects.listShells();
    const available = new Set(registered.filter((p) => p.archivedAt == null).map((p) => p.id));
    for (const id of localBindings.keys()) if (!available.has(id)) localBindings.delete(id);
    yield* SubscriptionRef.update(health, (rows) =>
      rows.some((row) => !available.has(row.projectId))
        ? rows.filter((row) => available.has(row.projectId))
        : rows,
    );
    const enabled = new Set<ProjectId>();
    const ready: Array<{ project: (typeof registered)[number]; cadence: Cadence; at: number }> = [];
    for (const project of registered) {
      if (!available.has(project.id)) continue;
      const cadence =
        cadenceFor(current, project.id) || (active.has(project.id) ? ACTIVE_CADENCE_SECONDS : 0);
      if (cadence === 0) continue;
      enabled.add(project.id);
      const previous = due.get(project.id);
      const at = previous?.cadence === cadence ? previous.at : now + staggerMs(project.id);
      due.set(project.id, { cadence, at });
      if (at <= now && !scheduledProjects.has(project.id)) ready.push({ project, cadence, at });
    }
    for (const id of due.keys()) if (!enabled.has(id)) due.delete(id);
    ready.sort((a, b) => a.at - b.at);
    for (const {
      project: { id, workspaceRoot },
      cadence,
    } of ready) {
      if (scheduledProjects.size >= 2) break;
      due.set(id, { cadence, at: now + cadenceMs(cadence) });
      scheduledProjects.add(id);
      yield* Effect.forkIn(
        runProject(id, "auto", workspaceRoot).pipe(
          Effect.provideService(GitVcsDriver.BackgroundGitWork, true),
          Effect.ensuring(
            Effect.sync(() => {
              scheduledProjects.delete(id);
            }),
          ),
        ),
        scope,
      );
    }
  });

  yield* forkParked(
    Effect.forever(tick().pipe(Effect.ignore, Effect.andThen(Effect.sleep(TICK_MS)))),
  );
  return RepoFreshness.of({
    status,
    checkForLaunch: Effect.fn("RepoFreshness.checkForLaunch")(function* (projectId: ProjectId) {
      yield* markActive(projectId);
      // Worktree creation only needs the verified object. The active-project
      // check uses the same evidence and inspects the checkout off the launch path.
      return (yield* checkProject(projectId)).status;
    }),
    activateWorkspace,
    health: SubscriptionRef.changes(health).pipe(Stream.changesWith((a, b) => a === b)),
    checkHealth: Effect.fn("RepoFreshness.checkHealth")(function* (projectId, action) {
      yield* markActive(projectId);
      return yield* runProject(projectId, action);
    }),
    refresh: Effect.fnUntraced(function* (projectId: ProjectId) {
      yield* markActive(projectId);
      return yield* runProject(projectId, "auto");
    }),
  });
});

export const layer = Layer.effect(RepoFreshness, make);
