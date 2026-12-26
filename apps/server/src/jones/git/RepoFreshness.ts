import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  LocalDefaultHealth,
  RepoFreshnessProjectHealth,
} from "@t3tools/contracts/jones/repoFreshness";
import type {
  ProjectSettingsOverrides,
  ServerSettings,
  ServerSettingsError,
} from "@t3tools/contracts/settings";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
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
type AutomaticPull = {
  readonly automaticPullRoot: string;
  /** Accept remote evidence this recent, so checkouts of one repository share a pass's check. */
  readonly checkedSinceMs?: number;
};
type BackgroundRefresh = AutomaticPull | { readonly scheduledRoot: string };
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
    /** Marks a viewed project active. One that was idle is pulled now, not at its next pass. */
    readonly activateWorkspace: (cwd: string) => Effect.Effect<void>;
    /**
     * Runs one automatic pull pass. Projects with their own cadence belong to the scheduler, and
     * projects nobody has used for an hour are pulled every five minutes.
     */
    readonly pullDueProjects: Effect.Effect<
      void,
      ProjectStore.ProjectStoreV2Error | ServerSettingsError
    >;
    readonly health: Stream.Stream<ReadonlyArray<RepoFreshnessProjectHealth>>;
    readonly checkHealth: (
      projectId: ProjectId,
      action: "check" | "fast-forward",
    ) => Effect.Effect<RefreshResult>;
    readonly refresh: (projectId: ProjectId, pull?: AutomaticPull) => Effect.Effect<RefreshResult>;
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
const IDLE_PULL_MS = 300_000;
/** An idle project pulled this recently needs no extra pull when someone opens it. */
const OPENED_FRESH_MS = 30_000;
const MAX_EVIDENCE = 2_048;
const hashProject = (projectId: ProjectId) => {
  let hash = 0;
  for (const character of projectId) hash = Math.imul(31, hash) + character.charCodeAt(0);
  return Math.abs(hash);
};
const staggerMs = (projectId: ProjectId) => (hashProject(projectId) % 6) * TICK_MS;
/** Each project's five-minute windows start at its own offset, which spreads the idle pulls. */
const idlePullWindow = (projectId: ProjectId, atMs: number) =>
  Math.floor((atMs + (hashProject(projectId) % IDLE_PULL_MS)) / IDLE_PULL_MS);

