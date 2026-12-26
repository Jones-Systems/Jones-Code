// oxlint-disable effecttsgo/node-builtin-import -- The fixture runs plain Git, without the server's Git environment.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../../config.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { recreateRoot } from "../projectRootRecovery/Checkout.ts";
import {
  CloneCompletenessUnavailable,
  inspectCloneCompleteness,
  partialCloneRefusal,
} from "./fullClone.ts";

const url = "https://example.invalid/acme/app.git";
// The argument vectors the guarded clone paths run today.
const fullCloneVectors: ReadonlyArray<ReadonlyArray<string>> = [
  ["clone", "--progress", "--", url, "app"],
  ["clone", "--quiet", "--", url, "/synthetic/app"],
  [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "init.defaultBranch=probe",
    "clone",
    "--quiet",
    "--no-checkout",
    "--template=",
    "--separate-git-dir",
    "/synthetic/modules/sub",
    "--",
    url,
    "sub",
  ],
];

const refusedVectors: ReadonlyArray<
  readonly [string, "partial" | "shallow", ReadonlyArray<string>]
> = [
  ["--filter=blob:none", "partial", ["clone", "--filter=blob:none", "--", url, "app"]],
  ["--filter tree:0", "partial", ["clone", "--filter", "tree:0", "--", url, "app"]],
  ["an abbreviated --filter", "partial", ["clone", "--filt=blob:none", "--", url, "app"]],
  [
    "--also-filter-submodules",
    "partial",
    ["clone", "--recurse-submodules", "--also-filter-submodules", "--", url, "app"],
  ],
  [
    "-c remote.<name>.partialclonefilter",
    "partial",
    ["clone", "-c", "remote.origin.partialclonefilter=blob:none", "--", url, "app"],
  ],
  [
    "a stuck, mixed-case -c partialCloneFilter",
    "partial",
    ["clone", "-cremote.origin.partialCloneFilter=blob:none", "--", url, "app"],
  ],
  [
    "-c inside a short-option cluster",
    "partial",
    ["clone", "-qc", "remote.origin.partialclonefilter=tree:0", "--", url, "app"],
  ],
  [
    "--config remote.<name>.promisor",
    "partial",
    ["clone", "--config=remote.upstream.promisor=true", "--", url, "app"],
  ],
  [
    "--config extensions.partialClone",
    "partial",
    ["clone", "--config", "extensions.partialClone=origin", "--", url, "app"],
  ],
  [
    "a global -c before clone",
    "partial",
    ["-c", "remote.origin.partialclonefilter=blob:none", "clone", "--", url, "app"],
  ],
  [
    "--config-env",
    "partial",
    ["--config-env=remote.origin.partialclonefilter=FILTER", "clone", "--", url, "app"],
  ],
  ["--depth=1", "shallow", ["clone", "--depth=1", "--", url, "app"]],
  ["--depth 1 after the operands", "shallow", ["clone", url, "app", "--depth", "1"]],
  ["--shallow-since", "shallow", ["clone", "--shallow-since=2026-01-01", "--", url, "app"]],
  ["--shallow-exclude", "shallow", ["clone", "--shallow-exclude", "main", "--", url, "app"]],
  ["--shallow-submodules", "shallow", ["clone", "--shallow-submodules", "--", url, "app"]],
];

describe("partialCloneRefusal", () => {
  it("accepts the full-clone arguments the guarded clone paths run", () => {
    for (const args of fullCloneVectors) assert.isNull(partialCloneRefusal(args), args.join(" "));
  });

  it.each(refusedVectors)("refuses %s", (_name, kind, args) => {
    assert.include(partialCloneRefusal(args) ?? "", `would make a ${kind} clone`);
  });

  it("reads everything after -- as operands and allows look-alike options", () => {
    assert.isNull(partialCloneRefusal(["clone", "--", "--filter=blob:none", "--depth=1"]));
    for (const option of ["--shared", "--dissociate", "--no-filter", "--sparse"]) {
      assert.isNull(partialCloneRefusal(["clone", option, "--", url, "app"]), option);
    }
    assert.isNull(partialCloneRefusal(["clone", "-c", "core.hooksPath=/dev/null", url, "app"]));
    // A short option's own value is not read as -c.
    assert.isNull(
      partialCloneRefusal(["clone", "-bcremote.origin.partialclonefilter=x", "--", url, "app"]),
    );
  });
});

