/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ServerConfig from "../../config.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as RepoFreshness from "./RepoFreshness.ts";

const dependencies = ServerConfig.layerTest(process.cwd(), {
  prefix: "repo-freshness-config-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect(
  "checks the remote default, shares live fetches, and fences evidence after failure or retarget",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "repo-freshness-" });
      const repo = path.join(scratch, "repo");
      const linked = path.join(scratch, "linked");
      const remote = path.join(scratch, "remote.git");
      const updater = path.join(scratch, "updater");
      yield* fs.makeDirectory(repo);
      const held = yield* Deferred.make<void>();
      const bothJoined = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      let fetches = 0;
      let advertisements = 0;
      let processes = 0;
      let waits = 0;
      let beforeAdvertise: Effect.Effect<void> | undefined;
      let beforeStatus: Effect.Effect<void> | undefined;
      // Background refreshes are observed through their spans so the test can start and settle them
      // without letting the TestClock jump across Git commands that real processes still own.
      let refreshStarts = 0;
      let refreshesActive = 0;
      let refreshesIdle: Deferred.Deferred<void> | undefined;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (ChildProcess.isStandardCommand(command)) {
            processes++;
            if (command.args[0] === "ls-remote") {
              advertisements++;
              if (beforeAdvertise !== undefined) {
                const change = beforeAdvertise;
                beforeAdvertise = undefined;
                yield* change;
              }
            }
            if (command.args.includes("--porcelain=v2") && beforeStatus !== undefined) {
              const change = beforeStatus;
              beforeStatus = undefined;
              yield* change;
            }
          }
          if (
            ChildProcess.isStandardCommand(command) &&
            command.args[0] === "fetch" &&
            command.args.includes("--refmap=")
          ) {
            fetches++;
            yield* Deferred.succeed(held, undefined);
            yield* Deferred.await(release);
          }
          return yield* delegate.spawn(command);
        }),
      );
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          if (options.name === "RepoFreshness.startCheck") {
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              if (++waits === 2) Deferred.doneUnsafe(bothJoined, Effect.void);
            };
          }
          if (options.name === "RepoFreshness.refreshProject") {
            refreshStarts++;
            refreshesActive++;
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              if (--refreshesActive === 0 && refreshesIdle !== undefined) {
                Deferred.doneUnsafe(refreshesIdle, Effect.void);
                refreshesIdle = undefined;
              }
            };
          }
          return span;
        },
      });

      // Real Git owns these waits, so they use the live clock; the TestClock stays where it is.
      const SIGNAL_TIMEOUT = "30 seconds";
      const MAX_TICK_STEPS = 35;
      const diagnostics = Effect.gen(function* () {
        const testClockMs = yield* Clock.currentTimeMillis;
        return (
          `testClockMs=${testClockMs} processes=${processes} advertisements=${advertisements} ` +
          `fetches=${fetches} joinedChecks=${waits} refreshStarts=${refreshStarts} ` +
          `refreshesActive=${refreshesActive}`
        );
      });
      const awaitSignal = (label: string, signal: Deferred.Deferred<void>) =>
        Effect.gen(function* () {
          const arrived = yield* Deferred.await(signal).pipe(
            Effect.as(true),
            Effect.timeoutOrElse({ duration: SIGNAL_TIMEOUT, orElse: () => Effect.succeed(false) }),
            TestClock.withLive,
          );
          if (!arrived) {
            return yield* Effect.die(
              new Error(
                `Timed out after ${SIGNAL_TIMEOUT} of real time waiting for ${label}. ` +
                  (yield* diagnostics),
              ),
            );
          }
        });
      // Advance one second at a time so the clock stops at the first tick that starts a background
      // refresh, before any real Git command it owns can see a jump across its timeout.
      const advanceToBackgroundRefresh = (label: string) =>
        Effect.gen(function* () {
          const before = refreshStarts;
          for (let steps = 0; steps < MAX_TICK_STEPS; steps++) {
            yield* TestClock.adjust("1 second");
            if (refreshStarts > before) return;
          }
          return yield* Effect.die(
            new Error(
              `No background refresh started after ${MAX_TICK_STEPS} one-second TestClock ` +
                `steps while waiting for ${label}. ${yield* diagnostics}`,
            ),
          );
        });
      const awaitRefreshesIdle = (label: string) =>
        Effect.suspend(() => {
          if (refreshesActive === 0) return Effect.void;
          const idle = refreshesIdle ?? Deferred.makeUnsafe<void>();
          refreshesIdle = idle;
          return awaitSignal(label, idle);
        });

      yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.make;
        const git = (cwd: string, ...args: string[]) =>
          driver.execute({ operation: "RepoFreshness.test.git", cwd, args });
        yield* git(repo, "init", "-b", "trunk");
        yield* fs.writeFileString(path.join(repo, "tracked"), "base\n");
        yield* git(repo, "add", "tracked");
        yield* git(repo, "commit", "-m", "base");
        yield* git(repo, "init", "--bare", "-b", "trunk", remote);
        yield* git(repo, "remote", "add", "mirror", remote);
        yield* git(repo, "push", "-u", "mirror", "trunk");
        yield* git(repo, "worktree", "add", "-b", "linked", linked, "trunk");
        yield* git(repo, "switch", "-c", "feature");
        yield* git(repo, "clone", remote, updater);
        yield* fs.writeFileString(path.join(updater, "tracked"), "remote\n");
        yield* fs.writeFileString(path.join(updater, "incoming"), "from remote\n");
        yield* git(updater, "add", "incoming");
        yield* git(updater, "commit", "-am", "remote advance");
        yield* git(updater, "push", "origin", "trunk");
        const remoteSha = (yield* git(updater, "rev-parse", "HEAD")).stdout.trim();
        const localSha = (yield* git(repo, "rev-parse", "HEAD")).stdout.trim();

        const project = (id: string, workspaceRoot: string): OrchestrationProjectShell => ({
          id: ProjectId.make(id),
          title: id,
          workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        });
        const primary = project("a", repo);
        const alias = project("b", linked);
        const nested = project("nested", path.join(repo, "nested"));
        yield* fs.makeDirectory(nested.workspaceRoot);
        const rows = [primary, alias, nested];

        yield* Effect.gen(function* () {
          const service = yield* RepoFreshness.RepoFreshness;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [primary.id]: { defaultAutoPull: true },
              [nested.id]: { defaultAutoPull: true },
            },
          });
          expect(yield* service.status(primary.id)).toMatchObject({
            cadenceSeconds: 0,
            latestVerified: null,
            freshness: "unknown",
          });
          yield* TestClock.adjust("30 seconds");
          expect(fetches).toBe(0);

          const manual = yield* Effect.all(
            [service.refresh(primary.id), service.refresh(alias.id)],
            { concurrency: 2 },
          ).pipe(Effect.forkScoped);
          yield* awaitSignal("the first manual refresh to start the shared fetch", held);
          yield* awaitSignal("both manual refreshes to join the shared fetch", bothJoined);
          expect(fetches).toBe(1);
          expect((yield* service.status(primary.id)).latestVerified).toBeNull();
          yield* Deferred.succeed(release, undefined);
          const [first, joined] = yield* Fiber.join(manual);
          expect(first.status.latestVerified).toEqual(joined.status.latestVerified);
          expect(first.status.latestVerified).toMatchObject({
            remoteName: "mirror",
            branchName: "trunk",
            commitSha: remoteSha,
          });
          expect(first.checkout).toEqual({ status: "skipped", reason: "wrong-branch" });
          expect(first.status.localDefault).toMatchObject({
            branchName: "trunk",
            aheadCount: 0,
            behindCount: 1,
            autoPull: true,
            blocker: "non_default_branch",
          });
          expect(typeof first.status.localDefault?.behindSinceMs).toBe("number");
          expect(joined.status.localDefault).toBeUndefined();
          expect(joined.checkout).toEqual({ status: "skipped", reason: "linked-worktree" });
          expect(advertisements).toBe(1);
          expect((yield* git(repo, "rev-parse", "HEAD")).stdout.trim()).toBe(localSha);
          expect((yield* git(repo, "rev-parse", "refs/remotes/mirror/trunk")).stdout.trim()).toBe(
            localSha,
          );

          yield* git(repo, "switch", "trunk");
          const baselineProcesses = processes;
          const launch = yield* service.checkForLaunch(primary.id);
          const launchProcesses = processes - baselineProcesses;
          expect(launch.latestAttempt).toMatchObject({
            status: "succeeded",
            verification: { commitSha: remoteSha },
          });
          expect((yield* git(repo, "rev-parse", "HEAD")).stdout.trim()).toBe(localSha);
          expect(advertisements).toBe(2);
          expect(fetches).toBe(1);

          yield* git(repo, "switch", "--detach", localSha);
          expect(
            (yield* service.checkHealth(primary.id, "check")).status.localDefault,
          ).toMatchObject({
            behindCount: 1,
            blocker: "detached_head",
          });
          yield* git(repo, "switch", "trunk");
          const index = path.join(repo, ".git", "index");
          const parkedIndex = path.join(scratch, "saved-index");
          yield* fs.rename(index, parkedIndex);
          expect(yield* service.checkHealth(primary.id, "fast-forward")).toMatchObject({
            checkout: { status: "skipped", reason: "empty-index" },
            status: { localDefault: { behindCount: 1, blocker: "empty_index_or_no_checkout" } },
          });
          expect(yield* fs.exists(index)).toBe(false);
          expect(yield* fs.readFileString(path.join(repo, "tracked"))).toBe("base\n");
          yield* fs.writeFileString(index, "");
          expect(
            (yield* service.checkHealth(primary.id, "check")).status.localDefault,
          ).toMatchObject({
            blocker: "empty_index_or_no_checkout",
          });
          expect(yield* fs.readFileString(index)).toBe("");
          yield* fs.remove(index);
          yield* git(repo, "read-tree", "--empty");
          expect(
            (yield* service.checkHealth(primary.id, "check")).status.localDefault,
          ).toMatchObject({
            behindCount: 1,
            blocker: "empty_index_or_no_checkout",
          });
          expect((yield* git(repo, "ls-files")).stdout).toBe("");
          yield* fs.rename(parkedIndex, index);

          const nestedRefresh = yield* service.refresh(nested.id);
          expect(nestedRefresh.status.latestAttempt?.status).toBe("succeeded");
          expect(nestedRefresh.checkout).toEqual({
            status: "skipped",
            reason: "not-checkout-root",
          });
          beforeAdvertise = Effect.sync(() => {
            rows[0] = { ...primary, workspaceRoot: linked };
          });
          const retargeted = yield* service.refresh(primary.id);
          expect(retargeted.status.latestVerified?.commitSha).toBe(remoteSha);
          expect(retargeted.checkout).toEqual({ status: "skipped", reason: "target-changed" });
          rows[0] = primary;

          beforeStatus = git(repo, "switch", "feature").pipe(Effect.asVoid, Effect.orDie);
          const switched = yield* service.refresh(primary.id);
          expect(switched.checkout).toEqual({ status: "skipped", reason: "checkout-changed" });
          expect((yield* git(repo, "rev-parse", "HEAD")).stdout.trim()).toBe(localSha);
          yield* git(repo, "switch", "trunk");

          beforeStatus = fs
            .writeFileString(path.join(repo, "tracked"), "local edit\n")
            .pipe(Effect.orDie);
          const dirty = yield* service.refresh(primary.id);
          expect(dirty.checkout).toEqual({ status: "skipped", reason: "dirty-checkout" });
          expect(dirty.status.localDefault).toMatchObject({
            behindCount: 1,
            blocker: "dirty_worktree",
          });
          expect(yield* fs.readFileString(path.join(repo, "tracked"))).toBe("local edit\n");
          yield* fs.writeFileString(path.join(repo, "tracked"), "base\n");

          beforeStatus = settings
            .updateSettings({
              projectSettingsOverrides: { [primary.id]: { defaultAutoPull: false } },
            })
            .pipe(Effect.asVoid, Effect.orDie);
          expect((yield* service.refresh(primary.id)).checkout).toEqual({
            status: "skipped",
            reason: "auto-pull-disabled",
          });
          yield* settings.updateSettings({
            projectSettingsOverrides: { [primary.id]: { defaultAutoPull: true } },
          });

          yield* git(repo, "update-index", "--assume-unchanged", "tracked");
          expect((yield* service.refresh(primary.id)).checkout).toEqual({
            status: "skipped",
            reason: "index-unverified",
          });
          yield* git(repo, "update-index", "--no-assume-unchanged", "tracked");
          yield* git(repo, "update-index", "--skip-worktree", "tracked");
          expect((yield* service.refresh(primary.id)).checkout).toEqual({
            status: "skipped",
            reason: "index-unverified",
          });
          yield* git(repo, "update-index", "--no-skip-worktree", "tracked");

          yield* git(repo, "branch", "--set-upstream-to=mirror/trunk", "trunk");
          yield* git(repo, "config", "branch.trunk.merge", "refs/heads/other");
          expect((yield* service.refresh(primary.id)).checkout).toEqual({
            status: "skipped",
            reason: "upstream-mismatch",
          });
          yield* git(repo, "config", "branch.trunk.merge", "refs/heads/trunk");

          yield* git(repo, "config", "branch.trunk.mergeOptions", "--verify-signatures");
          expect((yield* service.refresh(primary.id)).checkout).toEqual({
            status: "skipped",
            reason: "checkout-policy",
          });
          yield* git(repo, "config", "--unset", "branch.trunk.mergeOptions");

          yield* fs.writeFileString(path.join(repo, ".git", "info", "exclude"), "/incoming\n");
          yield* fs.writeFileString(path.join(repo, "incoming"), "ignored local bytes\n");
          expect((yield* service.refresh(primary.id)).checkout).toEqual({
            status: "skipped",
            reason: "update-unverified",
          });
          expect(yield* fs.readFileString(path.join(repo, "incoming"))).toBe(
            "ignored local bytes\n",
          );
          expect((yield* git(repo, "rev-parse", "HEAD")).stdout.trim()).toBe(localSha);
          yield* fs.remove(path.join(repo, "incoming"));

          const beforeSync = { processes, advertisements, fetches };
          const synced = yield* service.refresh(primary.id);
          const syncProcesses = processes - beforeSync.processes;
          expect(synced.checkout).toEqual({ status: "updated" });
          expect(synced.status.localDefault).toMatchObject({
            behindCount: 0,
            behindSinceMs: null,
            blocker: null,
          });
          expect(advertisements - beforeSync.advertisements).toBe(1);
          expect(fetches - beforeSync.fetches).toBe(0);
          expect(yield* fs.readFileString(path.join(repo, "tracked"))).toBe("remote\n");
          expect((yield* git(repo, "rev-parse", "refs/heads/feature")).stdout.trim()).toBe(
            localSha,
          );
          expect((yield* git(linked, "rev-parse", "HEAD")).stdout.trim()).toBe(localSha);
          expect((yield* git(repo, "rev-parse", "refs/remotes/mirror/trunk")).stdout.trim()).toBe(
            localSha,
          );

          yield* TestClock.adjust("1 second");
          const beforeUnchanged = { processes, advertisements, fetches };
          const { status: unchanged, checkout } = yield* service.refresh(primary.id);
          const unchangedProcesses = processes - beforeUnchanged.processes;
          expect(checkout).toEqual({ status: "already-current" });
          expect(advertisements - beforeUnchanged.advertisements).toBe(1);
          expect(fetches - beforeUnchanged.fetches).toBe(0);
          const beforeAutomatic = processes;
          const automatic = yield* service.refresh(primary.id, { automaticPullRoot: repo });
          const automaticUnchangedProcesses = processes - beforeAutomatic;
          expect(automatic).toMatchObject({
            checkout: { status: "already-current" },
            status: { localDefault: unchanged.localDefault },
          });
          expect({
            launchProcesses,
            syncProcesses,
            unchangedProcesses,
            automaticUnchangedProcesses,
          }).toMatchInlineSnapshot(`
            {
              "automaticUnchangedProcesses": 14,
              "launchProcesses": 18,
              "syncProcesses": 35,
              "unchangedProcesses": 31,
            }
          `);
          expect(unchanged.latestVerified).toMatchObject({
            commitSha: remoteSha,
            checkedAtMs: yield* Clock.currentTimeMillis,
          });
          expect(unchanged.latestVerified?.checkedAtMs).toBeGreaterThan(
            first.status.latestVerified!.checkedAtMs,
          );

          yield* git(repo, "commit", "--allow-empty", "-m", "local commit");
          const localCommit = (yield* git(repo, "rev-parse", "HEAD")).stdout.trim();
          expect(yield* service.refresh(primary.id)).toMatchObject({
            checkout: { status: "skipped", reason: "local-commits" },
            status: {
              localDefault: { aheadCount: 1, behindCount: 0, blocker: "diverged_or_ahead" },
            },
          });
          expect((yield* git(repo, "rev-parse", "HEAD")).stdout.trim()).toBe(localCommit);
          // The scheduled case starts from the verified parent, leaving the local commit on a fixture branch.
          yield* git(repo, "branch", "local-commit", localCommit);
          yield* git(repo, "switch", "feature");
          yield* git(repo, "branch", "--force", "trunk", remoteSha);
          yield* git(repo, "switch", "trunk");
          // Age the manual evidence one second at a time. With three active projects and two
          // slots, a single jump can leave a cached refresh due on the first tick after opt-in.
          for (let second = 0; second < 120; second++) {
            yield* TestClock.adjust("1 second");
            yield* awaitRefreshesIdle("active checks to finish before the next tick");
          }
          yield* fs.writeFileString(path.join(updater, "tracked"), "scheduled\n");
          yield* git(updater, "commit", "-am", "scheduled remote advance");
          yield* git(updater, "push", "origin", "trunk");
          const scheduledSha = (yield* git(updater, "rev-parse", "HEAD")).stdout.trim();
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [primary.id]: { defaultAutoPull: true, repoFreshnessCadenceSeconds: 120 },
            },
          });
          const beforeSchedule = { advertisements, fetches };
          yield* advanceToBackgroundRefresh("the scheduled refresh to become due");
          yield* awaitRefreshesIdle("the scheduled refresh to finish");
          expect(advertisements - beforeSchedule.advertisements).toBe(1);
          expect(fetches - beforeSchedule.fetches).toBe(1);
          expect((yield* git(repo, "rev-parse", "HEAD")).stdout.trim()).toBe(scheduledSha);
          expect((yield* git(repo, "rev-parse", "refs/remotes/mirror/trunk")).stdout.trim()).toBe(
            localSha,
          );
          expect(yield* fs.readFileString(path.join(repo, "tracked"))).toBe("scheduled\n");
          const scheduledStatus = yield* service.status(primary.id);

          yield* fs.rename(remote, path.join(scratch, "offline.git"));
          const failed = (yield* service.refresh(primary.id)).status;
          expect(failed.latestAttempt?.status).toBe("failed");
          expect(failed.latestVerified).toEqual(scheduledStatus.latestVerified);
          expect(failed.localDefault).toEqual({
            ...scheduledStatus.localDefault,
            blocker: "fetch_or_auth_failed",
          });

          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [primary.id]: { defaultAutoPull: false, repoFreshnessCadenceSeconds: 120 },
            },
          });
          expect((yield* service.status(primary.id)).freshness).toBe("fresh");
          yield* TestClock.adjust("300 seconds");
          // The jump can start scheduled checks against the offline remote; let them finish before
          // the target changes so no late check records evidence for the replacement remote.
          yield* awaitRefreshesIdle("scheduled checks started by the 300 second jump to finish");
          expect((yield* service.status(primary.id)).freshness).toBe("stale");

          yield* git(repo, "remote", "set-url", "mirror", path.join(scratch, "another.git"));
          expect(yield* service.status(primary.id)).toMatchObject({
            latestVerified: null,
            latestAttempt: null,
            freshness: "unknown",
          });
        }).pipe(
          Effect.provide(
            RepoFreshness.layer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  Layer.succeed(GitVcsDriver.GitVcsDriver, driver),
                  ServerSettings.ServerSettingsService.layerTest(),
                  Layer.mock(ProjectStore.ProjectStoreV2)({
                    getShell: (id) =>
                      Effect.succeed(Option.fromUndefinedOr(rows.find((row) => row.id === id))),
                    listShells: () => Effect.succeed(rows),
                  }),
                ),
              ),
            ),
          ),
          // The tracer must also cover the layer build so scheduled refreshes inherit it.
          Effect.withTracer(tracer),
        );
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(HostProcess.Environment, {
          // oxlint-disable-next-line effecttsgo/process-env-in-effect -- legacy Jones code reads the host environment directly
          PATH: process.env.PATH,
          HOME: scratch,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: path.join(scratch, "empty-global"),
          GIT_ALLOW_PROTOCOL: "file",
          GIT_AUTHOR_NAME: "Fixture",
          GIT_AUTHOR_EMAIL: "fixture@example.invalid",
          GIT_COMMITTER_NAME: "Fixture",
          GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        }),
      );
    }).pipe(Effect.provide(dependencies)),
);

