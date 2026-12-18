// Jones-owned: idempotent registration of the Jones namespace in the index D1 database, run after
// migrations. A missing row is inserted by one guarded statement, a matching row is a no-op and a
// drifted row is rejected, never rewritten. INSERT OR REPLACE would reset the policy version,
// counters, quotas and disabled switches, so it is never used. Both rows are read back and checked.
import { isCleanEndpoint } from "./clientEndpoint.ts";
import * as Identity from "./identity.ts";
import { findProject, type ExpansionProject } from "./projects.ts";

// oxlint-disable-next-line effecttsgo/extends-native-error -- the seed CLI runs on a bare Node without Effect.
export class SeedError extends Error {
  override readonly name = "SeedError";
  readonly kind: "input" | "database" | "schema" | "drift" | "verification" | "api";
  constructor(kind: SeedError["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface ExpectedScope {
  readonly scope_id: string;
  readonly endpoint: string;
  readonly repository: string;
  readonly repository_id: string;
  readonly repository_owner_id: string;
  readonly branch: string;
  readonly pull_requests: 0;
}

export type Row = Readonly<Record<string, unknown>>;
export type Query = (sql: string, params?: readonly unknown[]) => Promise<readonly Row[]>;
export type Statement = { readonly sql: string; readonly params: readonly unknown[] };

/** `https://<worker-host>/projects/t3code` from a deployed Worker URL (the stack's `url` output). */
export function endpointFromWorkerUrl(workerUrl: string) {
  let url: URL;
  try {
    url = new URL(workerUrl);
  } catch {
    throw new SeedError("input", "The Worker URL is not a valid URL.");
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname.replace(/\/$/, "") !== ""
  )
    throw new SeedError(
      "input",
      "The Worker URL must be a bare origin without credentials or path.",
    );
  return `${url.origin}${Identity.endpointPath}`;
}

export function expectedScope(endpoint: string): ExpectedScope {
  if (!isCleanEndpoint(endpoint))
    throw new SeedError(
      "input",
      `The endpoint must be https://<worker-host>${Identity.endpointPath} with no credentials, query, fragment or trailing slash.`,
    );
  return {
    scope_id: Identity.scopeId,
    endpoint,
    repository: Identity.repository.repository,
    repository_id: Identity.repository.repositoryId,
    repository_owner_id: Identity.repository.repositoryOwnerId,
    branch: Identity.repository.branch,
    pull_requests: 0,
  };
}

export function expansionProject(slug: string): ExpansionProject {
  const project = findProject(slug);
  if (!project || project.legacy)
    throw new SeedError("input", "Choose an allowlisted expansion project.");
  return project;
}

export function expectedProjectScope(project: ExpansionProject): ExpectedScope {
  return {
    scope_id: project.slug,
    endpoint: project.endpoint,
    repository: project.repository,
    repository_id: String(project.repositoryId),
    repository_owner_id: String(project.repositoryOwnerId),
    branch: project.branch,
    pull_requests: 0,
  };
}

const identityFields = [
  "endpoint",
  "repository",
  "repository_id",
  "repository_owner_id",
  "branch",
  "pull_requests",
] as const;

/** Identity fields in which the stored row differs from the expected one. */
export function scopeDrift(row: Row, expected: ExpectedScope) {
  return identityFields.filter((field) =>
    field === "pull_requests"
      ? Number(row[field]) !== expected[field]
      : row[field] !== expected[field],
  );
}

export const readScopesSql = `SELECT scope_id, endpoint, repository, repository_id, repository_owner_id, branch,
  pull_requests, enabled, writes_enabled, policy_version, retention_seconds, byte_limit, entry_limit,
  association_limit, entries_per_key, charged_bytes, entry_count, association_count
  FROM scopes WHERE scope_id = ? OR endpoint = ? ORDER BY scope_id`;

export const readDeploymentSql = `SELECT id, enabled, writes_enabled, byte_limit, entry_limit, association_limit,
  retention_high_water_seconds, charged_bytes, entry_count, association_count FROM deployment ORDER BY id`;

export const readSchemaSql = `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('scopes', 'deployment')`;

/**
 * The only write. A single guarded statement: it inserts nothing when the scope id or endpoint
 * is already registered, so it is safe to retry and safe against a concurrent run.
 */
export function insertStatement(expected: ExpectedScope, project?: ExpansionProject): Statement {
  const limits = project ? [project.entriesPerKey, project.byteLimit] : [];
  const columns = project ? ", entries_per_key, byte_limit" : "";
  const placeholders = project ? ", ?, ?" : "";
  return {
    sql: `INSERT INTO scopes (scope_id, endpoint, repository, repository_id, repository_owner_id, branch, pull_requests${columns})
SELECT ?, ?, ?, ?, ?, ?, 0${placeholders}
WHERE NOT EXISTS (SELECT 1 FROM scopes WHERE scope_id = ? OR endpoint = ?)`,
    params: [
      expected.scope_id,
      expected.endpoint,
      expected.repository,
      expected.repository_id,
      expected.repository_owner_id,
      expected.branch,
      ...limits,
      expected.scope_id,
      expected.endpoint,
    ],
  };
}

/** The statement with its parameters inlined, for review or `wrangler d1 execute --command`. */
export function renderSql({ sql, params }: Statement) {
  let index = 0;
  return sql.replace(/\?/g, () => `'${String(params[index++]).replaceAll("'", "''")}'`);
}

async function verifySchema(query: Query) {
  const tables = new Map((await query(readSchemaSql)).map((row) => [row.name, String(row.sql)]));
  const scopes = tables.get("scopes");
  if (!scopes || !tables.has("deployment"))
    throw new SeedError(
      "schema",
      "This database has no scopes/deployment tables. It is not the cache index database, or its migrations have not run.",
    );
  for (const column of ["pull_requests", "entries_per_key"])
    if (!scopes.includes(column))
      throw new SeedError(
        "schema",
        `The scopes table lacks ${column}: migrations 0002 and 0003 have not been applied.`,
      );
}

async function readState(query: Query, expected: ExpectedScope) {
  const scopes = await query(readScopesSql, [expected.scope_id, expected.endpoint]);
  const deployment = await query(readDeploymentSql);
  return { scopes, deployment };
}

export interface SeedReport {
  readonly action: "inserted" | "unchanged" | "would-insert";
  readonly scope: Row | undefined;
  readonly deployment: Row;
  readonly warnings: readonly string[];
}

export async function seedScope(options: {
  readonly query: Query;
  readonly endpoint: string;
  readonly dryRun?: boolean;
  readonly project?: ExpansionProject;
}): Promise<SeedReport> {
  const { query } = options;
  const expected = options.project
    ? expectedProjectScope(options.project)
    : expectedScope(options.endpoint);
  if (options.endpoint !== expected.endpoint)
    throw new SeedError("input", "The endpoint must match the project's catalog endpoint.");

  await verifySchema(query);
  if (
    options.project &&
    !(
      await query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'jones_scope_reader_tokens'",
      )
    ).length
  )
    throw new SeedError("schema", "The Jones index migration 0004 must be applied first.");

  const before = await readState(query, expected);
  const deployment = before.deployment;
  if (deployment.length !== 1 || Number(deployment[0]?.id) !== 1)
    throw new SeedError(
      "verification",
      "The deployment table must hold exactly one row with id 1.",
    );

  const foreign = before.scopes.filter((row) => row.scope_id !== expected.scope_id);
  if (foreign.length > 0)
    throw new SeedError(
      "drift",
      `The endpoint is already registered to scope ${JSON.stringify(foreign[0]?.scope_id)}. Refusing to touch it.`,
    );
  const existing = before.scopes[0];
  if (existing) {
    const drift = scopeDrift(existing, expected);
    if (drift.length > 0)
      throw new SeedError(
        "drift",
        `Scope ${expected.scope_id} differs from the Jones identity in: ${drift
          .map(
            (field) =>
              `${field} (stored ${JSON.stringify(existing[field])}, expected ${JSON.stringify(expected[field])})`,
          )
          .join(", ")}. Nothing was changed; resolve it deliberately.`,
      );
  }

  let action: SeedReport["action"] = existing ? "unchanged" : "would-insert";
  if (!existing && !options.dryRun) {
    const { sql, params } = insertStatement(expected, options.project);
    await query(sql, params);
    action = "inserted";
  }
  if (options.dryRun && !existing)
    return { action, scope: undefined, deployment: deployment[0]!, warnings: [] };

  // Read both rows back: this is the verification, not an assumption that the insert took.
  const after = await readState(query, expected);
  const scope = after.scopes.find((row) => row.scope_id === expected.scope_id);
  if (after.scopes.length !== 1 || !scope || scopeDrift(scope, expected).length > 0)
    throw new SeedError("verification", "The scope row did not verify after seeding.");
  if (after.deployment.length !== 1 || Number(after.deployment[0]?.id) !== 1)
    throw new SeedError("verification", "The deployment row did not verify after seeding.");
  if (
    action === "inserted" &&
    (Number(scope.policy_version) !== 1 ||
      Number(scope.charged_bytes) !== 0 ||
      Number(scope.entry_count) !== 0 ||
      Number(scope.association_count) !== 0)
  )
    throw new SeedError(
      "verification",
      "A newly seeded scope must start at policy version 1 with zero counters.",
    );

  const warnings: string[] = [];
  if (Number(scope.enabled) !== 1) warnings.push("The scope is disabled (scopes.enabled = 0).");
  if (Number(scope.writes_enabled) !== 1)
    warnings.push("Writes are disabled for the scope (scopes.writes_enabled = 0).");
  const deploymentRow = after.deployment[0]!;
  if (Number(deploymentRow.enabled) !== 1)
    warnings.push("The deployment is disabled (deployment.enabled = 0).");
  if (Number(deploymentRow.writes_enabled) !== 1)
    warnings.push("Writes are disabled for the deployment (deployment.writes_enabled = 0).");
  return { action, scope, deployment: deploymentRow, warnings };
}