const run = (cwd: string, args: ReadonlyArray<string>) => {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return {
    exitCode: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
};
const git = (cwd: string, args: ReadonlyArray<string>) => {
  const result = run(cwd, args);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
};
const completeness = (cwd: string) =>
  inspectCloneCompleteness((args) => Effect.sync(() => run(cwd, args)));

const withOrigin = <A, E>(use: (base: string, origin: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-full-clone-"))),
    (base) =>
      Effect.suspend(() => {
        const seed = NodePath.join(base, "seed");
        NodeFS.mkdirSync(seed);
        git(seed, ["init", "-q", "-b", "main"]);
        for (const version of ["one", "two"]) {
          NodeFS.writeFileSync(NodePath.join(seed, "README.md"), `${version}\n`);
          git(seed, ["add", "."]);
          git(seed, [
            "-c",
            "user.name=Synthetic Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            version,
          ]);
        }
        const origin = NodePath.join(base, "origin.git");
        git(base, ["clone", "-q", "--bare", seed, origin]);
        git(origin, ["config", "uploadpack.allowFilter", "true"]);
        return use(base, `file://${origin}`);
      }),
    (base) => Effect.sync(() => NodeFS.rmSync(base, { recursive: true, force: true })),
  );

describe("full clones on disk", () => {
  it.effect(
    "each refused option really leaves an incomplete clone; the guarded form does not",
    () =>
      withOrigin((base, origin) =>
        Effect.gen(function* () {
          const cases = [
            { name: "full", args: ["clone", "-q", "--", origin, "full"] },
            { name: "filter", args: ["clone", "-q", "--filter=blob:none", "--", origin, "filter"] },
            { name: "abbreviated", args: ["clone", "-q", "--filt=tree:0", "--", origin, "abbrev"] },
            {
              name: "config",
              args: [
                "clone",
                "-q",
                "-c",
                "remote.origin.partialclonefilter=blob:none",
                "--",
                origin,
                "config",
              ],
            },
            { name: "depth", args: ["clone", "-q", "--depth=1", "--", origin, "depth"] },
          ];
          for (const { name, args } of cases) {
            const destination = NodePath.join(base, args.at(-1)!);
            const refused = partialCloneRefusal(args);
            assert.strictEqual(refused === null, name === "full", name);
            // Run Git directly, past the guard, to show what each refused form would have made.
            git(base, args);
            const found = yield* completeness(destination);
            if (name === "full") {
              assert.deepStrictEqual(found, { shallow: false, partialCloneSettings: [] });
            } else if (name === "depth") {
              assert.isTrue(found.shallow, name);
            } else {
              assert.isNotEmpty(found.partialCloneSettings, name);
              assert.isFalse(found.shallow, name);
            }
          }
          // An explicitly disabled promisor flag is not a partial clone.
          git(NodePath.join(base, "full"), ["config", "remote.origin.promisor", "false"]);
          assert.deepStrictEqual(yield* completeness(NodePath.join(base, "full")), {
            shallow: false,
            partialCloneSettings: [],
          });
        }),
      ),
  );

  it.effect("the guarded project-root recovery clone makes a full clone", () =>
    withOrigin((base, origin) =>
      Effect.gen(function* () {
        const root = NodePath.join(base, "restored", "app");
        const result = yield* Effect.promise(() =>
          recreateRoot(root, [
            { type: "clone", url: origin, branch: "main", source: "recorded_origin" },
          ]),
        );
        assert.deepStrictEqual(result.failures, []);
        assert.strictEqual(result.recreated?.type, "clone");
        assert.deepStrictEqual(yield* completeness(root), {
          shallow: false,
          partialCloneSettings: [],
        });

        // The URL is the only value a caller supplies, and it stays an operand.
        const optionShaped = NodePath.join(base, "restored", "option-shaped");
        const refused = yield* Effect.promise(() =>
          recreateRoot(optionShaped, [
            { type: "clone", url: "--filter=blob:none", branch: null, source: "recorded_origin" },
          ]),
        );
        assert.isNull(refused.recreated);
        assert.isFalse(NodeFS.existsSync(optionShaped));
      }),
    ),
  );

  it.effect("reports an unreadable answer instead of a full clone", () =>
    Effect.gen(function* () {
      const error = yield* inspectCloneCompleteness(() =>
        Effect.succeed({ exitCode: 128, stdout: "" }),
      ).pipe(Effect.flip);
      assert.instanceOf(error, CloneCompletenessUnavailable);
    }),
  );
});

const testServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const cloneProjectId = ProjectId.make("project-clone");

/**
 * The clone tracker over the real clone code. Only git is replaced: it writes half a repository
 * where it was told to clone, and then does `next`.
 */
const trackedClones = (
  fs: FileSystem.FileSystem,
  next: (
    input: GitVcsDriver.ExecuteGitInput,
  ) => Effect.Effect<unknown, GitCommandError, FileSystem.FileSystem | Scope.Scope> = () =>
    Effect.void,
) => {
  const execute: GitVcsDriver.GitVcsDriver["Service"]["execute"] = (input) =>
    Effect.gen(function* () {
      const made = `${input.cwd}/${input.args.at(-1)}`;
      yield* fs.makeDirectory(`${made}/.git`, { recursive: true }).pipe(Effect.orDie);
      yield* fs.writeFileString(`${made}/README.md`, "half").pipe(Effect.orDie);
      yield* next(input);
      return {
        exitCode: ChildProcessSpawner.ExitCode(0),
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    }).pipe(Effect.scoped, Effect.provideService(FileSystem.FileSystem, fs));
  const gitDriver = Layer.effect(
    GitVcsDriver.GitVcsDriver,
    Effect.map(GitVcsDriver.GitVcsDriver, (driver) => ({ ...driver, execute })),
  ).pipe(Layer.provide(GitVcsDriver.layer), Layer.provide(VcsProcess.layer));
  const noProvider = () => Effect.die("a clone from an address asks no provider");
  const providers = Layer.succeed(SourceControlProviderRegistry.SourceControlProviderRegistry, {
    resolveLink: noProvider,
    get: noProvider,
    resolveHandle: noProvider,
    resolve: noProvider,
    discover: Effect.succeed([]),
  });
  return ProjectCloneTracker.layer.pipe(
    Layer.provideMerge(SourceControlRepositoryService.layer),
    Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
    Layer.provide(Layer.mergeAll(gitDriver, providers)),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "jones-private-clone-" })),
    Layer.provideMerge(testServices),
  );
};