it.effect("starts staggered checks for registered opt-ins without a status or refresh call", () =>
  Effect.gen(function* () {
    const first = ProjectId.make("a");
    const alias = ProjectId.make("b");
    const other = ProjectId.make("c");
    const off = ProjectId.make("d");
    const removed = ProjectId.make("e");
    const rows = [first, alias, other, off].map((id): OrchestrationProjectShell => ({
      id,
      title: id,
      workspaceRoot: id,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    }));
    const checked: Array<{ target: string; time: number }> = [];
    const synced: string[] = [];
    const layers = Layer.mergeAll(
      ServerSettings.ServerSettingsService.layerTest({
        projectSettingsOverrides: {
          [first]: { repoFreshnessCadenceSeconds: 120 },
          [alias]: { repoFreshnessCadenceSeconds: 300, defaultAutoPull: true },
          [other]: { repoFreshnessCadenceSeconds: 300 },
          [removed]: { repoFreshnessCadenceSeconds: 120 },
        },
      }),
      Layer.mock(ProjectStore.ProjectStoreV2)({
        listShells: () => Effect.succeed(rows),
        getShell: (id) => Effect.succeed(Option.fromUndefinedOr(rows.find((row) => row.id === id))),
      }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        resolveRepoFreshnessRemote: (cwd) => {
          const identity = cwd === alias ? first : cwd;
          return Effect.succeed({
            identity,
            checkoutIdentity: cwd,
            isPrimaryCheckout: true,
            remoteName: "origin",
            inspectCheckout: () =>
              Effect.sync(() => ({
                aheadCount: 0,
                behindCount: synced.includes(cwd) ? 0 : 1,
                behindSinceMs: null,
                blocker: null,
              })),
            updateCheckout: (_verified, authorize) =>
              Effect.gen(function* () {
                expect(yield* authorize).toBeNull();
                synced.push(cwd);
                return { status: "updated" } as const;
              }),
            check: Clock.currentTimeMillis.pipe(
              Effect.map((time) => {
                checked.push({ target: identity, time });
                return { remoteName: "origin", branchName: "main", commitSha: "a".repeat(40) };
              }),
            ),
          });
        },
      }),
    );
    yield* Effect.gen(function* () {
      yield* TestClock.adjust("30 seconds");
      expect(checked.map(({ target }) => target)).toEqual([first, other]);
      expect(synced).toEqual([alias]);
      expect(checked[1]!.time - checked[0]!.time).toBeGreaterThanOrEqual(5_000);

      yield* TestClock.adjust("120 seconds");
      expect(checked.map(({ target }) => target)).toEqual([first, other, first]);

      const service = yield* RepoFreshness.RepoFreshness;
      yield* service.checkForLaunch(off);
      yield* TestClock.adjust("330 seconds");
      expect(checked.filter(({ target }) => target === off)).toHaveLength(2);
      expect(synced).not.toContain(off);
    }).pipe(Effect.provide(RepoFreshness.layer.pipe(Layer.provide(layers))));
  }),
);

