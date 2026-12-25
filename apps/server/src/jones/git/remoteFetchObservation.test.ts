import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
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
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { makeRemoteFetchObservation, type RemoteFetchTarget } from "./remoteFetchObservation.ts";

const configured = { remoteName: "origin", coverage: { kind: "configured-refspecs" } } as const;
const branch = (branchName: string): RemoteFetchTarget => ({
  remoteName: "origin",
  coverage: { kind: "branch", branchName },
});
const unknown = { latestVerifiedAtMs: null, latestOutcome: null };

it.effect("does not restore an evicted observation when its fetch finishes", () =>
  Effect.gen(function* () {
    const model = makeRemoteFetchObservation(1);
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const pending = yield* model
      .observe(
        "old",
        configured,
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
        () => ({ status: "succeeded" }),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(started);
    yield* model.observe("new", configured, Effect.void, () => ({ status: "succeeded" }));
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(pending);
    expect(model.read("old", configured)).toEqual(unknown);
    expect(model.read("new", configured).latestOutcome?.status).toBe("succeeded");
  }),
);

it.effect.each(["succeeded", "failed"] as const)(
  "orders late completion behind a newer %s outcome",
  (status) =>
    Effect.gen(function* () {
      const model = makeRemoteFetchObservation();
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const old = yield* model
        .observe(
          "/fixture/.git",
          configured,
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
          () => ({ status: "succeeded" }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* TestClock.adjust(1);
      yield* model.observe("/fixture/.git", configured, Effect.void, () => ({ status }));
      const newerTime = yield* Clock.currentTimeMillis;
      yield* TestClock.adjust(1);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(old);
      expect(model.read("/fixture/.git", configured)).toEqual({
        latestOutcome: { status, completedAtMs: newerTime },
        latestVerifiedAtMs: status === "succeeded" ? newerTime : newerTime + 1,
      });
    }),
);

const dependencies = ServerConfig.layerTest(process.cwd(), {
  prefix: "remote-fetch-observation-config-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const hostEnvironment = (home: string, globalConfig: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: globalConfig,
  GIT_ALLOW_PROTOCOL: "file",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
});

it.effect("fetches the configured remote with a Git that cannot clear a URL list", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "remote-fetch-older-git-" });
    const at = (name: string) => path.join(scratch, name);
    const [cwd, publisher, remote, other] = [at("repo"), at("publisher"), at("a.git"), at("b.git")];
    yield* fs.writeFileString(at("gitconfig"), "");
    yield* fs.makeDirectory(publisher);
    const fetching = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let holdFetch = false;
    let configuredUrl = remote;
    const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawner = ChildProcessSpawner.make(
      Effect.fnUntraced(function* (command) {
        if (!ChildProcess.isStandardCommand(command)) return yield* delegate.spawn(command);
        const pinned = Object.values(command.options.env ?? {}).some(
          (value) => typeof value === "string" && value.startsWith("jones-fetch-"),
        );
        // Git before 2.46 lists an empty URL as one more entry, after the configured one.
        if (pinned && command.args.includes("get-url"))
          return yield* delegate.spawn(
            ChildProcess.make(process.execPath, [
              "-e",
              "process.stdout.write(process.argv[1])",
              `${configuredUrl}\n\n${configuredUrl}\n`,
            ]),
          );
        if (holdFetch && command.args[0] === "fetch") {
          yield* Deferred.succeed(fetching, undefined);
          yield* Deferred.await(release);
        }
        return yield* delegate.spawn(command);
      }),
    );

    yield* Effect.gen(function* () {
      const driver = yield* GitVcsDriver.make;
      const git = (workingDir: string, ...args: string[]) =>
        driver.execute({ operation: "RemoteFetchObservation.test.git", cwd: workingDir, args });
      const commit = Effect.fnUntraced(function* (message: string) {
        yield* git(publisher, "commit", "--allow-empty", "-m", message);
        return (yield* git(publisher, "rev-parse", "HEAD")).stdout.trim();
      });
      yield* git(publisher, "init", "-b", "main");
      yield* commit("first");
      yield* git(publisher, "clone", "--bare", ".", remote);
      yield* git(publisher, "clone", remote, cwd);
      const published = yield* commit("second");
      yield* git(publisher, "push", remote, "main");
      const fetchBase = driver.fetchWorktreeBaseCommit({
        cwd,
        refName: "origin/main",
        remote: { remoteName: "origin", branchName: "main" },
      });
      expect(yield* fetchBase).toEqual({ remoteRefName: "origin/main", commitSha: published });
      expect(
        (yield* driver.readRemoteFetchObservation({ cwd, ...branch("main") })).latestOutcome,
      ).toMatchObject({ status: "succeeded" });

      // Nothing pins the URL for this fetch, so a change while it runs has to be noticed.
      yield* git(publisher, "clone", "--bare", ".", other);
      holdFetch = true;
      const raced = yield* fetchBase.pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(fetching);
      yield* git(cwd, "remote", "set-url", "origin", other);
      configuredUrl = other;
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(raced)).message).toContain("changed during the check");
      expect(yield* driver.readRemoteFetchObservation({ cwd, ...branch("main") })).toEqual(unknown);
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Environment, hostEnvironment(scratch, at("gitconfig"))),
    );
  }).pipe(Effect.provide(dependencies)),
);

