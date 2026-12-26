import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";
import { ServerSettingsError, type ServerSettings } from "@t3tools/contracts/settings";
import { withControlledSettings } from "./ControlledWatch.testkit.ts";
import {
  makeSettingsFileHealth,
  malformedReason,
  readFailureCode,
  settingsFileIssue,
  subscribeSettingsChanges,
} from "./SettingsFileHealth.ts";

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

const settingsForClients = (service: ServerSettingsModule.ServerSettingsService["Service"]) =>
  service.getSettingsForClients ?? service.getSettings;

const subscribeSettingsRevisions = (
  service: ServerSettingsModule.ServerSettingsService["Service"],
) =>
  subscribeSettingsChanges(service).pipe(
    Effect.map(
      Stream.map((change) => {
        if (!("settings" in change)) throw new Error("Expected a published settings revision");
        return change;
      }),
    ),
  );

// What a client receives for a refused save: the error as its RPC union encodes it.
const encodeSettingsError = Schema.encodeSync(ServerSettingsError);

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

  it.effect("does not call a file that vanished mid-read unreadable", () =>
    Effect.gen(function* () {
      const health = makeSettingsFileHealth("/x/settings.json");
      const vanished = PlatformError.systemError({
        _tag: "NotFound",
        module: "FileSystem",
        method: "readFileString",
        cause: Object.assign(new Error("gone"), { code: "ENOENT" }),
      });
      yield* health.recordReadFailure(vanished);
      assert.isFalse(health.unreadable);
      assert.deepEqual(yield* health.issues, []);
    }),
  );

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

it.effect("reports a malformed settings file, refuses saves over it, and clears once fixed", () =>
  withControlledSettings(({ config, fs, service, settingsChanged }) =>
    Effect.gen(function* () {
      yield* service.start;
      const changes = yield* subscribeSettingsRevisions(service);
      const nextIssues = (matches: (kinds: ReadonlyArray<string>) => boolean) =>
        changes.pipe(
          Stream.map((change) => change.issues),
          Stream.filter((issues) => matches(issues.map((issue) => issue.kind))),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      assert.deepEqual(yield* issuesOf(service), []);

      // A hand edit that leaves a trailing brace.
      const broken = `{ "responseStreamingMode": "turn" }}`;
      yield* fs.writeFileString(config.settingsPath, broken);
      yield* settingsChanged;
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
      yield* settingsChanged;
      assert.deepEqual(yield* nextIssues((kinds) => kinds.length === 0), []);

      const saved = yield* service.updateSettings({ defaultAutoPull: true });
      assert.equal(saved.responseStreamingMode, "turn");
      assert.isTrue(saved.defaultAutoPull);
      assert.include(yield* fs.readFileString(config.settingsPath), `"defaultAutoPull": true`);
    }),
  ),
);

it.effect(
  "re-sends the last settings with an unreadable issue when the file stops being readable",
  () =>
    withControlledSettings(({ config, fs, service, settingsChanged }) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "turn" }`);
        yield* service.start;
        yield* service.getSettings;
        const changes = yield* subscribeSettingsRevisions(service);

        yield* fs.remove(config.settingsPath);
        yield* fs.makeDirectory(config.settingsPath);
        yield* settingsChanged;

        const resent = yield* changes.pipe(
          Stream.filter(({ issues }) =>
            issues.some((issue) => issue.kind === "settings.unreadable"),
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.equal(resent.settings.responseStreamingMode, "turn");
        assert.include(resent.issues[0]?.message, "(EISDIR)");
      }),
    ),
);

it.effect("pairs each published revision with its own issues, however late it is read", () =>
  withControlledSettings(({ config, fs, service, settingsChanged }) =>
    Effect.gen(function* () {
      yield* service.start;
      // One subscriber reads late; the other marks when each revision has been published.
      const late = yield* subscribeSettingsRevisions(service);
      const published = yield* subscribeSettingsRevisions(service);

      yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "turn" }}`);
      yield* settingsChanged;
      yield* published.pipe(Stream.runHead);
      yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "turn" }`);
      yield* settingsChanged;
      yield* published.pipe(Stream.runHead);
      // The file is healthy now, so health read at this point describes only the second revision.
      assert.deepEqual(yield* issuesOf(service), []);

      const [broken, repaired] = Array.from(yield* late.pipe(Stream.take(2), Stream.runCollect));
      assert.deepEqual(
        broken?.issues.map((issue) => issue.kind),
        ["settings.malformed"],
      );
      // The fallback a malformed file decodes to, not the repaired file's value.
      assert.isFalse(broken?.settings.continueThreadsAfterServerUpdate);
      assert.deepEqual(repaired?.issues, []);
      assert.equal(repaired?.settings.responseStreamingMode, "turn");
    }),
  ),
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
        assert.equal(refused.settingsFileProblem, "unreadable");
        assert.equal(
          refused.message,
          `Settings were not saved: ${config.settingsPath} cannot be read. Fix its permissions or replace it, then try again.`,
        );
        yield* fs.chmod(config.settingsPath, 0o600);
        assert.equal(
          yield* fs.readFileString(config.settingsPath),
          `{ "responseStreamingMode": "turn" }`,
        );
      }).pipe(Effect.scoped, Effect.provide(settingsLayer())),
  );
});

describe("a refused save over a malformed file", () => {
  // Secret-looking values a hand edit could leave in the file.
  const cases = [
    {
      label: "invalid JSON",
      raw: `{ "apiKey": sk-SECRET-json-0123456789 }`,
      secret: "sk-SECRET-json",
    },
    {
      label: "schema-rejected JSON",
      // Schema errors name the path, so a key the user chose (here an MCP server name) is quoted.
      raw: `{ "mcpServers": { "sk-SECRET-schema-0123456789": { "command": 5 } } }`,
      secret: "sk-SECRET-schema",
    },
  ];
  it.effect.each(cases)("sends clients nothing from the file for $label", ({ raw, secret }) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(config.settingsPath, raw);

      const refused = yield* Effect.flip(service.updateSettings({ defaultAutoPull: true }));
      assert.equal(refused.operation, "read-file");
      const sent = JSON.stringify({
        error: encodeSettingsError(refused),
        issues: yield* issuesOf(service),
      });
      assert.include(sent, config.settingsPath);
      assert.notInclude(sent, secret);
      assert.equal(yield* fs.readFileString(config.settingsPath), raw);
    }).pipe(Effect.provide(settingsLayer())),
  );
});

describe("settings for a client's config snapshot", () => {
  it.effect("serve the last loaded settings while the file is unreadable", () =>
    withControlledSettings(({ config, fs, service, settingsChanged }) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "turn" }`);
        yield* service.start;
        yield* service.getSettings;
        const changes = yield* subscribeSettingsRevisions(service);

        yield* fs.remove(config.settingsPath);
        yield* fs.makeDirectory(config.settingsPath);
        yield* settingsChanged;
        yield* changes.pipe(
          Stream.filter(({ issues }) =>
            issues.some((issue) => issue.kind === "settings.unreadable"),
          ),
          Stream.runHead,
        );

        assert.equal((yield* Effect.flip(service.getSettings)).operation, "read-file");
        assert.equal((yield* settingsForClients(service)).responseStreamingMode, "turn");
      }),
    ),
  );

  it.effect("fail, without falling back to defaults, when nothing was ever loaded", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.makeDirectory(config.settingsPath);

      const error = yield* Effect.flip(settingsForClients(service));
      assert.equal(error.operation, "read-file");
    }).pipe(Effect.provide(settingsLayer())),
  );
});