it.effect("counts interval pulls toward checkout cadence without creating activity", () =>
  Effect.gen(function* () {
    const id = ProjectId.make("a");
    let row: OrchestrationProjectShell = {
      id,
      title: id,
      workspaceRoot: "/first",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    let lists = 0;
    let resolutions = 0;
    let checks = 0;
    const inspected: string[] = [];
    const inspecting = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let holdInspection = false;
    const layers = Layer.mergeAll(
      ServerSettings.ServerSettingsService.layerTest({
        projectSettingsOverrides: {
          [id]: { defaultAutoPull: true, repoFreshnessCadenceSeconds: 120 },
        },
      }),
      Layer.mock(ProjectStore.ProjectStoreV2)({
        listShells: () =>
          Effect.sync(() => {
            lists++;
            return [row];
          }),
        getShell: () => Effect.succeedSome(row),
      }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        resolveRepoFreshnessRemote: (cwd) => {
          resolutions++;
          return Effect.succeed({
            identity: "shared",
            checkoutIdentity: cwd,
            isPrimaryCheckout: true,
            remoteName: "origin",
            check: Effect.sync(() => {
              checks++;
              return { remoteName: "origin", branchName: "main", commitSha: "a".repeat(40) };
            }),
            updateCheckout: (_verified, authorize) =>
              Effect.gen(function* () {
                expect(yield* authorize).toBeNull();
                return { status: "already-current" } as const;
              }),
            inspectCheckout: () =>
              Effect.gen(function* () {
                if (holdInspection) {
                  yield* Deferred.succeed(inspecting, undefined);
                  yield* Deferred.await(release);
                }
                inspected.push(cwd);
                return { aheadCount: 0, behindCount: 0, behindSinceMs: null, blocker: null };
              }),
          });
        },
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* RepoFreshness.RepoFreshness;
      const settings = yield* ServerSettings.ServerSettingsService;
      const pull = () => service.refresh(id, { automaticPullRoot: row.workspaceRoot });
      yield* pull();
      yield* TestClock.adjust("30 seconds");
      expect({ resolutions, checks, inspected }).toEqual({
        resolutions: 1,
        checks: 1,
        inspected: ["/first"],
      });
      yield* pull();
      yield* TestClock.adjust("115 seconds");
      expect({ resolutions, checks, inspected }).toEqual({
        resolutions: 2,
        checks: 2,
        inspected: ["/first", "/first"],
      });
      // Cross the existing deadline while the next interval pull holds the project lock.
      holdInspection = true;
      const pending = yield* pull().pipe(Effect.forkScoped);
      yield* Deferred.await(inspecting);
      yield* TestClock.adjust("5 seconds");
      holdInspection = false;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(pending);
      yield* TestClock.adjust("110 seconds");
      expect(checks).toBe(3);
      expect(inspected).toHaveLength(3);
      yield* TestClock.adjust("5 seconds");
      expect(checks).toBe(4);
      expect(inspected).toHaveLength(4);

      const stale = pull();
      row = { ...row, workspaceRoot: "/second" };
      expect((yield* stale).checkout).toEqual({ status: "skipped", reason: "target-changed" });
      yield* TestClock.adjust("30 seconds");
      expect(inspected).toEqual(["/first", "/first", "/first", "/first", "/second"]);
      expect(checks).toBe(4);

      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [id]: { defaultAutoPull: true, repoFreshnessCadenceSeconds: 0 },
        },
      });
      yield* pull();
      expect(yield* Stream.runHead(service.health)).toMatchObject({
        value: [{ projectId: id, checking: false }],
      });
      const beforeIdle = lists;
      yield* TestClock.adjust("330 seconds");
      expect(lists).toBe(beforeIdle);
      expect(checks).toBe(5);
      expect(inspected).toHaveLength(6);
      yield* settings.updateSettings({
        projectSettingsOverrides: { [id]: { defaultAutoPull: false } },
      });
      expect((yield* pull()).checkout).toEqual({ status: "skipped", reason: "auto-pull-disabled" });
      expect(checks).toBe(5);
      row = { ...row, archivedAt: "2026-01-02T00:00:00Z" };
      expect(yield* Stream.runHead(service.health)).toEqual(Option.some([]));
    }).pipe(Effect.provide(RepoFreshness.layer.pipe(Layer.provideMerge(layers))));
  }),
);

