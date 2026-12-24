import { CustomModelSetting } from "@t3tools/contracts/model";
import { ClaudeSettings, type ServerSettings } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SECRET_REDACTED } from "../../settingsSecrets.ts";
import * as Settings from "../../serverSettings.ts";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const ownRecord = (value: unknown): Record<string, unknown> => {
  if (isRecord(value)) return value;
  throw new CredentialSettingsError({ code: "invalid_value" });
};

const field = (record: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(record, key) ? record[key] : undefined;

const ProviderModelOptions = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  customModels: Schema.optionalKey(Schema.Array(CustomModelSetting)),
});
const ClaudeOptions = Schema.Struct({
  ...ProviderModelOptions.fields,
  autoCompactWindow: Schema.optionalKey(ClaudeSettings.fields.autoCompactWindow),
  idleCompaction: Schema.optionalKey(ClaudeSettings.fields.idleCompaction),
});

const configSchema = (driver: unknown) =>
  driver === "claudeAgent" ? ClaudeOptions : ProviderModelOptions;

export class CredentialSettingsError extends Schema.TaggedError<CredentialSettingsError>()(
  "CredentialSettingsError",
  { code: Schema.Literals(["invalid_value", "protected_field", "credential_in_use"]) },
) {}

const isRedacted = (value: unknown) => value === "" || value === SECRET_REDACTED;

function allowEcho(record: Record<string, unknown>, key: string) {
  if (Object.hasOwn(record, key) && !isRedacted(record[key]))
    throw new CredentialSettingsError({ code: "protected_field" });
}

const secretField = (driver: unknown) =>
  driver === "antigravity" ? "apiKey" : driver === "opencode" ? "serverPassword" : undefined;

function providerConfigView(driver: unknown, config: unknown) {
  if (!isRecord(config)) return undefined;
  const secret = secretField(driver);
  const options = Schema.decodeOption(configSchema(driver))(config);
  return {
    ...Option.getOrElse(options, () => ({})),
    ...(secret !== undefined && Object.hasOwn(config, secret)
      ? { [secret]: config[secret] ? SECRET_REDACTED : "" }
      : {}),
  };
}

export function agentRedactedSettings(settings: ServerSettings): ServerSettings {
  const redacted = Settings.redactServerSettingsForClient(settings, { secretReferences: false });
  return {
    ...redacted,
    providerInstances: Object.fromEntries(
      Object.entries(redacted.providerInstances).map(([id, entry]) => [
        id,
        {
          ...entry,
          ...(entry.config === undefined
            ? {}
            : { config: providerConfigView(entry.driver, entry.config) }),
          ...(entry.environment === undefined
            ? {}
            : {
                environment: entry.environment.map(({ name }) => ({
                  name,
                  sensitive: true,
                  value: "",
                  valueRedacted: true,
                })),
              }),
        },
      ]),
    ),
    simlockDeviceHosts: redacted.simlockDeviceHosts.map((host) => {
      return {
        ...host,
        gatewayUrl: URL.canParse(host.gatewayUrl) ? new URL(host.gatewayUrl).origin : "",
      };
    }),
  };
}

function protectedProvider(entry: Record<string, unknown>): boolean {
  if (Array.isArray(entry.environment) && entry.environment.length > 0) return true;
  if (entry.config === undefined) return false;
  if (!isRecord(entry.config)) return true;
  return Object.keys(entry.config).some((key) => {
    if (key === secretField(entry.driver))
      return Boolean(entry.config && field(ownRecord(entry.config), key));
    return !Object.hasOwn(configSchema(entry.driver).fields, key);
  });
}

function updateProvider(update: Record<string, unknown>, previous: Record<string, unknown>) {
  const { config, environment, ...envelope } = update;
  if (
    Object.hasOwn(envelope, "driver") &&
    previous.driver !== undefined &&
    envelope.driver !== previous.driver
  )
    throw new CredentialSettingsError({ code: "protected_field" });
  if (
    environment !== undefined &&
    (!Array.isArray(environment) ||
      environment.some((variable: unknown) => {
        if (
          !isRecord(variable) ||
          variable.value !== "" ||
          variable.valueRedacted !== true ||
          Object.keys(variable).some(
            (key) => !["name", "sensitive", "value", "valueRedacted"].includes(key),
          )
        )
          return true;
        return (
          !Array.isArray(previous.environment) ||
          !previous.environment.some(
            (saved: unknown) => isRecord(saved) && saved.name === variable.name,
          )
        );
      }))
  )
    throw new CredentialSettingsError({ code: "protected_field" });
  if (config === undefined) return { ...previous, ...envelope };

  const driver = envelope.driver ?? previous.driver;
  const configUpdate = ownRecord(config);
  const secret = secretField(driver);
  if (secret !== undefined) allowEcho(configUpdate, secret);
  const options = Object.fromEntries(
    Object.entries(configUpdate).filter(([key]) => key !== secret),
  );
  const schema = configSchema(driver);
  if (Object.keys(options).some((key) => !Object.hasOwn(schema.fields, key)))
    throw new CredentialSettingsError({ code: "protected_field" });
  const decoded = Schema.decodeSync(schema)(options, { onExcessProperty: "error" });
  const saved = previous.config;
  if (saved !== undefined && !isRecord(saved))
    throw new CredentialSettingsError({ code: "protected_field" });
  return { ...previous, ...envelope, config: { ...saved, ...decoded } };
}

