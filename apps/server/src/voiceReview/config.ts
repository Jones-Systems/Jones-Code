import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous configuration parsing requires native absolute-path validation before credential access.
import * as NodePath from "node:path";

export interface VoiceReviewConfig {
  readonly broker_url: string;
  readonly reviewer_token_file: string;
  readonly source_id: string;
}

export const voiceReviewConfigFromEnv = (env: NodeJS.ProcessEnv): VoiceReviewConfig | null => {
  try {
    const rawUrl = env.T3CODE_VOICE_REVIEW_BROKER_URL;
    const tokenFile = env.T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE;
    const sourceId = env.T3CODE_VOICE_REVIEW_SOURCE_ID;
    if (!rawUrl || !tokenFile || !sourceId || !NodePath.isAbsolute(tokenFile)) return null;
    if (sourceId.trim() !== sourceId || sourceId.includes("*") || sourceId.length > 256)
      return null;
    const url = new URL(rawUrl);
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))
    )
      return null;
    return {
      broker_url: url.origin,
      reviewer_token_file: tokenFile,
      source_id: sourceId,
    };
  } catch {
    return null;
  }
};

/**
 * Retired allowlist variables. Access now comes from the session's scopes, so these are ignored.
 * Names only: their values are never read.
 */
const IGNORED_LEGACY_VOICE_REVIEW_VARIABLES = [
  "T3CODE_VOICE_REVIEW_ALLOWED_SESSION_IDS",
  "T3CODE_VOICE_REVIEW_ALLOWED_DPOP_IDENTITIES",
] as const;

/** The retired voice review variables present in `env`, by name. */
export const ignoredLegacyVoiceReviewVariables = (env: NodeJS.ProcessEnv): readonly string[] =>
  IGNORED_LEGACY_VOICE_REVIEW_VARIABLES.filter((name) => Object.hasOwn(env, name));

const NativeBindingName = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(256),
  Schema.isPattern(/^[^\s*\u0000-\u001f\u007f]+$/),
);
export const VoiceReviewNativeBinding = Schema.Record(Schema.String, Schema.Unknown)
  .check(
    Schema.isPropertyNames(
      Schema.Literals(["registry_host", "registry_environment", "native_environment_id"]),
    ),
  )
  .pipe(
    Schema.decodeTo(
      Schema.Struct({
        registry_host: NativeBindingName,
        registry_environment: NativeBindingName,
        native_environment_id: Schema.String.check(
          Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
        ),
      }),
    ),
  );
export type VoiceReviewNativeBinding = typeof VoiceReviewNativeBinding.Type;

const compiledDecodeUnknownSync1 = Schema.decodeUnknownSync(VoiceReviewNativeBinding);

export const voiceReviewNativeBindingFromEnv = (
  env: NodeJS.ProcessEnv,
): VoiceReviewNativeBinding | null => {
  try {
    const raw = env.T3CODE_VOICE_REVIEW_NATIVE_BINDING;
    if (raw === undefined || raw.length > 4096) return null;
    return compiledDecodeUnknownSync1(JSON.parse(raw));
  } catch {
    return null;
  }
};