it.effect("paces automatic pulls by project cadence and use, without overlapping a checkout", () =>
  Effect.gen(function* () {
    const project = (id: string): OrchestrationProjectShell => ({
      id: ProjectId.make(id),
      title: id,
      workspaceRoot: `/${id}`,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    });
    const fast = project("fast");
    const slow = project("slow");
    const used = project("used");
    const idle = project("idle");
    const off = project("off");
    const rows = [fast, slow, used, idle, off];
    const checks: string[] = [];
    const inspected: string[] = [];
    let hold: Deferred.Deferred<void> | undefined;
    const holding = yield* Deferred.make<void>();
    const count = (list: ReadonlyArray<string>, row: OrchestrationProjectShell) =>
      list.filter((root) => root === row.workspaceRoot).length;
    const layers = Layer.mergeAll(
      ServerSettings.ServerSettingsService.layerTest({
        defaultAutoPull: true,
        projectSettingsOverrides: {
          [fast.id]: { repoFreshnessCadenceSeconds: 120 },
          [slow.id]: { repoFreshnessCadenceSeconds: 300 },
          [off.id]: { defaultAutoPull: false },
        },
      }),
      Layer.mock(ProjectStore.ProjectStoreV2)({
        listShells: () => Effect.succeed(rows),
        getShell: (id) => Effect.succeed(Option.fromUndefinedOr(rows.find((row) => row.id === id))),
        findActiveByWorkspaceRoot: (root) =>
          Effect.succeed(
            Option.map(
              Option.fromUndefinedOr(rows.find((row) => row.workspaceRoot === root)),
              (row) => ({ projectId: row.id, workspaceRoot: row.workspaceRoot }) as never,
            ),
          ),
      }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        resolveRepoFreshnessRemote: (cwd) =>
          Effect.succeed({
            identity: cwd,
            checkoutIdentity: cwd,
            isPrimaryCheckout: true,
            remoteName: "origin",
            check: Effect.sync(() => {
              checks.push(cwd);
              return { remoteName: "origin", branchName: "main", commitSha: "a".repeat(40) };
            }),
            // Only the held manual refresh scans an unchanged checkout.
            updateCheckout: () => Effect.succeed({ status: "already-current" }),
            inspectCheckout: () =>
              Effect.gen(function* () {
                inspected.push(cwd);
                if (cwd === used.workspaceRoot && hold !== undefined) {
                  yield* Deferred.succeed(holding, undefined);
                  yield* Deferred.await(hold);
                }
                return { aheadCount: 0, behindCount: 0, behindSinceMs: null, blocker: null };
              }),
          }),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* RepoFreshness.RepoFreshness;
      yield* service.activateWorkspace(used.workspaceRoot);
      // The startup loop: one pass, then one more after each global interval.
      yield* service.pullDueProjects.pipe(
        Effect.andThen(Effect.sleep("30 seconds")),
        Effect.forever,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("20 minutes");
      expect(count(inspected, used)).toBeGreaterThanOrEqual(40);
      expect(count(inspected, fast)).toBe(10);
      expect(count(inspected, slow)).toBe(4);
      expect(count(inspected, idle)).toBe(5);
      expect(count(inspected, off)).toBe(0);

      // An idle project is pulled as soon as someone opens it, then at the global interval.
      yield* TestClock.adjust("35 seconds");
      const beforeOpen = count(inspected, idle);
      yield* service.activateWorkspace(idle.workspaceRoot);
      yield* TestClock.adjust(0);
      expect(count(inspected, idle)).toBe(beforeOpen + 1);
      yield* service.activateWorkspace(idle.workspaceRoot);
      yield* TestClock.adjust(0);
      expect(count(inspected, idle)).toBe(beforeOpen + 1);
      yield* TestClock.adjust("2 minutes");
      expect(count(inspected, idle)).toBeGreaterThanOrEqual(beforeOpen + 5);

      // A manual refresh always asks the remote, however recent the last check is.
      const beforeManual = count(checks, slow);
      yield* service.refresh(slow.id);
      yield* service.refresh(slow.id);
      expect(count(checks, slow)).toBe(beforeManual + 2);

      // Passes that find a refresh still running leave that checkout alone.
      const release = yield* Deferred.make<void>();
      hold = release;
      const manual = yield* service.refresh(used.id).pipe(Effect.forkScoped);
      yield* Deferred.await(holding);
      const whileHeld = count(inspected, used);
      const otherPulls = count(inspected, idle);
      yield* TestClock.adjust("90 seconds");
      expect(count(inspected, used)).toBe(whileHeld);
      expect(count(inspected, idle)).toBeGreaterThan(otherPulls);
      hold = undefined;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(manual);
      yield* TestClock.adjust("30 seconds");
      expect(count(inspected, used)).toBeGreaterThan(whileHeld);
    }).pipe(Effect.provide(RepoFreshness.layer.pipe(Layer.provide(layers))));
  }),
);

it.effect("checks the remote once per pass for several checkouts of one repository", () =>
  Effect.gen(function* () {
    const rows = ["a", "b", "c"].map((id): OrchestrationProjectShell => ({
      id: ProjectId.make(id),
      title: id,
      workspaceRoot: `/${id}`,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    }));
    let checks = 0;
    const inspected: string[] = [];
    const layers = Layer.mergeAll(
      ServerSettings.ServerSettingsService.layerTest({ defaultAutoPull: true }),
      Layer.mock(ProjectStore.ProjectStoreV2)({
        listShells: () => Effect.succeed(rows),
        getShell: (id) => Effect.succeed(Option.fromUndefinedOr(rows.find((row) => row.id === id))),
      }),
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        resolveRepoFreshnessRemote: (cwd) =>
          Effect.succeed({
            identity: "shared",
            checkoutIdentity: cwd,
            isPrimaryCheckout: true,
            remoteName: "origin",
            check: Effect.sync(() => {
              checks++;
              return { remoteName: "origin", branchName: "main", commitSha: "a".repeat(40) };
            }),
            updateCheckout: () => Effect.die("an unchanged checkout must not be scanned"),
            inspectCheckout: () =>
              Effect.sync(() => {
                inspected.push(cwd);
                return { aheadCount: 0, behindCount: 0, behindSinceMs: null, blocker: null };
              }),
          }),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* RepoFreshness.RepoFreshness;
      yield* service.pullDueProjects;
      expect(checks).toBe(1);
      expect(inspected.toSorted()).toEqual(["/a", "/b", "/c"]);
      yield* TestClock.adjust("10 minutes");
      yield* service.pullDueProjects;
      expect(checks).toBe(2);
      expect(inspected).toHaveLength(6);
    }).pipe(Effect.provide(RepoFreshness.layer.pipe(Layer.provide(layers))));
  }),
);

