// oxlint-disable effecttsgo/node-builtin-import -- HMAC-SHA256 reader tickets with constant-time comparison.
import * as NodeCrypto from "node:crypto";
import {
  HistoryMirrorTicketClaims,
  type HistoryMirrorTicketClaims as Claims,
} from "@t3tools/contracts/jones/historyMirror";
import * as Schema from "effect/Schema";

const encodeClaims = Schema.encodeSync(Schema.fromJsonString(HistoryMirrorTicketClaims));
const decodeClaims = Schema.decodeUnknownOption(Schema.fromJsonString(HistoryMirrorTicketClaims));

export const KEY_BYTES = 32;

/** Secret-store names. Environment ids pass through `secretSafe` so none can leave the directory. */
const secretSafe = (value: string) =>
  value.replace(/[^A-Za-z0-9_-]/g, (char) => `.${char.charCodeAt(0).toString(16)}.`);
/** Source side: the key it signs one mirror session's reader tickets with. */
export const sourceKeyName = (mirrorSessionId: string) =>
  `jones-history-mirror-source-key-${secretSafe(mirrorSessionId)}`;
/** Source side: the incarnation a mirror compares to detect a reset or restore. */
export const SOURCE_EPOCH_NAME = "jones-history-mirror-source-epoch";
/** Mirror side: the key a source gave this mirror to verify tickets with. */
export const mirrorKeyName = (sourceEnvironmentId: string) =>
  `jones-history-mirror-key-${secretSafe(sourceEnvironmentId)}`;
/** Reader side: the cached ticket for one source and its mirror. */
export const readerTicketName = (sourceEnvironmentId: string) =>
  `jones-history-mirror-ticket-${secretSafe(sourceEnvironmentId)}`;

const mac = (key: Uint8Array, payload: string) =>
  NodeCrypto.createHmac("sha256", key).update(payload).digest("base64url");

export const signTicket = (key: Uint8Array, claims: Claims) => {
  const payload = Buffer.from(encodeClaims(claims), "utf8").toString("base64url");
  return `${payload}.${mac(key, payload)}`;
};

/** The ticket's claims when its signature holds under `key`; expiry is the caller's check. */
export const verifyTicket = (key: Uint8Array, ticket: string): Claims | null => {
  const parts = ticket.split(".");
  if (parts.length !== 2 || ticket.length > 8192) return null;
  const [payload, signature] = parts as [string, string];
  const expected = Buffer.from(mac(key, payload), "utf8");
  const given = Buffer.from(signature, "utf8");
  if (expected.length !== given.length || !NodeCrypto.timingSafeEqual(expected, given)) return null;
  const claims = decodeClaims(Buffer.from(payload, "base64url").toString("utf8"));
  return claims._tag === "Some" ? claims.value : null;
};

export const encodeKey = (key: Uint8Array) => Buffer.from(key).toString("base64url");
export const decodeKey = (key: string) => {
  const bytes = Buffer.from(key, "base64url");
  return bytes.length === KEY_BYTES ? new Uint8Array(bytes) : null;
};
