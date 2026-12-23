import { ciReaderName } from "./identity.ts";
import type { ExpansionProject } from "./projects.ts";
import { expectedProjectScope, SeedError, type Query } from "./seedScope.ts";

const keyPattern = /^[a-z0-9-]{1,64}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const scopeIdentity = `scope_id = ? AND endpoint = ? AND repository = ? AND repository_id = ?
  AND repository_owner_id = ? AND branch = ? AND pull_requests = 0`;

type Change =
  | {
      readonly action: "add";
      readonly digest: string;
      readonly legacyReaderKeys: string;
      readonly expiresAt: number | null;
    }
  | { readonly action: "revoke" };

function validateDigest(digest: string, encodedReaderKeys: string) {
  if (!digestPattern.test(digest))
    throw new SeedError("input", "Supply a lowercase SHA-256 digest.");
  let registry: unknown;
  try {
    registry = JSON.parse(encodedReaderKeys);
  } catch {
    throw new SeedError("input", "Supply the deployed READER_KEYS registry.");
  }
  if (
    typeof registry !== "object" ||
    registry === null ||
    Array.isArray(registry) ||
    !Object.hasOwn(registry, ciReaderName) ||
    Object.entries(registry).some(
      ([key, value]) =>
        !keyPattern.test(key) || typeof value !== "string" || !digestPattern.test(value),
    )
  )
    throw new SeedError("input", "Supply the complete, valid deployed READER_KEYS registry.");
  if (Object.values(registry).includes(digest))
    throw new SeedError("input", "That digest belongs to a legacy reader.");
}

/** Rotate by adding a fresh key, switching callers, and then revoking the previous key. */
export async function seedScopeReader(options: {
  readonly query: Query;
  readonly project: ExpansionProject;
  readonly keyId: string;
  readonly change: Change;
}): Promise<void> {
  const { keyId, change } = options;
  if (!keyPattern.test(keyId))
    throw new SeedError(
      "input",
      "Use 1 to 64 lowercase letters, digits or hyphens for the key ID.",
    );
  const scope = expectedProjectScope(options.project);
  const target = [
    scope.scope_id,
    scope.endpoint,
    scope.repository,
    scope.repository_id,
    scope.repository_owner_id,
    scope.branch,
  ];
  // Database errors may include statement parameters. Emit a fixed message instead.
  const query: Query = (sql, params) =>
    options.query(sql, params).catch(() => {
      throw new SeedError("database", "The scope reader operation failed.");
    });

  if (change.action === "revoke") {
    const rows = await query(
      `UPDATE jones_scope_reader_tokens SET revoked_at = COALESCE(revoked_at, unixepoch())
       WHERE key_id = ? AND scope_id IN (SELECT scope_id FROM scopes WHERE ${scopeIdentity})
       RETURNING id`,
      [keyId, ...target],
    );
    if (rows.length !== 1)
      throw new SeedError("drift", "No matching key exists in the expected project scope.");
    return;
  }

  const { digest, expiresAt } = change;
  validateDigest(digest, change.legacyReaderKeys);
  if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= 0))
    throw new SeedError("input", "Expiration must be a future Unix timestamp in seconds.");

  const expiration = expiresAt === null ? "" : String(expiresAt);
  const rows = await query(
    `INSERT INTO jones_scope_reader_tokens (scope_id, key_id, token_sha256, expires_at)
     SELECT scope_id, ?, ?, expiry FROM scopes
     CROSS JOIN (SELECT CAST(NULLIF(?, '') AS INTEGER) AS expiry)
     WHERE ${scopeIdentity} AND (expiry IS NULL OR expiry > unixepoch())
     ON CONFLICT DO NOTHING RETURNING id`,
    [keyId, digest, expiration, ...target],
  );
  if (rows.length === 1) return;

  // A retry can verify the original add. Revoked or expired keys and digests remain reserved.
  const existing = await query(
    `SELECT id FROM jones_scope_reader_tokens
     WHERE scope_id IN (SELECT scope_id FROM scopes WHERE ${scopeIdentity})
       AND key_id = ? AND token_sha256 = ? AND expires_at IS CAST(NULLIF(?, '') AS INTEGER)
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > unixepoch())`,
    [...target, keyId, digest, expiration],
  );
  if (existing.length !== 1)
    throw new SeedError(
      "drift",
      "The scope, key ID, digest or expiration conflicts with this add.",
    );
}
