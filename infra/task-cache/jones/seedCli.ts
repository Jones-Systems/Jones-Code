// Jones-owned: CLI driver for seedScope.ts, run through scripts/seed-jones-scope.mjs. It verifies
// the D1 database by UUID and name through the Cloudflare API, then seeds and reads back the
// scope. The API token comes from CLOUDFLARE_API_TOKEN only (never argv) and is never printed.
import * as Identity from "./identity.ts";
import type { ExpansionProject } from "./projects.ts";
import { seedScopeReader } from "./seedScopeReader.ts";
import {
  endpointFromWorkerUrl,
  expectedScope,
  expectedProjectScope,
  expansionProject,
  insertStatement,
  renderSql,
  seedScope,
  SeedError,
  type Query,
  type Row,
} from "./seedScope.ts";

const accountPattern = /^[a-f0-9]{32}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface SeedOptions {
  readonly accountId: string;
  readonly databaseId: string;
  readonly databaseName: string;
  readonly endpoint: string;
  readonly dryRun: boolean;
  readonly printSql: boolean;
  readonly project?: ExpansionProject;
  readonly reader?: { readonly action: "add" | "revoke"; readonly keyId: string };
  readonly expiresAt?: number;
}

export const usage = `Usage: seed-jones-scope.mjs --database-id <uuid> (--worker-url <https://host> | --endpoint <https://host${Identity.endpointPath}>)
  [--account-id <32-hex>] [--database-name ${Identity.baseName}] [--dry-run] [--print-sql]

Registers the "${Identity.scopeId}" scope for ${Identity.repository.repository} in the cache index D1 database.
Needs CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID unless --account-id is given) in the environment.
--print-sql prints the guarded scope statement and makes no network call. --dry-run reads and verifies only.

Expansion scopes use --project <slug> in place of --endpoint or --worker-url.
Use --project <slug> --reader-add <key-id> [--expires-at <unix-seconds>] to add a reader.
Add requires JONES_SCOPE_READER_SHA256 and the deployed READER_KEYS JSON in the environment.
Use --project <slug> --reader-revoke <key-id> to revoke a reader.`;