function updateGenerator(update: Record<string, unknown>, previous: Record<string, unknown>) {
  allowEcho(update, "apiKey");
  if (
    previous.apiKey &&
    ((Object.hasOwn(update, "baseUrl") && update.baseUrl !== previous.baseUrl) ||
      (Object.hasOwn(update, "kind") && update.kind !== previous.kind))
  )
    throw new CredentialSettingsError({ code: "credential_in_use" });
  return { ...previous, ...update, apiKey: previous.apiKey ?? "" };
}

export function prepareProviderMap(
  key: "providerInstances" | "textGenerators",
  current: unknown,
  input: unknown,
  reset: boolean,
) {
  const previous = ownRecord(current);
  const isProvider = key === "providerInstances";
  const protectedEntry = (entry: Record<string, unknown>) =>
    isProvider ? protectedProvider(entry) : Boolean(entry.apiKey);
  if (reset)
    return Object.fromEntries(
      Object.entries(previous).flatMap(([id, value]) =>
        protectedEntry(ownRecord(value))
          ? isProvider
            ? [[id, value]]
            : []
          : isProvider
            ? []
            : [[id, null]],
      ),
    );
  // Provider patches replace the map. Text-generator patches merge each supplied row.
  const next = new Map(Object.entries(isProvider ? previous : {}));
  for (const [id, value] of Object.entries(ownRecord(input))) {
    const saved = field(previous, id);
    const entry = saved === undefined ? {} : ownRecord(saved);
    if (value === null) {
      if (protectedEntry(entry)) throw new CredentialSettingsError({ code: "credential_in_use" });
      if (isProvider) next.delete(id);
      else next.set(id, null);
      continue;
    }
    next.set(id, (isProvider ? updateProvider : updateGenerator)(ownRecord(value), entry));
  }
  return Object.fromEntries(next);
}

export function prepareDeviceHosts(
  key: "easDeviceHosts" | "simlockDeviceHosts",
  current: unknown,
  input: unknown,
) {
  const secret = key === "easDeviceHosts" ? "accessToken" : "agentToken";
  if (!Array.isArray(input) || !Array.isArray(current))
    throw new CredentialSettingsError({ code: "invalid_value" });
  const previous = new Map(
    current.map((value: unknown) => {
      const host = ownRecord(value);
      return [host.id, host] as const;
    }),
  );
  const next = input.map((value: unknown) => {
    const host = ownRecord(value);
    const saved = previous.get(host.id);
    previous.delete(host.id);
    allowEcho(host, secret);
    let gateway = {};
    if (key === "simlockDeviceHosts" && host.gatewayUrl !== undefined) {
      if (typeof host.gatewayUrl !== "string" || !URL.canParse(host.gatewayUrl)) {
        throw new CredentialSettingsError({ code: "invalid_value" });
      }
      const url = new URL(host.gatewayUrl);
      if (url.username || url.password || url.search || url.hash)
        throw new CredentialSettingsError({ code: "protected_field" });
      if (url.pathname !== "/") throw new CredentialSettingsError({ code: "invalid_value" });
      if (saved?.agentToken) {
        if (
          typeof saved.gatewayUrl !== "string" ||
          !URL.canParse(saved.gatewayUrl) ||
          url.origin !== new URL(saved.gatewayUrl).origin
        )
          throw new CredentialSettingsError({ code: "credential_in_use" });
        gateway = { gatewayUrl: saved.gatewayUrl };
      }
    }
    return { ...saved, ...host, ...gateway, [secret]: saved?.[secret] ?? "" };
  });
  return [...next, ...[...previous.values()].filter((host) => Boolean(host[secret]))];
}