it.effect("observes only completed Git fetches for the requested remote and coverage", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "remote-fetch-observation-" });
    const cwd = path.join(scratch, "repo");
    const remote = path.join(scratch, "remote.git");
    const linked = path.join(scratch, "linked");
    const globalConfig = path.join(scratch, "gitconfig");
    yield* fs.writeFileString(globalConfig, "");
    yield* fs.makeDirectory(cwd);
    yield* fs.makeDirectory(remote);
    const crossedLaunchGate = yield* Deferred.make<void>();
    const aliasGate = yield* Deferred.make<void>();
    const releaseAlias = yield* Deferred.make<void>();
    let holdBranchFetch = false;
    let gateAliasFetch = false;
    let simulateLegacyGit = false;
    const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawner = ChildProcessSpawner.make(
      Effect.fnUntraced(function* (command) {
        if (
          simulateLegacyGit &&
          ChildProcess.isStandardCommand(command) &&
          command.args.includes("--porcelain")
        ) {
          return yield* delegate.spawn(
            ChildProcess.make(process.execPath, [
              "-e",
              'process.stderr.write("error: unknown option `porcelain\'\\n"); process.exitCode = 129',
            ]),
          );
        }
        if (
          gateAliasFetch &&
          ChildProcess.isStandardCommand(command) &&
          command.args[0] === "fetch"
        ) {
          yield* Deferred.succeed(aliasGate, undefined);
          yield* Deferred.await(releaseAlias);
        }
        if (
          holdBranchFetch &&
          ChildProcess.isStandardCommand(command) &&
          command.args[0] === "fetch"
        ) {
          yield* Deferred.succeed(crossedLaunchGate, undefined);
          return yield* Effect.never;
        }
        return yield* delegate.spawn(command);
      }),
    );

    yield* Effect.gen(function* () {
      const driver = yield* GitVcsDriver.make;
      const git = (workingDir: string, ...args: string[]) =>
        driver.execute({ operation: "RemoteFetchObservation.test.git", cwd: workingDir, args });
      yield* git(cwd, "init", "-b", "main");
      yield* git(cwd, "commit", "--allow-empty", "-m", "fixture");
      yield* git(remote, "init", "--bare", "-b", "main");
      yield* git(cwd, "remote", "add", "origin", remote);
      yield* git(cwd, "push", "-u", "origin", "main");
      yield* git(cwd, "worktree", "add", "-b", "linked", linked, "main");

      const read = (target: RemoteFetchTarget, workingDir = cwd) =>
        driver.readRemoteFetchObservation({ cwd: workingDir, ...target });
      yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });
      expect(yield* read(configured)).toEqual(unknown);
      expect(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: "HEAD" })).toBeNull();
      expect(yield* read(branch("HEAD"))).toEqual(unknown);

      // The fixture already has the tracking ref. An unchanged successful fetch still verifies it.
      yield* TestClock.adjust(1);
      const statusAt = yield* Clock.currentTimeMillis;
      yield* driver.statusDetailsRemote(cwd);
      const configuredSuccess = {
        latestVerifiedAtMs: statusAt,
        latestOutcome: { status: "succeeded", completedAtMs: statusAt },
      };
      expect(yield* read(configured, linked)).toEqual(configuredSuccess);
      expect(yield* read({ ...configured, remoteName: "mirror" })).toEqual(unknown);
      expect(yield* read(branch("main"))).toEqual(unknown);
      yield* TestClock.adjust(1);
      yield* driver.statusDetailsRemote(cwd);
      expect(yield* read(configured)).toEqual(configuredSuccess);

      const branchAt = yield* Clock.currentTimeMillis;
      const launchFetch = driver.fetchWorktreeBaseCommit({
        cwd: linked,
        refName: "origin/main",
        remote: { remoteName: "origin", branchName: "main" },
      });
      expect(yield* launchFetch).toMatchObject({ remoteRefName: "origin/main" });
      const branchSuccess = {
        latestVerifiedAtMs: branchAt,
        latestOutcome: { status: "succeeded", completedAtMs: branchAt },
      };
      expect(yield* read(branch("main"))).toEqual(branchSuccess);
      expect(yield* read(configured)).toEqual(configuredSuccess);

      simulateLegacyGit = true;
      expect(yield* launchFetch).toEqual({
        remoteRefName: "origin/main",
        commitSha: (yield* git(cwd, "rev-parse", "HEAD")).stdout.trim(),
      });
      expect((yield* git(cwd, "for-each-ref", "refs/jones/fetch-witness/")).stdout).toBe("");
      simulateLegacyGit = false;

      const readBatch = yield* driver.bindRemoteFetchObservations(linked, "origin");
      expect(readBatch(configured.coverage)).toEqual(configuredSuccess);
      expect(readBatch(branch("main").coverage)).toEqual(branchSuccess);

      yield* git(cwd, "config", "extensions.worktreeConfig", "true");
      yield* git(
        linked,
        "config",
        "--worktree",
        "--add",
        "remote.origin.fetch",
        "^refs/heads/hidden",
      );
      expect(yield* read(configured, linked)).toEqual(unknown);
      expect(yield* read(branch("main"), linked)).toEqual(branchSuccess);
      yield* git(linked, "config", "--worktree", "--unset-all", "remote.origin.fetch");
      yield* git(cwd, "config", `url.${remote}-different.insteadOf`, remote);
      expect(yield* read(configured)).toEqual(unknown);
      expect(yield* read(branch("main"))).toEqual(unknown);
      yield* git(cwd, "config", "--unset-all", `url.${remote}-different.insteadOf`);

      holdBranchFetch = true;
      const launchGate = yield* launchFetch.pipe(
        Effect.timeoutOption("1 second"),
        Effect.forkScoped,
      );
      yield* Deferred.await(crossedLaunchGate);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(launchGate)).toEqual(Option.none());
      expect(yield* read(branch("main"))).toEqual(branchSuccess);
      holdBranchFetch = false;

      const alias = path.join(scratch, "alias");
      const replacement = path.join(scratch, "replacement");
      const replacementRemote = path.join(scratch, "replacement.git");
      yield* fs.makeDirectory(replacement);
      yield* git(replacement, "init", "-b", "main");
      yield* git(replacement, "commit", "--allow-empty", "-m", "replacement");
      yield* git(replacement, "clone", "--bare", ".", replacementRemote);
      yield* git(replacement, "remote", "add", "origin", replacementRemote);
      const originalTracking = (yield* git(cwd, "rev-parse", "refs/remotes/origin/main")).stdout;
      yield* fs.symlink(linked, alias);
      gateAliasFetch = true;
      const raced = yield* driver
        .fetchWorktreeBaseCommit({
          cwd: alias,
          refName: "main",
          remote: { remoteName: "origin", branchName: "main" },
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(aliasGate);
      yield* fs.remove(alias);
      yield* fs.symlink(replacement, alias);
      yield* git(cwd, "remote", "set-url", "origin", replacementRemote);
      yield* Deferred.succeed(releaseAlias, undefined);
      expect((yield* Fiber.join(raced)).message).toContain("changed during the check");
      gateAliasFetch = false;
      expect((yield* git(cwd, "rev-parse", "refs/remotes/origin/main")).stdout).toBe(
        originalTracking,
      );
      expect(
        (yield* git(
          replacement,
          "show-ref",
          "--verify",
          "--quiet",
          "refs/remotes/origin/main",
        ).pipe(Effect.flip))._tag,
      ).toBe("GitCommandError");
      expect(yield* read(branch("main"))).toEqual(unknown);
      yield* git(cwd, "remote", "set-url", "origin", remote);

      yield* git(remote, "--git-dir=.", "update-ref", "-d", "refs/heads/main");
      const failureAt = yield* Clock.currentTimeMillis;
      expect(yield* launchFetch).toBeNull();
      expect(yield* read(branch("main"))).toEqual({
        latestVerifiedAtMs: branchAt,
        latestOutcome: {
          status: "failed",
          reason: "ref_not_found",
          completedAtMs: failureAt,
        },
      });
      expect(yield* read(configured)).toEqual(configuredSuccess);

      // The generic fetch falls back to a configured-refspec fetch after a missing branch.
      yield* driver.fetchRemote({ cwd, remoteName: "origin", refName: "unpublished" });
      expect(yield* read(branch("unpublished"))).toEqual(unknown);
      expect(yield* read(configured)).toEqual(configuredSuccess);

      yield* fs.rename(remote, path.join(scratch, "offline.git"));
      yield* TestClock.adjust("15 seconds");
      const statusFailureAt = yield* Clock.currentTimeMillis;
      yield* driver.statusDetailsRemote(cwd);
      expect(yield* read(configured)).toMatchObject({
        latestVerifiedAtMs: statusAt,
        latestOutcome: { status: "failed", completedAtMs: statusFailureAt },
      });

      const restarted = yield* GitVcsDriver.make;
      expect(yield* restarted.readRemoteFetchObservation({ cwd, ...configured })).toEqual(unknown);
      expect(yield* restarted.readRemoteFetchObservation({ cwd, ...branch("main") })).toEqual(
        unknown,
      );
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Environment, hostEnvironment(scratch, globalConfig)),
    );
  }).pipe(Effect.provide(dependencies)),
);