export function parseArguments(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): SeedOptions {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const valueFlags = [
    "account-id",
    "database-id",
    "database-name",
    "endpoint",
    "worker-url",
    "project",
    "reader-add",
    "reader-revoke",
    "expires-at",
  ];
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!;
    const [name, inline] = argument.startsWith("--") ? argument.slice(2).split(/=(.*)/s) : [];
    if (name === undefined) throw new SeedError("input", "Unexpected positional argument.");
    if (name === "dry-run" || name === "print-sql") {
      if (inline !== undefined) throw new SeedError("input", `--${name} takes no value.`);
      flags.add(name);
    } else if (valueFlags.includes(name)) {
      const value = inline ?? argv[++index];
      if (value === undefined || value === "" || value.startsWith("--"))
        throw new SeedError("input", `--${name} needs a value.`);
      if (values.has(name)) throw new SeedError("input", `--${name} was given twice.`);
      values.set(name, value);
    } else throw new SeedError("input", "Unknown option. See --help.");
  }
  const endpoint = values.get("endpoint");
  const workerUrl = values.get("worker-url");
  const slug = values.get("project");
  if ([endpoint, workerUrl, slug].filter((value) => value !== undefined).length !== 1)
    throw new SeedError("input", "Give exactly one of --endpoint, --worker-url or --project.");
  const project = slug === undefined ? undefined : expansionProject(slug);
  const add = values.get("reader-add");
  const revoke = values.get("reader-revoke");
  const expiry = values.get("expires-at");
  if (
    (add && revoke) ||
    ((add || revoke) && (!project || flags.size > 0)) ||
    (expiry && (!add || !/^\d+$/.test(expiry)))
  )
    throw new SeedError(
      "input",
      "Use one reader action with --project and expiration only with --reader-add.",
    );
  const reader = add
    ? { action: "add" as const, keyId: add }
    : revoke
      ? { action: "revoke" as const, keyId: revoke }
      : undefined;
  const accountId = values.get("account-id") ?? env.CLOUDFLARE_ACCOUNT_ID ?? "";
  const databaseId = values.get("database-id") ?? "";
  if (!flags.has("print-sql")) {
    if (!accountPattern.test(accountId))
      throw new SeedError(
        "input",
        "A 32-character account ID is required (--account-id or CLOUDFLARE_ACCOUNT_ID).",
      );
    if (!uuidPattern.test(databaseId))
      throw new SeedError("input", "--database-id must be the index database's UUID.");
  }
  const resolvedEndpoint = project?.endpoint ?? endpoint ?? endpointFromWorkerUrl(workerUrl!);
  // Rejects a credentialed, trailing-slash or foreign-path endpoint before any network call.
  if (!project) expectedScope(resolvedEndpoint);
  return {
    accountId,
    databaseId,
    databaseName: values.get("database-name") ?? Identity.baseName,
    endpoint: resolvedEndpoint,
    dryRun: flags.has("dry-run"),
    printSql: flags.has("print-sql"),
    ...(project ? { project } : {}),
    ...(reader ? { reader } : {}),
    ...(expiry ? { expiresAt: Number(expiry) } : {}),
  };
}

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export function d1Client(options: {
  readonly accountId: string;
  readonly databaseId: string;
  readonly token: string;
  readonly fetch: Fetch;
}) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/d1/database/${options.databaseId}`;
  const call = async (path: string, init: RequestInit) => {
    let response: Response;
    try {
      response = await options.fetch(`${base}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${options.token}`, "Content-Type": "application/json" },
      });
    } catch {
      throw new SeedError("api", "The Cloudflare API request failed before a response arrived.");
    }
    const body = (await response.json().catch(() => undefined)) as
      | { success?: boolean; errors?: readonly { message?: unknown }[]; result?: unknown }
      | undefined;
    if (!response.ok || body?.success === false) {
      const detail = (body?.errors ?? []).map((error) => String(error.message)).join("; ");
      throw new SeedError(
        "api",
        `Cloudflare API ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`,
      );
    }
    return body?.result;
  };
  const query: Query = async (sql, params = []) => {
    const result = (await call("/query", {
      method: "POST",
      body: JSON.stringify({ sql, params: params.map(String) }),
    })) as readonly { success?: boolean; results?: readonly Row[] }[] | undefined;
    const first = result?.[0];
    if (!first || first.success === false)
      throw new SeedError("database", "The D1 query did not succeed.");
    return first.results ?? [];
  };
  const describe = async () =>
    (await call("", { method: "GET" })) as { uuid?: string; name?: string } | undefined;
  return { query, describe };
}

export interface Io {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

export async function run(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl: Fetch,
  io: Io,
): Promise<number> {
  try {
    if (argv.includes("--help") || argv.includes("-h")) {
      io.out(`${usage}\n`);
      return 0;
    }
    const options = parseArguments(argv, env);
    if (options.printSql) {
      const scope = options.project
        ? expectedProjectScope(options.project)
        : expectedScope(options.endpoint);
      io.out(`${renderSql(insertStatement(scope, options.project))};\n`);
      return 0;
    }
    const token = env.CLOUDFLARE_API_TOKEN;
    if (!token)
      throw new SeedError("input", "CLOUDFLARE_API_TOKEN is required in the environment.");
    const client = d1Client({ ...options, token, fetch: fetchImpl });
    // The UUID alone could name the savings database or another account's index; the name
    // must also match before anything is written.
    const database = await client.describe();
    if (database?.uuid !== options.databaseId || database.name !== options.databaseName)
      throw new SeedError(
        "database",
        `Database ${options.databaseId} is named ${JSON.stringify(database?.name)}, expected ${JSON.stringify(options.databaseName)}.`,
      );
    if (options.project && options.reader) {
      await seedScopeReader({
        query: client.query,
        project: options.project,
        keyId: options.reader.keyId,
        change:
          options.reader.action === "revoke"
            ? { action: "revoke" }
            : {
                action: "add",
                digest: env.JONES_SCOPE_READER_SHA256 ?? "",
                legacyReaderKeys: env.READER_KEYS ?? "",
                expiresAt: options.expiresAt ?? null,
              },
      });
      io.out(
        `${JSON.stringify({ action: options.reader.action, project: options.project.slug, keyId: options.reader.keyId })}\n`,
      );
      return 0;
    }
    const report = await seedScope({
      query: client.query,
      endpoint: options.endpoint,
      dryRun: options.dryRun,
      ...(options.project ? { project: options.project } : {}),
    });
    io.out(
      `${JSON.stringify(
        {
          action: report.action,
          database: { id: options.databaseId, name: options.databaseName },
          endpoint: options.endpoint,
          scope: report.scope,
          deployment: report.deployment,
          warnings: report.warnings,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  } catch (error) {
    if (error instanceof SeedError) {
      io.err(`seed-jones-scope: ${error.kind}: ${error.message}\n`);
      return error.kind === "input" ? 2 : 1;
    }
    io.err("seed-jones-scope: unexpected failure.\n");
    return 1;
  }
}