const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const scope = yield* Effect.scope;
  const evidence = new Map<string, { observed?: Evidence }>();
  const flights = new Map<string, Fiber.Fiber<Evidence>>();
  const due = new Map<ProjectId, { root: string; cadence: Cadence; at: number }>();
  const scheduledProjects = new Set<ProjectId>();
  const active = new Map<ProjectId, number>();
  const health = yield* SubscriptionRef.make<ReadonlyArray<RepoFreshnessProjectHealth>>([]);
  let healthSubscribers = 0;
  const localBindings = new Map<
    ProjectId,
    {
      identity: string;
      root: string;
      autoPull: boolean;
      attemptedAt: number | null;
    }
  >();
  const projectChecks = yield* KeyedLock.make<ProjectId>();
  const lastPulls = new Map<ProjectId, { readonly root: string; readonly atMs: number }>();

  const publish = (row: RepoFreshnessProjectHealth) =>
    SubscriptionRef.update(health, (rows) => [
      ...rows.filter((item) => item.projectId !== row.projectId),
      row,
    ]);

  const markActive = Effect.fn("RepoFreshness.markActive")(function* (projectId: ProjectId) {
    active.set(projectId, (yield* Clock.currentTimeMillis) + ACTIVE_LIFETIME_MS);
  });

  const resolve = Effect.fn("RepoFreshness.resolve")(
    function* (
      projectId: ProjectId,
      bound?: { readonly workspaceRoot: string; readonly remote: RepoFreshnessRemote },
    ): Effect.fn.Return<ProjectBinding, ProjectStore.ProjectStoreV2Error | ServerSettingsError> {
      const [current, project] = yield* Effect.all([
        settings.getSettings,
        projects.getShell(projectId),
      ]);
      const cadence = cadenceFor(current, projectId);
      if (Option.isNone(project) || project.value.archivedAt != null)
        return { cadence, reason: "project-missing" } as const;
      const remote =
        bound?.workspaceRoot === project.value.workspaceRoot
          ? bound.remote
          : yield* git.resolveRepoFreshnessRemote(project.value.workspaceRoot);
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
    background?: BackgroundRefresh,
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
    const scheduled = background !== undefined && "scheduledRoot" in background;
    const root = scheduled ? background.scheduledRoot : background?.automaticPullRoot;
    const disabled = scheduled
      ? !binding.cadence && !active.has(projectId)
      : background !== undefined && !binding.autoPull;
    if ((root !== undefined && root !== binding.workspaceRoot) || disabled) {
      return {
        status: yield* snapshot(projectId, binding.cadence, target),
        reason:
          root !== binding.workspaceRoot
            ? "target-changed"
            : scheduled
              ? "cadence-disabled"
              : "auto-pull-disabled",
      } as const;
    }
    const identity = binding.remote.identity;
    const prior = evidence.get(identity)?.observed;
    const pending = flights.get(identity);
    const now = yield* Clock.currentTimeMillis;
    const cadence = binding.cadence || ACTIVE_CADENCE_SECONDS;
    const dueAt = prior === undefined ? 0 : attemptTime(prior.latestAttempt) + cadenceMs(cadence);
    const checkedSinceMs =
      background !== undefined && "automaticPullRoot" in background
        ? background.checkedSinceMs
        : undefined;
    const reusable =
      prior !== undefined &&
      (scheduled
        ? dueAt > now
        : checkedSinceMs !== undefined && attemptTime(prior.latestAttempt) >= checkedSinceMs);
    // Only the remote evidence is shared. Each due project evaluates its own checkout and opt-in.
    const checked =
      pending === undefined && reusable
        ? prior
        : yield* Fiber.join(yield* startCheck(binding.remote));
    // Background work keeps its Git binding: the remote check and the checkout update each
    // revalidate it, so binding again here would only repeat those commands.
    const current = yield* resolve(projectId, background === undefined ? undefined : binding);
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
    background?: BackgroundRefresh,
  ): Effect.fn.Return<RefreshResult> {
    const outcome = yield* checkProject(projectId, background);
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
        autoPull: binding.autoPull,
        // A launch or sibling checkout can verify the remote without inspecting this checkout.
        attemptedAt:
          action === "check" && binding.autoPull ? null : attemptTime(checked.latestAttempt),
      });
      if (action === "auto") due.delete(projectId);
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
    // Most background passes have nothing to pull. One commit count settles that without the
    // full checkout scan, and the checkout state does not change the health it reports.
    const counted =
      background !== undefined && permission === null
        ? yield* binding.remote.inspectCheckout(verified, { status: "already-current" })
        : null;
    const settled =
      counted !== null && (counted.behindCount === 0 || (counted.aheadCount ?? 0) > 0)
        ? counted
        : null;
    const checkout: RepoFreshnessCheckout =
      settled !== null
        ? settled.behindCount === 0 && settled.aheadCount === 0
          ? { status: "already-current" }
          : skipRepoFreshnessCheckout("local-commits")
        : permission === null
          ? yield* binding.remote.updateCheckout(verified, authorize)
          : skipRepoFreshnessCheckout(permission);
    const measurement =
      settled ??
      (yield* binding.remote.inspectCheckout(verified, permission === null ? checkout : undefined));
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

  const runProject = Effect.fn("RepoFreshness.runProject")(
    function* (
      projectId: ProjectId,
      action: "auto" | "check" | "fast-forward",
      background?: BackgroundRefresh,
    ) {
      const existing = (yield* SubscriptionRef.get(health)).find(
        (row) => row.projectId === projectId,
      );
      if (existing) yield* publish({ ...existing, checking: true });
      return yield* refreshProject(projectId, action, background);
    },
    (effect, projectId) =>
      Effect.ensuring(
        effect,
        SubscriptionRef.update(health, (rows) =>
          rows.some((row) => row.projectId === projectId && row.checking)
            ? rows.map((row) => (row.projectId === projectId ? { ...row, checking: false } : row))
            : rows,
        ),
      ),
  );

  const pullProject = (projectId: ProjectId, root: string, startedAtMs: number) =>
    // A check that already holds the project does the same work, so this pull yields to it.
    projectChecks
      .tryWithLock(
        projectId,
        Effect.suspend(() => {
          lastPulls.set(projectId, { root, atMs: startedAtMs });
          return runProject(projectId, "auto", {
            automaticPullRoot: root,
            checkedSinceMs: startedAtMs,
          });
        }),
      )
      .pipe(Effect.provideService(GitVcsDriver.BackgroundGitWork, true), Effect.asVoid);

  const pullDueProjects = Effect.gen(function* () {
    const [shells, current] = yield* Effect.all([projects.listShells(), settings.getSettings]);
    const now = yield* Clock.currentTimeMillis;
    const eligible = new Map(
      shells
        .filter(
          (project) =>
            project.archivedAt == null &&
            cadenceFor(current, project.id) === 0 &&
            resolveProjectSettings(current, project.id).settings.defaultAutoPull,
        )
        .map((project) => [project.id, project.workspaceRoot]),
    );
    for (const id of lastPulls.keys()) if (!eligible.has(id)) lastPulls.delete(id);
    const ready = [...eligible].filter(([id, root]) => {
      const last = lastPulls.get(id);
      return (
        last?.root !== root ||
        (active.get(id) ?? 0) > now ||
        idlePullWindow(id, last.atMs) !== idlePullWindow(id, now)
      );
    });
    yield* Effect.forEach(ready, ([id, root]) => pullProject(id, root, now), {
      concurrency: 2,
      discard: true,
    });
  }).pipe(Effect.withSpan("RepoFreshness.pullDueProjects"));

  const activateWorkspace = Effect.fn("RepoFreshness.activateWorkspace")(
    function* (cwd: string) {
      const project = yield* projects.findActiveByWorkspaceRoot(cwd);
      if (Option.isNone(project)) return;
      const { projectId, workspaceRoot } = project.value;
      const now = yield* Clock.currentTimeMillis;
      const opened = (active.get(projectId) ?? 0) <= now;
      yield* markActive(projectId);
      if (!opened) return;
      const attemptedAt = Math.max(
        lastPulls.get(projectId)?.atMs ?? 0,
        localBindings.get(projectId)?.attemptedAt ?? 0,
      );
      const current = yield* settings.getSettings;
      if (
        now - attemptedAt < OPENED_FRESH_MS ||
        !resolveProjectSettings(current, projectId).settings.defaultAutoPull
      )
        return;
      yield* forkParked(pullProject(projectId, workspaceRoot, now)).pipe(
        Effect.provideService(Scope.Scope, scope),
      );
    },
    (effect) => Effect.ignore(effect),
  );

  const registeredProjects = Effect.fn("RepoFreshness.registeredProjects")(function* () {
    const registered = yield* projects.listShells();
    const available = new Map(registered.filter((p) => p.archivedAt == null).map((p) => [p.id, p]));
    for (const [id, binding] of localBindings) {
      if (available.get(id)?.workspaceRoot !== binding.root) localBindings.delete(id);
    }
    yield* SubscriptionRef.update(health, (rows) =>
      rows.some((row) => !localBindings.has(row.projectId))
        ? rows.filter((row) => localBindings.has(row.projectId))
        : rows,
    );
    return available;
  });

  const tick = Effect.fn("RepoFreshness.tick")(function* () {
    const current = yield* settings.getSettings;
    const now = yield* Clock.currentTimeMillis;
    for (const [id, until] of active) if (until <= now) active.delete(id);
    if (
      active.size === 0 &&
      (localBindings.size === 0 || healthSubscribers === 0) &&
      !Object.values(current.projectSettingsOverrides).some(
        (entry) => entry.repoFreshnessCadenceSeconds,
      )
    ) {
      due.clear();
      return;
    }
    const available = yield* registeredProjects();
    const enabled = new Set<ProjectId>();
    const ready: Array<{ id: ProjectId; root: string; cadence: Cadence; at: number }> = [];
    for (const project of available.values()) {
      const cadence =
        cadenceFor(current, project.id) || (active.has(project.id) ? ACTIVE_CADENCE_SECONDS : 0);
      if (cadence === 0) continue;
      enabled.add(project.id);
      const root = project.workspaceRoot;
      const previous = due.get(project.id);
      const local = localBindings.get(project.id);
      let at = now + staggerMs(project.id);
      if (previous?.cadence === cadence && previous.root === root) {
        at = previous.at;
      } else if (
        local &&
        local.attemptedAt !== null &&
        local.autoPull === resolveProjectSettings(current, project.id).settings.defaultAutoPull
      ) {
        at = Math.max(at, local.attemptedAt + cadenceMs(cadence));
      }
      due.set(project.id, { root, cadence, at });
      if (at <= now && !scheduledProjects.has(project.id))
        ready.push({ id: project.id, root, cadence, at });
    }
    for (const id of due.keys()) if (!enabled.has(id)) due.delete(id);
    if (ready.length === 0) return;
    const busy = new Set(yield* projectChecks.activeKeys);
    ready.sort((a, b) => a.at - b.at);
    for (const { id, root, cadence } of ready) {
      if (scheduledProjects.size >= 2) break;
      if (busy.has(id)) continue;
      scheduledProjects.add(id);
      // Reconsider a busy project next tick so a pull in progress can satisfy this deadline.
      yield* Effect.forkIn(
        projectChecks
          .tryWithLock(
            id,
            Effect.suspend(() => {
              if (!due.has(id)) return Effect.void;
              due.set(id, { root, cadence, at: now + cadenceMs(cadence) });
              return runProject(id, "auto", { scheduledRoot: root }).pipe(Effect.asVoid);
            }),
          )
          .pipe(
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
    pullDueProjects,
    health: Stream.unwrap(
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            healthSubscribers++;
          }),
          () =>
            Effect.sync(() => {
              healthSubscribers--;
            }),
        );
        // With no observers we stop polling for archives. Reconcile before replay.
        if (localBindings.size > 0) yield* registeredProjects().pipe(Effect.ignore);
        return SubscriptionRef.changes(health).pipe(Stream.changesWith((a, b) => a === b));
      }),
    ),
    checkHealth: Effect.fn("RepoFreshness.checkHealth")(function* (projectId, action) {
      yield* markActive(projectId);
      return yield* projectChecks.withLock(projectId, runProject(projectId, action));
    }),
    refresh: Effect.fnUntraced(function* (projectId: ProjectId, pull?: AutomaticPull) {
      if (!pull) yield* markActive(projectId);
      return yield* projectChecks.withLock(projectId, runProject(projectId, "auto", pull));
    }),
  });
});

export const layer = Layer.effect(RepoFreshness, make);
