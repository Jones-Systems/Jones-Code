import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeModule from "node:module";

// oxlint is only a transitive dependency (via vite-plus), so its bin placement
// varies by package manager: pnpm hoists it into the virtual store, while
// other layouts expose vite-plus's LSP-only wrapper instead. Resolve the real
// package through vite-plus rather than hardcoding either layout.
const oxlintPackageJsonPath = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("vite-plus/package.json"),
).resolve("oxlint/package.json");

class OxlintFixtureFailure extends Schema.TaggedError<OxlintFixtureFailure>()(
  "OxlintFixtureFailure",
  {
    exitCode: Schema.Number,
    stdout: Schema.String,
    stderr: Schema.String,
  },
) {}

const isOxlintFixtureFailure = Schema.is(OxlintFixtureFailure);

class OxlintFixtureExpectedFailure extends Schema.TaggedError<OxlintFixtureExpectedFailure>()(
  "OxlintFixtureExpectedFailure",
  { ruleName: Schema.String },
) {
  override get message() {
    return `Expected oxlint to report a failure for rule ${this.ruleName}, but it passed.`;
  }
}

const encodeOxlintConfig = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeBatchReport = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      number_of_files: Schema.Number,
      diagnostics: Schema.Array(
        Schema.Struct({
          filename: Schema.String,
          code: Schema.optional(Schema.NullOr(Schema.String)),
          message: Schema.String,
          help: Schema.optional(Schema.NullOr(Schema.String)),
          severity: Schema.Literals(["error", "warning"]),
        }),
      ),
    }),
  ),
);

interface RuleHarness {
  readonly run: (
    source: string,
  ) => Effect.Effect<
    string,
    OxlintFixtureFailure | PlatformError.PlatformError | Schema.SchemaError,
    NodeServices.NodeServices
  >;
  readonly runAndExpectFailure: (
    source: string,
  ) => Effect.Effect<
    string,
    OxlintFixtureExpectedFailure | PlatformError.PlatformError | Schema.SchemaError,
    NodeServices.NodeServices
  >;
  readonly valid: (name: string, source: string) => void;
  readonly invalid: (
    name: string,
    source: string,
    assertion?: (diagnostics: string) => void,
  ) => void;
}

interface RuleHarnessOptions {
  readonly filename?: string;
  readonly ruleOptions?: ReadonlyArray<unknown>;
}

const collectStreamAsString = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const spawnAndCollectOutput = Effect.fnUntraced(function* (command: ChildProcess.Command) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(command);

  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );

  return { exitCode, stdout, stderr };
}, Effect.scoped);