describe("the end of an unreadable settings file", () => {
  // What the next change out of the service is, once the recovery has been published.
  const publishedInto = (service: ServerSettingsModule.ServerSettingsService["Service"]) =>
    Effect.gen(function* () {
      const published = yield* Queue.unbounded<ServerSettings>();
      const changes = yield* service.subscribeChanges;
      yield* Stream.runForEach(changes, (settings) => Queue.offer(published, settings)).pipe(
        Effect.forkScoped,
      );
      return published;
    });

  it.effect("is published once when the watcher's reload is what finds it", () =>
    withControlledSettings(({ config, fs, service, settingsChanged }) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "turn" }`);
        yield* service.start;
        yield* service.getSettings;
        const published = yield* publishedInto(service);

        yield* fs.remove(config.settingsPath);
        yield* fs.makeDirectory(config.settingsPath);
        yield* settingsChanged;
        assert.equal((yield* Queue.take(published)).responseStreamingMode, "turn");

        yield* fs.remove(config.settingsPath, { recursive: true });
        yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "paragraph" }`);
        yield* settingsChanged;
        assert.equal((yield* Queue.take(published)).responseStreamingMode, "paragraph");

        // A second recovery publication would come out before this save's change.
        yield* service.updateSettings({ defaultAutoPull: true });
        assert.isTrue((yield* Queue.take(published)).defaultAutoPull);
      }),
    ),
  );

  it.effect("is published once when a read finds it with no watcher running", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      // No `start`, so no file watcher: only the recovering read can publish the change.
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const published = yield* publishedInto(service);
      yield* fs.makeDirectory(config.settingsPath);
      yield* Effect.flip(service.getSettings);

      yield* fs.remove(config.settingsPath, { recursive: true });
      yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "turn" }`);
      yield* service.getSettings;

      assert.equal((yield* Queue.take(published)).responseStreamingMode, "turn");
      assert.deepEqual(yield* issuesOf(service), []);
      yield* service.updateSettings({ defaultAutoPull: true });
      assert.isTrue((yield* Queue.take(published)).defaultAutoPull);
    }).pipe(Effect.provide(settingsLayer())),
  );
});
