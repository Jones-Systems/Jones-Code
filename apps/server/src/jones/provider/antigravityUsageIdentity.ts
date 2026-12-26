import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export type AntigravityUsageIdentityScope = Pick<
  AntigravitySettings,
  "authMethod" | "gcpProject" | "gcpLocation"
>;

const decodeToken = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id_token: Schema.optional(Schema.Unknown),
      id_token_email: Schema.optional(Schema.Unknown),
    }),
  ),
);
const decodeHeader = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ alg: Schema.String })),
);
const decodeClaims = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      iss: Schema.String,
      sub: Schema.String,
      hd: Schema.optional(Schema.String),
    }),
  ),
);
const encodeIdentity = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.String,
      Schema.Array(Schema.NullOr(Schema.String)),
      Schema.Array(Schema.String),
    ]),
  ),
);
const googleIssuer = "https://accounts.google.com";
const jwtSegment = /^[A-Za-z0-9_-]+$/;
const emailAddress = /^[^\s@]+@[^\s@]+$/;
const fingerprintPrefix = "antigravity:v1:";

function googleSubject(token: unknown) {
  if (typeof token !== "string" || token.length > 16_384) return undefined;
  const [header, payload, signature, ...extra] = token.split(".");
  if (
    !header ||
    !payload ||
    !signature ||
    extra.length > 0 ||
    ![header, payload, signature].every((part) => jwtSegment.test(part))
  )
    return undefined;
  const decodedHeader = Result.getOrUndefined(Base64Url.decodeString(header));
  const alg = Option.getOrUndefined(decodeHeader(decodedHeader))?.alg;
  if (alg !== "RS256") return undefined;
  const payloadJson = Result.getOrUndefined(Base64Url.decodeString(payload));
  const claims = Option.getOrUndefined(decodeClaims(payloadJson));
  if (
    !claims ||
    (claims.iss !== googleIssuer && claims.iss !== "accounts.google.com") ||
    !claims.sub.trim() ||
    claims.sub !== claims.sub.trim()
  )
    return undefined;
  return { sub: claims.sub, domain: claims.hd?.trim().toLowerCase() || null };
}

/** Uses identity recorded by the provider's successful sign-in in its own credential file. */
export const antigravityUsageFingerprint = Effect.fn("AntigravityUsage.fingerprint")(function* (
  snapshot: string,
  scope: AntigravityUsageIdentityScope,
) {
  const { authMethod } = scope;
  if (authMethod !== "oauth-personal" && authMethod !== "oauth-business") return undefined;
  const project = scope.gcpProject.trim();
  const location = scope.gcpLocation.trim();
  if (authMethod === "oauth-business" && (!project || !location)) return undefined;
  const token = Option.getOrUndefined(decodeToken(snapshot));
  if (!token) return undefined;
  // The CLI owns OIDC verification. Decode only the Google subject claims persisted by that login.
  const subject = googleSubject(token.id_token);
  const email =
    typeof token.id_token_email === "string" ? token.id_token_email.trim().toLowerCase() : "";
  const identity = subject
    ? ["subject", googleIssuer, subject.sub]
    : emailAddress.test(email)
      ? ["email", email]
      : undefined;
  if (!identity) return undefined;

  const quotaScope =
    authMethod === "oauth-business" ? [project, location, subject?.domain ?? null] : [];
  const canonical = encodeIdentity([authMethod, quotaScope, identity]);
  const digest = yield* Digest.Digest;
  const hashed = yield* digest
    .digest(
      Digest.sha256,
      new TextEncoder().encode(`jones-code:antigravity-usage:v1\0${canonical}`),
    )
    .pipe(Effect.orDie);
  return `${fingerprintPrefix}${Hex.encode(hashed)}`;
});

/** Keep a whole observation, including its identity and sampling clock. */
export function resolveAntigravityUsageObservation(
  previous: ServerProviderUsageLimits | undefined,
  probed: ServerProviderUsageLimits,
): ServerProviderUsageLimits {
  if (
    previous &&
    !previous.unavailable &&
    probed.credentialFingerprint &&
    probed.credentialFingerprint === previous.credentialFingerprint &&
    (probed.unavailable?.reason === "probeFailed" ||
      (!probed.unavailable && Date.parse(previous.checkedAt) > Date.parse(probed.checkedAt)))
  ) {
    return previous;
  }
  return probed;
}
