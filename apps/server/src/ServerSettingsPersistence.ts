import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProjectSettingsOverrides,
  ResponseStreamingMode,
  keepUnknownOverrideKeys,
  ServerSettings,
} from "@t3tools/contracts";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

// Migrate saved token delivery without accepting it in settings writes or
// letting one retired value reset the rest of the environment's settings.
const PersistedResponseStreamingMode = Schema.Union([
  ResponseStreamingMode,
  Schema.Literal("token"),
]).pipe(
  Schema.decodeTo(
    ResponseStreamingMode,
    SchemaTransformation.transform({
      decode: (mode) => (mode === "token" ? "paragraph" : mode),
      encode: (mode) => mode,
    }),
  ),
);
const PersistedServerSettings = Schema.Struct({
  ...ServerSettings.fields,
  responseStreamingMode: PersistedResponseStreamingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("paragraph" as const)),
  ),
  projectSettingsOverrides: Schema.Record(
    ProjectId,
    keepUnknownOverrideKeys(
      Schema.Struct({
        ...ProjectSettingsOverrides.fields,
        responseStreamingMode: Schema.optionalKey(PersistedResponseStreamingMode),
      }),
    ),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});
const decodeSettingsJsonExit = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown));
const decodeServerSettingsExit = Schema.decodeUnknownExit(PersistedServerSettings);
/**
 * The retired `providers.<kind>` map, read without its old schemas. Before
 * `providerInstances` existed each built-in driver had one blob there; it
 * now only feeds the live loader's legacy provider migration.
 */
const LegacySettingsSchema = Schema.Struct({
  providers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  // Retired for `sourceControlHosts`; read only by the live loader's source-control migration.
  bitbucket: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  github: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
type PersistedLegacySettings = typeof LegacySettingsSchema.Type;
const decodeLegacySettingsJsonExit = Schema.decodeUnknownExit(
  fromLenientJson(LegacySettingsSchema),
);

// The file may hold an opt-out that can no longer be read; never resume threads on a guess.
export const UNTRUSTED_SERVER_SETTINGS: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  continueThreadsAfterServerUpdate: false,
};

// Accept common MCP configuration snippets on disk without rewriting them.
function readMcpServerSnippet(entry: unknown): unknown {
  if (!Predicate.isObject(entry) || "transport" in entry) return entry;
  const variables = (values: unknown) =>
    Predicate.isObject(values)
      ? Object.entries(values).map(([name, value]) => ({ name, value, sensitive: true }))
      : values;
  const enabled = "enabled" in entry ? { enabled: entry.enabled } : {};
  if (typeof entry.command === "string") {
    const { args, env } = entry;
    const transport = { type: "stdio", command: entry.command, args, env: variables(env) };
    return { ...enabled, transport: withoutUndefined(transport) };
  }
  if (typeof entry.url === "string") {
    const transport = { type: "http", url: entry.url, headers: variables(entry.headers) };
    return { ...enabled, transport: withoutUndefined(transport) };
  }
  return entry;
}

const withoutUndefined = (value: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));

function readMcpServerSnippets(file: unknown): unknown {
  if (!Predicate.isObject(file)) return file;
  const servers = (value: unknown) =>
    Predicate.isObject(value)
      ? Object.fromEntries(
          Object.entries(value).map(([name, entry]) => [name, readMcpServerSnippet(entry)]),
        )
      : value;
  const projects = file.projectSettingsOverrides;
  return withoutUndefined({
    ...file,
    mcpServers: servers(file.mcpServers),
    projectSettingsOverrides: Predicate.isObject(projects)
      ? Object.fromEntries(
          Object.entries(projects).map(([id, overrides]) => [
            id,
            Predicate.isObject(overrides) && overrides.mcpServers !== undefined
              ? { ...overrides, mcpServers: servers(overrides.mcpServers) }
              : overrides,
          ]),
        )
      : projects,
  });
}

export function decodePersistedServerSettings(
  raw: string | undefined,
  managed?: {
    readonly defaults: ServerSettings;
    readonly withDefaults: (value: unknown) => unknown;
  },
) {
  if (raw === undefined) {
    return {
      settings: managed?.defaults ?? DEFAULT_SERVER_SETTINGS,
      legacy: {} as PersistedLegacySettings,
      settingsFileTrusted: true,
      cause: undefined,
    };
  }
  const parsed = decodeSettingsJsonExit(raw);
  const decoded =
    parsed._tag === "Failure"
      ? parsed
      : decodeServerSettingsExit(
          managed === undefined
            ? readMcpServerSnippets(parsed.value)
            : managed.withDefaults(readMcpServerSnippets(parsed.value)),
        );
  const legacy = decodeLegacySettingsJsonExit(raw);
  const settingsFileTrusted = decoded._tag === "Success" && legacy._tag === "Success";
  return {
    settings:
      decoded._tag === "Success" && legacy._tag === "Success"
        ? decoded.value
        : managed === undefined
          ? UNTRUSTED_SERVER_SETTINGS
          : { ...managed.defaults, continueThreadsAfterServerUpdate: false },
    legacy: legacy._tag === "Success" ? legacy.value : ({} as PersistedLegacySettings),
    settingsFileTrusted,
    cause:
      decoded._tag === "Failure"
        ? decoded.cause
        : legacy._tag === "Failure"
          ? legacy.cause
          : undefined,
  };
}