const startTrackedClone = Effect.fnUntraced(function* (destinationPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
  const cloned: Array<string> = [];
  yield* tracker.start(
    {
      projectId: cloneProjectId,
      title: "t3code",
      createdAt: "2026-01-01T00:00:00.000Z",
      remoteUrl: url,
      destinationPath,
    },
    {
      createProject: (project) =>
        fs.makeDirectory(project.workspaceRoot, { recursive: true }).pipe(Effect.orDie),
      onCloned: (project) => Effect.sync(() => void cloned.push(project.workspaceRoot)),
    },
  );
  return { tracker, cloned };
});

const awaitClonePhase = (
  tracker: ProjectCloneTracker.ProjectCloneTracker["Service"],
  phase: ProjectCloneSnapshot["phase"],
) =>
  tracker.stream.pipe(
    Stream.map((clones) => clones.find((clone) => clone.projectId === cloneProjectId)),
    Stream.filter((clone): clone is ProjectCloneSnapshot => clone?.phase === phase),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const cloneFailure = (input: GitVcsDriver.ExecuteGitInput) =>
  new GitCommandError({
    operation: input.operation,
    command: "git",
    cwd: input.cwd,
    detail: "Git command exited with a non-zero status.",
    exitCode: 128,
  });

/** Work that can appear in a destination, each with a file that must survive. */
const someonesWork = {
  "a repository moved there": Effect.fnUntraced(function* (destination: string) {
    const fs = yield* FileSystem.FileSystem;
    const older = yield* fs.makeTempDirectoryScoped({
      directory: `${destination}/../..`,
      prefix: "older-",
    });
    yield* fs.makeDirectory(`${older}/t3code/.git`, { recursive: true });
    yield* fs.writeFileString(`${older}/t3code/work.txt`, "mine");
    yield* fs.remove(destination, { recursive: true });
    yield* fs.rename(`${older}/t3code`, destination);
  }, Effect.orDie),
  "a new repository": Effect.fnUntraced(function* (destination: string) {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${destination}/.git`);
    yield* fs.writeFileString(`${destination}/work.txt`, "mine");
  }, Effect.orDie),
  "one file": Effect.fnUntraced(function* (destination: string) {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(`${destination}/work.txt`, "mine");
  }, Effect.orDie),
};
type SomeonesWork = keyof typeof someonesWork;
const someonesWorkKinds = Object.keys(someonesWork) as Array<SomeonesWork>;

/** A `projects/t3code` destination, and a check that only someone's work is left there. */
const makeCloneDestination = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-clone-destination-" });
  const parent = path.join(root, "projects");
  yield* fs.makeDirectory(parent);
  const destinationPath = path.join(parent, "t3code");
  return {
    root,
    parent,
    destinationPath,
    assertOnlyWorkIsLeft: Effect.gen(function* () {
      assert.strictEqual(yield* fs.readFileString(path.join(destinationPath, "work.txt")), "mine");
      assert.deepStrictEqual(yield* fs.readDirectory(parent), ["t3code"]);
    }),
  };
});

it.effect.each(someonesWorkKinds)("keeps %s after a clone failed, on retry and removal", (work) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { parent, destinationPath, assertOnlyWorkIsLeft } = yield* makeCloneDestination();
    yield* Effect.gen(function* () {
      const { tracker } = yield* startTrackedClone(destinationPath);
      yield* awaitClonePhase(tracker, "failed");
      // The failed attempt left an empty folder for the next one, and nothing beside it.
      assert.deepStrictEqual(yield* fs.readDirectory(parent), ["t3code"]);
      assert.deepStrictEqual(yield* fs.readDirectory(destinationPath), []);

      yield* someonesWork[work](destinationPath);
      yield* tracker.retry(cloneProjectId);
      assert.include((yield* awaitClonePhase(tracker, "failed")).error, "not empty");
      yield* assertOnlyWorkIsLeft;
      yield* tracker.discard(cloneProjectId);
      yield* assertOnlyWorkIsLeft;
    }).pipe(Effect.provide(trackedClones(fs, (input) => Effect.fail(cloneFailure(input)))));
  }).pipe(Effect.provide(testServices)),
);

it.effect.each(
  someonesWorkKinds.flatMap((work) =>
    (["cancel", "discard"] as const).map((action) => [work, action] as const),
  ),
)("keeps %s while the clone still runs, on %s", ([work, action]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const started = yield* Deferred.make<void>();
    const { destinationPath, assertOnlyWorkIsLeft } = yield* makeCloneDestination();
    yield* Effect.gen(function* () {
      const { tracker } = yield* startTrackedClone(destinationPath);
      yield* Deferred.await(started);
      yield* someonesWork[work](destinationPath);
      yield* tracker[action](cloneProjectId);
      yield* assertOnlyWorkIsLeft;
    }).pipe(
      Effect.provide(
        trackedClones(fs, () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      ),
    );
  }).pipe(Effect.provide(testServices)),
);

it.effect.each(someonesWorkKinds)("does not move a finished clone over %s", (work) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { destinationPath, assertOnlyWorkIsLeft } = yield* makeCloneDestination();
    yield* Effect.gen(function* () {
      const { tracker, cloned } = yield* startTrackedClone(destinationPath);
      const failed = yield* awaitClonePhase(tracker, "failed");
      assert.include(failed.error, "something else is there now");
      assert.deepStrictEqual(cloned, []);
      yield* assertOnlyWorkIsLeft;
    }).pipe(Effect.provide(trackedClones(fs, () => someonesWork[work](destinationPath))));
  }).pipe(Effect.provide(testServices)),
);

it.effect("deletes nothing behind a parent folder that was redirected during a clone", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const started = yield* Deferred.make<void>();
    const { root, parent } = yield* makeCloneDestination();
    const other = path.join(root, "other");
    yield* fs.makeDirectory(path.join(other, "t3code", ".git"), { recursive: true });
    yield* fs.writeFileString(path.join(other, "t3code", "work.txt"), "mine");
    const link = path.join(root, "link");
    yield* fs.symlink(parent, link);

    yield* Effect.gen(function* () {
      const { tracker } = yield* startTrackedClone(path.join(link, "t3code"));
      yield* Deferred.await(started);
      yield* fs.remove(link);
      yield* fs.symlink(other, link);
      yield* tracker.cancel(cloneProjectId);
      yield* tracker.discard(cloneProjectId);
    }).pipe(
      Effect.provide(
        trackedClones(fs, () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      ),
    );
    assert.strictEqual(yield* fs.readFileString(path.join(other, "t3code", "work.txt")), "mine");
    assert.deepStrictEqual(yield* fs.readDirectory(other), ["t3code"]);
    assert.deepStrictEqual(yield* fs.readDirectory(parent), ["t3code"]);
  }).pipe(Effect.provide(testServices)),
);

it.effect.each(["missing", "empty", "a link to an empty folder"] as const)(
  "moves a finished clone to a destination that is %s",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, parent, destinationPath } = yield* makeCloneDestination();
      const ordinary = path.join(root, "ordinary");
      yield* fs.makeDirectory(ordinary);
      if (kind === "empty") yield* fs.makeDirectory(destinationPath);
      if (kind === "a link to an empty folder") yield* fs.symlink(ordinary, destinationPath);

      yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        yield* service.cloneRepository({ remoteUrl: url, destinationPath });
      }).pipe(Effect.provide(trackedClones(fs)));

      assert.sameMembers(yield* fs.readDirectory(destinationPath), [".git", "README.md"]);
      assert.deepStrictEqual(yield* fs.readDirectory(parent), ["t3code"]);
      // The private folder is closed to other users; the project must not be.
      yield* fs.makeDirectory(path.join(root, "expected"));
      assert.strictEqual(
        (yield* fs.stat(destinationPath)).mode,
        (yield* fs.stat(path.join(root, "expected"))).mode,
      );
    }).pipe(Effect.provide(testServices)),
);

it.effect("keeps a clone that reached its folder just before it was cancelled", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const placed = yield* Deferred.make<void>();
    const cancelSent = yield* Deferred.make<void>();
    const { destinationPath } = yield* makeCloneDestination();
    // The private folder is removed right after the move, so waiting there holds the clone in place.
    const heldAfterTheMove: FileSystem.FileSystem = {
      ...fs,
      remove: (path, options) =>
        Deferred.succeed(placed, undefined).pipe(
          Effect.andThen(Deferred.await(cancelSent)),
          Effect.andThen(fs.remove(path, options)),
        ),
    };
    yield* Effect.gen(function* () {
      const { tracker, cloned } = yield* startTrackedClone(destinationPath);
      yield* Deferred.await(placed);
      const cancelled = yield* tracker
        .cancel(cloneProjectId)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(cancelSent, undefined);
      assert.isTrue(yield* Fiber.join(cancelled));
      assert.strictEqual((yield* tracker.get(cloneProjectId))?.phase, "done");
      assert.deepStrictEqual(cloned, [destinationPath]);
    }).pipe(Effect.provide(trackedClones(heldAfterTheMove)));
  }).pipe(Effect.provide(testServices)),
);