it.effect(
  "computes behindSinceMs from the oldest first-parent committer timestamp and excludes linked worktrees",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "repo-freshness-age-" });
      const repo = path.join(scratch, "repo");
      const linked = path.join(scratch, "linked");
      const remote = path.join(scratch, "remote.git");
      const updater = path.join(scratch, "updater");
      yield* fs.makeDirectory(repo);

      yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.make;
        const git = (cwd: string, args: readonly string[], env?: Record<string, string>) =>
          driver.execute({
            operation: "RepoFreshness.test.git",
            cwd,
            args,
            ...(env ? { env } : {}),
          });

        const oldFeatureSec = 1_700_000_000;
        const firstMergeSec = 1_700_400_000;
        const secondCommitSec = 1_700_410_000;

        yield* git(repo, ["init", "-b", "main"]);
        yield* fs.writeFileString(path.join(repo, "file.txt"), "base\n");
        yield* git(repo, ["add", "file.txt"]);
        yield* git(repo, ["commit", "-m", "base"], {
          GIT_AUTHOR_DATE: `${oldFeatureSec - 10_000} +0000`,
          GIT_COMMITTER_DATE: `${oldFeatureSec - 10_000} +0000`,
        });
        yield* git(repo, ["init", "--bare", "-b", "main", remote]);
        yield* git(repo, ["remote", "add", "origin", remote]);
        yield* git(repo, ["push", "-u", "origin", "main"]);
        yield* git(repo, ["worktree", "add", "-b", "wt-branch", linked, "main"]);

        yield* git(scratch, ["clone", remote, updater]);
        yield* git(updater, ["switch", "-c", "old-feature"]);
        yield* fs.writeFileString(path.join(updater, "feature.txt"), "feature\n");
        yield* git(updater, ["add", "feature.txt"]);
        yield* git(updater, ["commit", "-m", "old feature commit"], {
          GIT_AUTHOR_DATE: `${oldFeatureSec} +0000`,
          GIT_COMMITTER_DATE: `${oldFeatureSec} +0000`,
        });
        yield* git(updater, ["switch", "main"]);
        yield* git(updater, ["merge", "--no-ff", "old-feature", "-m", "merge old feature"], {
          GIT_AUTHOR_DATE: `${firstMergeSec} +0000`,
          GIT_COMMITTER_DATE: `${firstMergeSec} +0000`,
        });
        yield* fs.writeFileString(path.join(updater, "file.txt"), "newer\n");
        yield* git(updater, ["commit", "-am", "second main commit"], {
          GIT_AUTHOR_DATE: `${secondCommitSec} +0000`,
          GIT_COMMITTER_DATE: `${secondCommitSec} +0000`,
        });
        yield* git(updater, ["push", "origin", "main"]);
        const remoteSha = (yield* git(updater, ["rev-parse", "HEAD"])).stdout.trim();
        const linkedSha = (yield* git(linked, ["rev-parse", "HEAD"])).stdout.trim();

        const primary: OrchestrationProjectShell = {
          id: ProjectId.make("primary"),
          title: "Primary",
          workspaceRoot: repo,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        };
        const linkedProject: OrchestrationProjectShell = {
          id: ProjectId.make("linked"),
          title: "Linked",
          workspaceRoot: linked,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        };
        const rows = [primary, linkedProject];

        yield* Effect.gen(function* () {
          const service = yield* RepoFreshness.RepoFreshness;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [primary.id]: { defaultAutoPull: false },
              [linkedProject.id]: { defaultAutoPull: true },
            },
          });

          const primaryCheck = yield* service.checkHealth(primary.id, "check");
          expect(primaryCheck.status.localDefault).toMatchObject({
            branchName: "main",
            aheadCount: 0,
            behindCount: 3,
            behindSinceMs: firstMergeSec * 1_000,
            blocker: null,
          });

          const linkedRefresh = yield* service.refresh(linkedProject.id);
          expect(linkedRefresh.checkout).toEqual({ status: "skipped", reason: "linked-worktree" });
          expect(linkedRefresh.status.localDefault).toBeUndefined();
          expect(linkedRefresh.status.latestVerified?.commitSha).toBe(remoteSha);
          expect((yield* git(linked, ["rev-parse", "HEAD"])).stdout.trim()).toBe(linkedSha);

          const linkedLaunch = yield* service.checkForLaunch(linkedProject.id);
          expect(linkedLaunch.latestVerified?.commitSha).toBe(remoteSha);

          const ff = yield* service.checkHealth(primary.id, "fast-forward");
          expect(ff.checkout).toEqual({ status: "updated" });
          expect(ff.status.localDefault).toMatchObject({
            behindCount: 0,
            behindSinceMs: null,
            blocker: null,
          });
        }).pipe(
          Effect.provide(
            RepoFreshness.layer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  Layer.succeed(GitVcsDriver.GitVcsDriver, driver),
                  ServerSettings.ServerSettingsService.layerTest(),
                  Layer.mock(ProjectStore.ProjectStoreV2)({
                    getShell: (id) =>
                      Effect.succeed(Option.fromUndefinedOr(rows.find((row) => row.id === id))),
                    listShells: () => Effect.succeed(rows),
                  }),
                ),
              ),
            ),
          ),
        );
      }).pipe(
        Effect.provideService(HostProcess.Environment, {
          // oxlint-disable-next-line effecttsgo/process-env-in-effect -- legacy Jones code reads the host environment directly
          PATH: process.env.PATH,
          HOME: scratch,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: path.join(scratch, "empty-global"),
          GIT_ALLOW_PROTOCOL: "file",
          GIT_AUTHOR_NAME: "Fixture",
          GIT_AUTHOR_EMAIL: "fixture@example.invalid",
          GIT_COMMITTER_NAME: "Fixture",
          GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        }),
      );
    }).pipe(Effect.provide(dependencies)),
);
