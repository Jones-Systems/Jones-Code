// Jones-owned: read-only auth by header (X-Jones-Task-Cache-Read-Token), keeping the secret out of
// URLs and OIDC audiences. Reads only: Vite+ sends custom headers on every request, uploads
// included, so `store` and `telemetry` ignore it and authorize through OIDC or a developer alone.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ProtocolBindings } from "../src/protocolTypes.ts";
import { developerIdentity } from "../src/developerAuth.ts";
import { readTokenHeader } from "./identity.ts";

const decodeKeys = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const namePattern = /^[a-z0-9-]{1,64}$/;
const digestPattern = /^[a-f0-9]{64}$/;

export const hasReadToken = (request: Request) => request.headers.has(readTokenHeader);

export async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function hasActiveScopeReader(
  request: Request,
  database: ProtocolBindings["INDEX"],
  scopeId: string,
) {
  const token = request.headers.get(readTokenHeader);
  if (token === null || token.length < 32 || token.length > 1024) return false;
  const digest = await sha256Hex(token);
  const { results } = await database
    .prepare(
      `SELECT id FROM jones_scope_reader_tokens
       WHERE scope_id = ? AND token_sha256 = ? AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > unixepoch())`,
    )
    .bind(scopeId, digest)
    .all<{ id: number }>();
  return results.length === 1;
}

/**
 * The reader named by the read-token header: `undefined` when the header is absent, `null`
 * when it is present but matches no reader. Every registered digest is compared, without an
 * early exit, so the response time does not reveal which entry matched.
 */
export const readTokenIdentity = Effect.fn("TaskCache.readTokenIdentity")(function* (
  request: Request,
  encodedReaderKeys: string | undefined,
) {
  const token = request.headers.get(readTokenHeader);
  if (token === null) return undefined;
  if (!encodedReaderKeys || token.length < 32 || token.length > 1024) return null;
  const keys = yield* decodeKeys(encodedReaderKeys).pipe(Effect.option);
  if (keys._tag === "None") return null;
  const actual = yield* Effect.promise(() => sha256Hex(token));
  let matched: string | null = null;
  for (const [name, expected] of Object.entries(keys.value)) {
    if (!namePattern.test(name) || !digestPattern.test(expected)) continue;
    let difference = 0;
    for (let index = 0; index < actual.length; index++)
      difference |= actual.charCodeAt(index) ^ expected.charCodeAt(index);
    if (difference === 0) matched = name;
  }
  return matched;
});

/**
 * Resolves the identity allowed to READ. A registered developer or a Basic reader credential
 * works exactly as before; with no Basic credentials at all, the read-token header is tried.
 * A rejected Basic credential is never rescued by the header, so conflicting credentials fail.
 */
export const readerIdentity = Effect.fn("TaskCache.readerIdentity")(function* (
  request: Request,
  developer: string | null | undefined,
  readerKeys: string | undefined,
) {
  if (typeof developer === "string") return developer;
  const basic = yield* developerIdentity(request, readerKeys);
  if (typeof basic === "string") return basic;
  if (developer !== undefined || basic !== undefined) return null;
  return (yield* readTokenIdentity(request, readerKeys)) ?? null;
});
