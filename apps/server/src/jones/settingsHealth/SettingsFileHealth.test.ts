import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";
import { malformedReason, readFailureCode, settingsFileIssue } from "./SettingsFileHealth.ts";

const layerServerSettings = () =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-settings-health-" })),
    ),
  );

const settingsLayer = () =>
  layerServerSettings().pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const issuesOf = (service: ServerSettingsModule.ServerSettingsService["Service"]) =>
  service.issues ?? Effect.succeed([]);

describe("settings file problems", () => {
  it("tells broken JSON from JSON the settings schema rejects", () => {
    assert.equal(malformedReason(`{ "responseStreamingMode": "turn", }}`), "invalid-json");
    assert.equal(malformedReason(`{ "addProjectBaseDirectory": 42 }`), "invalid-settings");
  });

  it("names the errno code a read failed with, or the normalized reason", () => {
    const failure = (cause: unknown) =>
      PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "readFileString",
        cause,
      });
    assert.equal(
      readFailureCode(failure(Object.assign(new Error("x"), { code: "EACCES" }))),
      "EACCES",
    );
    assert.equal(readFailureCode(failure(undefined)), "PermissionDenied");
    assert.equal(readFailureCode(new Error("plain")), "Unknown");
  });

  it("describes the path and failure class, never the file's contents", () => {
    const path = "/home/me/.t3/userdata/settings.json";
    assert.deepEqual(settingsFileIssue({ kind: "unreadable", code: "EISDIR" }, path), {
      kind: "settings.unreadable",
      message: `Settings file ${path} cannot be read (EISDIR). Settings cannot be loaded or saved until it can be read.`,
    });
    const malformed = settingsFileIssue({ kind: "malformed", reason: "invalid-json" }, path);
    assert.equal(malformed.kind, "settings.malformed");
    assert.include(malformed.message, path);
    assert.include(malformed.message, "not valid JSON");
  });
});

it.live("reports a malformed settings file, refuses saves over it, and clears once fixed", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const service = yield* ServerSettingsModule.ServerSettingsService;
    yield* service.start;
    const changes = yield* service.subscribeChanges;
    const nextIssues = (matches: (kinds: ReadonlyArray<string>) => boolean) =>
      changes.pipe(
        Stream.mapEffect(() => issuesOf(service)),
        Stream.filter((issues) => matches(issues.map((issue) => issue.kind))),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
    assert.deepEqual(yield* issuesOf(service), []);

    // A hand edit that leaves a trailing brace.
    const broken = `{ "responseStreamingMode": "turn" }}`;
    yield* fs.writeFileString(config.settingsPath, broken);
    const [issue] = yield* nextIssues((kinds) => kinds.includes("settings.malformed"));
    assert.equal(issue?.kind, "settings.malformed");
    assert.include(issue?.message, config.settingsPath);
    assert.notInclude(issue?.message, "responseStreamingMode");

    const refused = yield* Effect.flip(
      service.updateSettings({ responseStreamingMode: "paragraph" }),
    );
    assert.equal(refused.operation, "read-file");
    assert.equal(refused.settingsFileProblem, "invalid-json");
    assert.equal(
      refused.message,
      `Settings were not saved: ${config.settingsPath} is not valid JSON. Fix or remove the file, then try again.`,
    );
    assert.equal(yield* fs.readFileString(config.settingsPath), broken);

    yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "turn" }`);
    assert.deepEqual(yield* nextIssues((kinds) => kinds.length === 0), []);

    const saved = yield* service.updateSettings({ defaultAutoPull: true });
    assert.equal(saved.responseStreamingMode, "turn");
    assert.isTrue(saved.defaultAutoPull);
    assert.include(yield* fs.readFileString(config.settingsPath), `"defaultAutoPull": true`);
  }).pipe(Effect.scoped, Effect.provide(settingsLayer())),
);

it.live(
  "re-sends the last settings with an unreadable issue when the file stops being readable",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "turn" }`);
      yield* service.start;
      yield* service.getSettings;
      const changes = yield* service.subscribeChanges;

      yield* fs.remove(config.settingsPath);
      yield* fs.makeDirectory(config.settingsPath);

      const resent = yield* changes.pipe(
        Stream.mapEffect((settings) =>
          issuesOf(service).pipe(Effect.map((issues) => ({ settings, issues }))),
        ),
        Stream.filter(({ issues }) => issues.some((issue) => issue.kind === "settings.unreadable")),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.equal(resent.settings.responseStreamingMode, "turn");
      assert.include(resent.issues[0]?.message, "(EISDIR)");
    }).pipe(Effect.scoped, Effect.provide(settingsLayer())),
);

describe("an unreadable settings file", () => {
  it.effect(
    "is reported as unreadable when the path is a directory, and clears once readable",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* fs.makeDirectory(config.settingsPath);

        const error = yield* Effect.flip(service.getSettings);
        assert.equal(error.operation, "read-file");
        assert.deepEqual(yield* issuesOf(service), [
          {
            kind: "settings.unreadable",
            message: `Settings file ${config.settingsPath} cannot be read (EISDIR). Settings cannot be loaded or saved until it can be read.`,
          },
        ]);

        yield* fs.remove(config.settingsPath, { recursive: true });
        yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "turn" }`);
        assert.equal((yield* service.getSettings).responseStreamingMode, "turn");
        assert.deepEqual(yield* issuesOf(service), []);
      }).pipe(Effect.provide(settingsLayer())),
  );

  it.effect.skipIf(process.getuid?.() === 0)(
    "is reported as unreadable when permission is denied",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "turn" }`);
        yield* fs.chmod(config.settingsPath, 0o000);
        yield* Effect.addFinalizer(() => fs.chmod(config.settingsPath, 0o600).pipe(Effect.ignore));

        yield* Effect.flip(service.getSettings);
        const [issue] = yield* issuesOf(service);
        assert.equal(issue?.kind, "settings.unreadable");
        assert.include(issue?.message, "(EACCES)");

        // The refused save names the unreadable file, and nothing is written over it.
        const refused = yield* Effect.flip(service.updateSettings({ defaultAutoPull: true }));
        assert.equal(refused.operation, "read-file");
        yield* fs.chmod(config.settingsPath, 0o600);
        assert.equal(
          yield* fs.readFileString(config.settingsPath),
          `{ "responseStreamingMode": "turn" }`,
        );
      }).pipe(Effect.scoped, Effect.provide(settingsLayer())),
  );
});