export const createOxlintRuleHarness = (
  ruleName: string,
  options: RuleHarnessOptions = {},
): RuleHarness => {
  const [pluginName, shortRuleName] = ruleName.split("/");
  const diagnosticRuleName =
    pluginName && shortRuleName ? `${pluginName}(${shortRuleName})` : ruleName;
  const diagnosticRulePattern =
    pluginName && shortRuleName ? `${pluginName}\\(${shortRuleName}\\)` : ruleName;
  const test = it.layer(NodeServices.layer);
  const fixtures: string[] = [];

  const lint = Effect.fnUntraced(function* (sources: readonly string[], batch: boolean) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixtureDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-oxlint-" });
    const configPath = path.join(fixtureDir, ".oxlintrc.json");
    const repoRoot = path.join(import.meta.dirname, "..", "..");
    const oxlintBin = path.join(path.dirname(oxlintPackageJsonPath), "bin", "oxlint");
    const pluginPath = path.join(repoRoot, "oxlint-plugin-t3code", "index.ts");

    yield* fs.writeFileString(
      configPath,
      yield* encodeOxlintConfig({
        jsPlugins: [{ name: "t3code", specifier: pluginPath }],
        rules: { [ruleName]: ["error", ...(options.ruleOptions ?? [])] },
      }),
    );
    const sourcePaths = yield* Effect.forEach(sources, (source, index) =>
      Effect.gen(function* () {
        // Keep the configured filename and its path suffix for path-sensitive rules.
        const sourcePath = path.join(
          fixtureDir,
          batch ? String(index) : "",
          options.filename ?? "fixture.ts",
        );
        yield* fs.makeDirectory(path.dirname(sourcePath), { recursive: true });
        yield* fs.writeFileString(sourcePath, source);
        return sourcePath;
      }),
    );

    // Run through the current Node binary: oxlint's bin is an extensionless
    // shebang script, which Windows cannot spawn directly and which would
    // otherwise pick up whatever node is first on PATH.
    // Vitest parallelizes the test files, so each CLI run needs only one lint thread.
    const output = yield* spawnAndCollectOutput(
      ChildProcess.make(
        process.execPath,
        [
          oxlintBin,
          "--threads=1",
          "--config",
          configPath,
          ...(batch ? ["--format=json"] : []),
          ...sourcePaths,
        ],
        { cwd: repoRoot },
      ),
    );
    return { ...output, repoRoot, sourcePaths };
  }, Effect.scoped);

  const run: RuleHarness["run"] = Effect.fnUntraced(function* (source: string) {
    const output = yield* lint([source], false);
    if (output.exitCode !== 0) {
      return yield* new OxlintFixtureFailure({
        exitCode: output.exitCode,
        stdout: output.stdout,
        stderr: output.stderr,
      });
    }

    return `${output.stdout}${output.stderr}`;
  });

  // Vitest registers all the cases before the first test starts this batch.
  // Reuse its result across the individual tests for this rule and config.
  const batch = Effect.runSync(
    Effect.cached(
      Effect.gen(function* () {
        if (fixtures.length < 2) return undefined;
        const path = yield* Path.Path;
        const { exitCode, stdout, stderr, repoRoot, sourcePaths } = yield* lint(fixtures, true);
        const report = decodeBatchReport(stdout);
        if (
          stderr ||
          Option.isNone(report) ||
          report.value.number_of_files !== sourcePaths.length
        ) {
          return undefined;
        }

        const outcomes = new Map(
          sourcePaths.map((file) => [
            file,
            { failed: false, reportedRule: false, diagnostics: new Array<string>() },
          ]),
        );
        for (const diagnostic of report.value.diagnostics) {
          const outcome = outcomes.get(path.resolve(repoRoot, diagnostic.filename));
          if (!outcome) return undefined;
          outcome.diagnostics.push(
            [diagnostic.code, diagnostic.message, diagnostic.help].filter(Boolean).join("\n"),
          );
          if (diagnostic.severity === "error") {
            outcome.failed = true;
            outcome.reportedRule ||= diagnostic.code === diagnosticRuleName;
          }
        }
        // A CLI failure without matching file diagnostics needs the standalone output.
        const hasErrors = Array.from(outcomes.values()).some(({ failed }) => failed);
        if (exitCode !== Number(hasErrors)) return undefined;
        return Array.from(outcomes.values());
      }).pipe(Effect.orElseSucceed(() => undefined)),
    ),
  );

  const runAndExpectFailure: RuleHarness["runAndExpectFailure"] = (source) =>
    run(source).pipe(
      Effect.matchEffect({
        onFailure: (error) =>
          isOxlintFixtureFailure(error)
            ? Effect.succeed(
                `oxlint fixture failed with exit code ${error.exitCode}\n${error.stdout}\n${error.stderr}`,
              )
            : Effect.fail(error),
        onSuccess: () => Effect.fail(new OxlintFixtureExpectedFailure({ ruleName })),
      }),
    );

  return {
    run,
    runAndExpectFailure,
    valid(name, source) {
      const index = fixtures.push(source) - 1;
      test(name, (it) => {
        it.effect("passes", () =>
          Effect.flatMap(batch, (outcomes) =>
            outcomes?.[index]?.failed === false ? Effect.void : run(source),
          ),
        );
      });
    },
    invalid(name, source, assertion) {
      const index = fixtures.push(source) - 1;
      test(name, (it) => {
        it.effect("reports the rule diagnostic", () =>
          Effect.flatMap(batch, (outcomes) => {
            const outcome = outcomes?.[index];
            return outcome?.reportedRule
              ? Effect.succeed(outcome.diagnostics.join("\n"))
              : runAndExpectFailure(source);
          }).pipe(
            Effect.tap((output) =>
              Effect.sync(() => {
                assert.match(output, new RegExp(diagnosticRulePattern));
                assertion?.(output);
              }),
            ),
          ),
        );
      });
    },
  };
};
