// oxlint-disable effecttsgo/node-builtin-import -- The fixture runs plain Git, without the server's Git environment.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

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
