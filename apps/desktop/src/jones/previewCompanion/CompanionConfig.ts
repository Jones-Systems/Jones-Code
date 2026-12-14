import { DesktopCompanionConfig, type DesktopCompanionConfigureInput } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as DesktopConfig from "../../app/DesktopConfig.ts";
import * as DesktopAppIdentity from "../../app/DesktopAppIdentity.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";

export class CompanionConfigError extends Schema.TaggedError<CompanionConfigError>()(
  "CompanionConfigError",
  { operation: Schema.Literals(["read", "decode", "write", "identity"]) },
) {
  override get message() {
    return `Preview companion configuration ${this.operation} failed.`;
  }
}

export class CompanionConfig extends Context.Service<
  CompanionConfig,
  {
    readonly get: Effect.Effect<DesktopCompanionConfig>;
    readonly set: (
      input: DesktopCompanionConfigureInput,
    ) => Effect.Effect<DesktopCompanionConfig, CompanionConfigError>;
  }
>()("@t3tools/desktop/jones/previewCompanion/CompanionConfig") {}

export const browserOnlyStartup = (config: DesktopCompanionConfig): boolean => config.browserOnly;

export const isBrowserOnly = Effect.flatMap(CompanionConfig, (config) =>
  Effect.map(config.get, browserOnlyStartup),
);

const CompanionConfigJson = Schema.fromJsonString(DesktopCompanionConfig);
const encodeConfig = Schema.encodeEffect(CompanionConfigJson);
const decodeConfigJson = Schema.decodeEffect(CompanionConfigJson);
const decodeConfig = Schema.decodeEffect(DesktopCompanionConfig);

const make = Effect.gen(function* () {
  const productLocked = yield* DesktopConfig.DesktopConfig.pipe(
    Effect.map((config) => config.previewCompanionProduct),
    // oxlint-disable-next-line t3code/require-error-cause -- CompanionConfigError reports only its failed operation; adding a cause field is outside this upstream sync.
    Effect.mapError(() => new CompanionConfigError({ operation: "read" })),
  );
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
  const directory = yield* identity.resolveUserDataPath.pipe(
    // oxlint-disable-next-line t3code/require-error-cause -- CompanionConfigError reports only its failed operation; adding a cause field is outside this upstream sync.
    Effect.mapError(() => new CompanionConfigError({ operation: "read" })),
  );
  const target = path.join(directory, "jones-preview-companion.json");
  const raw = yield* fs
    .readFileString(target)
    .pipe(
      Effect.catch((error) =>
        error.reason._tag === "NotFound"
          ? Effect.succeed(null)
          : Effect.fail(new CompanionConfigError({ operation: "read" })),
      ),
    );
  const write = Effect.fn("CompanionConfig.write")(
    function* (config: DesktopCompanionConfig) {
      const id = yield* crypto.uuidV4();
      const temporary = `${target}.${id}.tmp`;
      const encoded = yield* encodeConfig(config);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs
        .writeFileString(temporary, encoded, { mode: 0o600 })
        .pipe(
          Effect.andThen(fs.rename(temporary, target)),
          Effect.ensuring(fs.remove(temporary).pipe(Effect.ignore)),
        );
    },
    (effect) =>
      // oxlint-disable-next-line t3code/require-error-cause -- CompanionConfigError reports only its failed operation; adding a cause field is outside this upstream sync.
      effect.pipe(Effect.mapError(() => new CompanionConfigError({ operation: "write" }))),
  );
  const initial =
    raw === null
      ? {
          enabled: false,
          environmentId: null,
          hostId: yield* (
            crypto
              .uuidV4()
              // oxlint-disable-next-line t3code/require-error-cause -- CompanionConfigError reports only its failed operation; adding a cause field is outside this upstream sync.
              .pipe(Effect.mapError(() => new CompanionConfigError({ operation: "identity" })))
          ),
          label: "Browser host",
          browserOnly: productLocked,
        }
      : yield* decodeConfigJson(raw).pipe(
          // oxlint-disable-next-line t3code/require-error-cause -- CompanionConfigError reports only its failed operation; adding a cause field is outside this upstream sync.
          Effect.mapError(() => new CompanionConfigError({ operation: "decode" })),
        );
  if (productLocked && !initial.browserOnly) {
    return yield* new CompanionConfigError({ operation: "decode" });
  }
  if (raw === null) yield* write(initial);
  const state = yield* SynchronizedRef.make<DesktopCompanionConfig>(initial);
  return CompanionConfig.of({
    get: SynchronizedRef.get(state),
    set: Effect.fn("CompanionConfig.set")(function (input) {
      return SynchronizedRef.modifyEffect(state, (current) =>
        Effect.gen(function* () {
          if (
            (productLocked && !input.browserOnly) ||
            (input.enabled && input.environmentId === null)
          ) {
            return yield* new CompanionConfigError({ operation: "decode" });
          }
          const next = yield* decodeConfig({
            ...input,
            hostId: current.hostId,
            // oxlint-disable-next-line t3code/require-error-cause -- CompanionConfigError reports only its failed operation; adding a cause field is outside this upstream sync.
          }).pipe(Effect.mapError(() => new CompanionConfigError({ operation: "decode" })));
          yield* write(next);
          return [next, next] as const;
        }),
      );
    }),
  });
});
export const layer = Layer.effect(CompanionConfig, make);

export const prepareStartup = Effect.gen(function* () {
  if (yield* isBrowserOnly) {
    yield* (yield* DesktopAppSettings.DesktopAppSettings).setLocalEnvironmentEnabled(false);
  }
});

export class CompanionBrowserOnlyError extends Schema.TaggedError<CompanionBrowserOnlyError>()(
  "CompanionBrowserOnlyError",
  {},
) {
  override get message() {
    return "Disable browser-only companion mode before enabling a local environment.";
  }
}

export const checkLocalEnvironmentEnable = Effect.fn("CompanionConfig.checkLocalEnvironmentEnable")(
  function* (enabled: boolean) {
    if (!enabled) return;
    // Main supplies config; legacy isolated IPC contexts retain ordinary behavior.
    const config = yield* Effect.serviceOption(CompanionConfig);
    if (Option.isSome(config) && browserOnlyStartup(yield* config.value.get)) {
      return yield* new CompanionBrowserOnlyError();
    }
  },
);
