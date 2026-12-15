// Jones-owned: explicit credential registries for the Jones deployment. READER_KEYS and
// DEVELOPER_KEYS come from the deployment environment only. There is no fallback to
// ~/.config/t3-task-cache/*, and an empty DEVELOPER_KEYS ({}) is the supported OIDC-only
// production setting.
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { DeploymentProfileError, profileError } from "./deploymentProfile.ts";
import * as Identity from "./identity.ts";
import { parseWriterWorkflowRefs, workflowRefsKey } from "./writerPolicy.ts";

export const readerKeysKey = "READER_KEYS";
export const developerKeysKey = "DEVELOPER_KEYS";

const namePattern = /^[a-z0-9-]{1,64}$/;
const digestPattern = /^[a-f0-9]{64}$/;

/** Parses `{ "<name>": "<lowercase SHA-256 hex of the token>" }`. */
export function parseKeyRegistry(label: string, raw: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw profileError(`${label} must be a JSON object.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw profileError(`${label} must be a JSON object.`);
  const registry: Record<string, string> = Object.create(null);
  for (const [name, digest] of Object.entries(parsed)) {
    if (!namePattern.test(name))
      throw profileError(`${label} has an invalid name: ${JSON.stringify(name)}.`);
    if (typeof digest !== "string" || !digestPattern.test(digest))
      throw profileError(
        `${label} entry "${name}" must be the lowercase SHA-256 hex digest of its token.`,
      );
    registry[name] = digest;
  }
  return registry;
}

export function validateCredentialRegistries(input: {
  readonly readerKeys: string;
  readonly developerKeys: string;
}) {
  const readers = parseKeyRegistry(readerKeysKey, input.readerKeys);
  const developers = parseKeyRegistry(developerKeysKey, input.developerKeys);
  if (!Object.hasOwn(readers, Identity.ciReaderName))
    throw profileError(`${readerKeysKey} must contain "${Identity.ciReaderName}".`);
  if (Object.hasOwn(developers, Identity.ciReaderName))
    throw profileError(
      `${developerKeysKey} must not contain the read-only "${Identity.ciReaderName}" identity.`,
    );
  // A token that is both a reader and a writer would let the read credential upload artifacts.
  const writerDigests = new Set(Object.values(developers));
  for (const [name, digest] of Object.entries(readers)) {
    if (Object.hasOwn(developers, name) || writerDigests.has(digest))
      throw profileError(`Reader "${name}" must not share a name or credential with a developer.`);
  }
  return { readers, developers };
}

const isProfileError = Schema.is(DeploymentProfileError);

const required = (key: string, value: Option.Option<string>) =>
  Effect.fromOption(value).pipe(
    Effect.mapError(() =>
      profileError(`${key} is required for the Jones deployment. It has no local-file fallback.`),
    ),
  );

/** Fails the deployment before any Cloudflare call when Jones credentials are missing or malformed. */
export const credentialSecrets = ConfigProvider.layerAdd(
  Effect.gen(function* () {
    const readerKeys = yield* required(
      readerKeysKey,
      Option.map(yield* Config.Redacted(readerKeysKey).pipe(Config.option), Redacted.value),
    );
    const developerKeys = yield* required(
      developerKeysKey,
      Option.map(yield* Config.Redacted(developerKeysKey).pipe(Config.option), Redacted.value),
    );
    const workflowRefs = yield* required(
      workflowRefsKey,
      yield* Config.String(workflowRefsKey).pipe(Config.option),
    );
    yield* Effect.try({
      try: () => {
        validateCredentialRegistries({ readerKeys, developerKeys });
        parseWriterWorkflowRefs(workflowRefs);
      },
      catch: (error) =>
        isProfileError(error) ? error : profileError("Invalid Jones deployment credentials."),
    });
    // Validation only: the existing environment values stay authoritative.
    return ConfigProvider.fromUnknown({});
  }),
);
