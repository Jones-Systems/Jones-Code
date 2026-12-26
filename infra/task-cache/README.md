# Shared Vite Task cache

[Alchemy](https://alchemy.run) manages the `T3TaskCache` stack: the `t3-task-cache` Worker, its D1 index, private R2 bucket, rate limits, and cleanup schedule. The production stack adopts the existing resources and preserves their data and repository authorization policy. D1 and R2 have a retain removal policy.

The Worker uses Effect services for request handling, developer authentication, bounded concurrency, deadlines, and cleanup. The pinned [upstream protocol package](https://github.com/voidzero-dev/vite-plus-remote-cache-cloudflare/tree/5b06c2c10d84ea441735ba07c46f6d1b7cb2ff3b) supplies the experimental wire format, streaming upload, GitHub OIDC validation, and atomic D1 publication. Keeping that adapter preserves compatibility with existing cache entries.

Vite+ 1.3 includes an experimental remote client even though its TypeScript configuration and CLI help omit it. The native client reads `run.cache.remote.url`, `VP_REMOTE_CACHE_URL`, and `VP_REMOTE_CACHE`. An opt-in Node preload patches the Vite+ JavaScript entrypoint in memory and invokes an optional repository hook before and after the native task runner. The global executable and PATH are unchanged. Vite config loads saved credentials into its in-memory remote URL, and the hook selects the native cache mode and exports task summaries. Saved credentials are never exported into task environments. Normal dependency installs do not patch Vite+. The hook is installed only by explicit maintainer setup or our own CI; without credentials it does not collect or queue telemetry.

## Deploy

Install dependencies with `vp install`, then authenticate with Alchemy's Cloudflare profile. Alternatively, provide `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` through your environment. Alchemy stores deployment state remotely with `Cloudflare.state()`. Its secrets are sealed with the KMS key from [`infra/state-key`](../state-key/README.md), so deploying also needs AWS credentials for that key (`aws sso login`).

```sh
cd infra/task-cache
alchemy deploy --stage prod
```

The stack reads read-only credential digests from `~/.config/t3-task-cache/readers.json` (or `READER_KEYS`) and writer digests from `~/.config/t3-task-cache/writers.json` and supplies them as a redacted Worker secret. Preserve that file to administer existing writers. Deployment uses the `prod` stage and the existing endpoint in `.task-cache.json`. The upstream protocol is loaded only inside the Worker runtime and bundled by Alchemy, so deployment runs on Node without an extra TypeScript loader. An explicit `DEVELOPER_KEYS` environment variable overrides the local registry, including on deployment hosts without that file. Deployment fails when neither source exists, so a missing local file cannot silently revoke existing writers.

The production database’s `scopes` and `deployment` records control repository identity, push branch, quotas, and retention. `pull_requests` explicitly enables same-repository PR uploads targeting the configured `branch`; `writes_enabled` disables all artifact uploads, including those from maintainers. Telemetry accepts reports from other PR bases without granting artifact writes. Provisioning a separate cache requires its own repository policy; a new empty database does not grant uploads.

The CI read identity is named `ci-reader`. Its raw token belongs in the GitHub repository secret `T3_TASK_CACHE_READ_TOKEN`; `readers.json` maps that name to the token’s SHA-256 hex digest. To rotate it, replace that digest, deploy, then replace the GitHub secret. Keep the optional private `ci-reader.json` file as `{ "name": "ci-reader", "token": "…" }` for the smoke test to verify read-only restoration; without it, smoke uses the operator’s saved credential. Never commit these files. The read credential cannot upload artifacts or telemetry. Release jobs lack OIDC and their telemetry is not recorded.

## Jones deployment

`JONES_TASK_CACHE_PROFILE=jones` deploys a separate `JonesTaskCache` stack for `Jones-Systems/Jones-Code`: the `jones-task-cache` Worker, D1 databases and R2 buckets, with state in the Cloudflare state store `jones-task-cache-state`. It never shares names, state or credentials with the `T3TaskCache` stack, and unset variables leave the upstream deployment unchanged.

| Input                                           | Meaning                                                                                                                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | Required. The account ID pins the state store and resources to one account.                                                                                                                                                    |
| `READER_KEYS`                                   | Required. `{"ci-reader":"<sha256 hex of the read token>"}`.                                                                                                                                                                    |
| `DEVELOPER_KEYS`                                | Required. Supply the empty JSON object `{}`.                                                                                                                                                                                   |
| `ALLOWED_WRITER_WORKFLOW_REFS`                  | Required. Comma- or space-separated `Jones-Systems/Jones-Code/.github/workflows/<file>.yml@refs/heads/main`.                                                                                                                   |
| `AXIOM_TOKEN` or `AXIOM_API_KEY`                | Optional. Without one, or with `TASK_CACHE_DISABLE_AXIOM=1`, the Axiom provider, observability resources, dashboard output and Worker exporter are all omitted. D1 savings, cleanup schedules and `/telemetry` are unaffected. |

Jones deployments never read `~/.config/t3-task-cache`, and deployment fails before any Cloudflare call when a registry or the workflow list is missing or malformed. Jones resources are created rather than adopted, and migration `0003` drops the cache tables of whatever database it runs against. The D1 provider still treats an existing database with the same name as ours, so the first deployment must go through a plan that creates both D1 databases and both R2 buckets.

```sh
cd infra/task-cache
export JONES_TASK_CACHE_PROFILE=jones CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=…
export READER_KEYS='{"ci-reader":"…"}' DEVELOPER_KEYS='{}'
export ALLOWED_WRITER_WORKFLOW_REFS='Jones-Systems/Jones-Code/.github/workflows/ci.yml@refs/heads/main'
alchemy plan --stage prod
alchemy deploy --stage prod
node scripts/seed-jones-scope.mjs --database-id <index database UUID> --worker-url <deployed Worker URL>
```

The seed script registers the `t3code` scope with endpoint `https://<worker-host>/projects/t3code` (no trailing slash or credentials), repository `Jones-Systems/Jones-Code` (ID `1394424242`, owner `320115260`), branch `refs/heads/main` and `pull_requests = 0`. It checks the database name through the Cloudflare API, inserts only a missing row, leaves a matching row untouched, rejects any identity drift or foreign scope, and reads back both `scopes` and `deployment`. `--dry-run` only reads, and `--print-sql` prints the statement without a network call.

Clients read with the `X-Jones-Task-Cache-Read-Token` header (`VP_REMOTE_CACHE_HEADER_X_JONES_TASK_CACHE_READ_TOKEN`) and a clean endpoint, so the token stays out of the URL and OIDC audience. Artifact uploads and telemetry require GitHub OIDC with the exact clean endpoint as the audience. The scope must have writes enabled and pull requests disabled. The token must come from a `push` to `refs/heads/main` in the pinned repository, with an allowlisted `workflow_ref`.

## Expansion projects

The Jones Worker recognizes six additional projects from [the checked-in catalog](jones/projects.ts). Each uses an exact `https://jones-task-cache.jacejones1313.workers.dev/projects/<slug>` endpoint. An enabled D1 scope must match that endpoint, slug, repository and owner IDs, and branch with pull-request writes disabled. New scopes expose `fetch`, `store`, and `blob`. Each starts with one entry per cache key and a 256 MiB scope quota under the existing deployment-wide budget.

Expansion reads use the existing read-token header with a project-specific secret. D1 stores the SHA-256 digest, expiration and revocation state. Expansion writers use OIDC from a push to the catalog branch with the exact endpoint audience, repository visibility, and one of the catalog workflow refs. The vendored OIDC verifier takes an expected visibility and defaults to public for its existing callers. The `t3code` endpoint, Basic readers, `READER_KEYS`, `T3_TASK_CACHE_READ_TOKEN`, telemetry, native clients and rate-limit keys continue to use their existing configuration.

### Rollout and ledger verification

Use these steps during an authorized rollout against the existing Jones production index:

1. Confirm the bound production D1 index by account, name, and UUID. Read the active Alchemy migration ledger in that database. Current Alchemy uses `__alchemy_migrations` by default and honors a ledger name persisted by previous releases. Inspect the active ledger schema and compare its recorded names and any hashes against the original `0001_cache.sql`, `0002_pull_requests.sql`, and `0003_entries_per_key.sql`. For the Alchemy ledger shape, read `SELECT name, hash FROM __alchemy_migrations ORDER BY id`. Use the recorded filename history if inspecting an older ledger without hashes. Confirm the existing `entries_per_key` column and the `t3code` scope before proceeding.
2. Run the Jones Alchemy plan on the same stack and stage. Confirm the index keeps its existing UUID, the R2 bucket and Worker keep their bindings, and the only pending index migration is `0004_scope_reader_tokens.sql`. The Jones migration directory links to the original files at the same relative filenames and preserves their bytes. Stop if the ledger or plan cannot establish that `0001` through `0003` are already applied. Migration `0003` drops cache tables. Use the existing Alchemy ledger throughout the upgrade.
3. Apply the approved change through Alchemy. Read the index ledger back and confirm it has exactly one new migration record for `0004`. Verify the legacy scope and a known `t3code` cache hit with the current credential, then provision expansion scopes individually. The additive table also supports rolling the Worker back while preserving scope reader registrations for a subsequent rollout.
4. For each expansion, dry-run the seeder against the verified index UUID first. Seed the scope, add a dedicated reader, and verify an authenticated read and an OIDC write from the intended workflow. Check that another project's reader is denied before enabling routine use. The minute cleanup trigger shares one batch across all scopes, with a maximum of 19 D1 calls and 20 individual SQL statements per invocation.

Alchemy and the Cloudflare CLI use different ledger defaults. Check the active ledger before inspecting the planned migration set. [Cloudflare D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/)

### Manage expansion readers

Use the seed script with the verified index database UUID and the existing Cloudflare API credentials. Supply the complete deployed `READER_KEYS` digest registry and the new reader's lowercase SHA-256 digest in `JONES_SCOPE_READER_SHA256` for an add. The script receives only the digest, verifies the database name and UUID, and rejects collisions with the legacy registry or any existing scope reader. Generate each reader secret independently with a cryptographically secure generator and keep the raw value in the caller's secret manager.

```sh
node infra/task-cache/scripts/seed-jones-scope.mjs --database-id <uuid> --project codex-v3 --dry-run
node infra/task-cache/scripts/seed-jones-scope.mjs --database-id <uuid> --project codex-v3
node infra/task-cache/scripts/seed-jones-scope.mjs --database-id <uuid> --project codex-v3 --reader-add ci-v2
node infra/task-cache/scripts/seed-jones-scope.mjs --database-id <uuid> --project codex-v3 --reader-revoke ci-v1
```

During rotation, add a new key ID and digest, switch callers and verify the replacement while the previous key remains valid, then revoke the old key. An optional `--expires-at <unix-seconds>` expires a reader at the specified time. Revoked and expired digests stay reserved.

## Add a contributor or machine

```sh
node infra/task-cache/scripts/manage.ts add-writer maria
```

This updates the local writer registry and writes `~/.config/t3-task-cache/maria.json`. Run `alchemy deploy --stage prod` from `infra/task-cache` to apply the registry, then transfer that file through a private channel. The recipient runs:

```sh
bash infra/task-cache/install.sh
```

The installer prompts for the endpoint, developer name, and token (hidden), verifies authentication with an empty telemetry report, and saves credentials with mode `0600`. It installs the hook and credentials once in the home directory and enables the preload through `NODE_OPTIONS` in shell startup files. Open a fresh shell after setup. New worktrees and dependency reinstalls automatically use the same hook; no checkout or executable is modified. Existing long-running agents need to restart or inherit the updated environment. Rerunning setup updates the shared hook and restores matching backups from the old on-disk patch.

Uninstall with `bash infra/task-cache/install.sh --uninstall`, then restart existing shells and agents. This removes shell integration, saved client credentials, and queued telemetry. A no-op preload remains for already-running shells that still inherit its path; no cache code runs through it. Administrative writer digests and issued credential files are preserved.

Explicit environment settings take precedence: `VP_REMOTE_CACHE_URL` may contain the URL-encoded developer name and token as HTTP Basic credentials, and `VP_REMOTE_CACHE=read-write` enables uploads. These can be supplied by a secret manager instead of saved credentials. Do not put credentials in shell command history or commit them. Use separate writer names for separate people. Repeating `add-writer` rotates the token; `revoke-writer <name>` removes it. Deploy again to apply either change.

Our repository’s CI explicitly installs the Vite+ hook. Same-repository PRs targeting `main` and default-branch push jobs read and write. PRs targeting other branches read only; fork PRs receive no cache credentials and instead restore the latest test results saved by `main` in the GitHub Actions cache via `.github/actions/fork-test-results`. All artifact reads require authentication, including downloads by blob ID. Trusted maintainers automatically upload artifacts that other authenticated maintainers and CI consume. Deployment credentials are never needed on contributor machines or CI runners.

## Verify

```sh
node infra/task-cache/scripts/smoke.ts
vp run --filter @t3tools/task-cache test
vp run check
```

The smoke check uploads a unique fixture, restores its output into a cold second directory, changes its input, and confirms recomputation. It also checks that anonymous reads and uploads are rejected. Cacheable commands must run through `vp run`; direct `vp test` or `vp check` invocations do not use this cache.

## Native clients

`/projects/t3code/native-clients/<platform>/<variant>/<fingerprint>` stores simulator and emulator development clients for `scripts/mobile-native-client.ts` in a separate `-native-clients` R2 bucket with 30-day retention. `apps/mobile` clients are keyed by the Expo fingerprint under `development[-<abi>]`, `apps/mobile-nitro` clients by `apps/mobile-nitro/scripts/native-fingerprint.ts` under `nitro-development[-<abi>]`. Unlike Vite Task entries, both fingerprints are portable, so a client built on any Mac or Linux machine serves every other one. The `Mobile Dev Client` workflow builds them on Blacksmith and uploads as the writer `ci-native-clients` (`node infra/task-cache/scripts/manage.ts add-writer ci-native-clients`, deploy, then put the token from the file it writes in the repository secret `T3_NATIVE_CLIENT_WRITE_TOKEN`); without that secret the workflow builds nothing. Readers download; writers upload through R2 multipart in 64 MB parts, because Workers cap request bodies. The uploader's bundle digest is stored as object metadata and checked by the client before it installs anything.

## Current limits

- Vite Task separates operating systems and CPU architectures. macOS results do not satisfy Linux CI; Linux developer machines can populate compatible CI results.
- Each execution key keeps its most recent results (eight in our deployment, the scope's `entries_per_key`), and a fetch returns them all as candidates. Older results are retired, so many competing source versions can still evict each other. Inputs are validated before reuse, so this causes misses rather than stale hits. Merging to main does not promote or reset the cache.
- A local hit makes no remote request and is not uploaded retroactively. Clear only an isolated worktree's task cache when testing uploads of an already-cached task.
- Production retains results for seven days within a 64 GB budget. Remote errors fall back to execution. `VP_REMOTE_CACHE=off vp run ...` disables the remote tier for one invocation.

## Savings and tracing

Alchemy also owns the `t3-task-cache-traces` Axiom dataset, its ingest-only Worker token, a savings dashboard, and a separate retained D1 database for lifetime counters. Deployment needs an Axiom Alchemy profile or `AXIOM_TOKEN`/`AXIOM_ORG_ID` as well as Cloudflare credentials. Contributor machines never receive the Axiom token.

Both `vp run` and its `vpr` shortcut invoke the hook. The hook observes Vite+'s atomic `last-summary.json` files, including nested runs. It reports package/task names, confirmed local and remote hits, avoided task runtime, developer identity, host, OS/architecture, and CI run ID. For executed tasks it adds why the lookup missed as one category (cold, directory entries, file content, config/environment, remote failure by HTTP status class, or unknown) and whether the upload failed. Vite+ names only the first difference it finds. It does not send commands, arguments, source paths, environment variables, error messages, or task output. Developer identity comes from the authenticated cache writer; CI uses GitHub's verified OIDC actor. Same-repository PRs may upload artifacts as well as telemetry. Fork jobs do not install the hook or report telemetry.

Reports spool locally and retry on subsequent commands. The completion hook queues the final summary, including failed runs. Local runs start a detached, short-lived Node process; CI awaits its bounded flush before the runner can terminate it. Collection or export failures never change the task exit status. No background service is installed. Queues retain at most 2,000 reports, each sent with a three-second timeout and a 15-second budget per flush. Stable report IDs and transactional D1 receipts prevent duplicate lifetime increments. Receipts expire after 31 days; accepted reports must be less than 30 days old. Lifetime totals survive raw trace expiration and are re-exported hourly, including inactive developers and hosts. Collection starts when the hook is installed; existing cache history is not backfilled.

**Saved time means historical task execution time avoided.** It is useful as a compute proxy, but it is not measured CPU time, money saved, or elapsed developer waiting time. Parallel tasks can overlap, and cache lookup/restore overhead is not subtracted. Failed restores contribute no savings. Older Vite+ versions omit the hit source; their confirmed savings are counted under an explicit unspecified tier. Native summary collection is best-effort: interrupted runs or summaries overwritten before observation can be missing. The experimental Vite+ summary schema is tested here and must be checked when upgrading Vite+.

Host labels use `~/.agents/MACHINE` when present, otherwise the hostname. GitHub-hosted runners use their runner OS/architecture class to avoid a new lifetime series for every ephemeral VM. Set `T3_TASK_CACHE_HOST` to override the label, or `T3_TASK_CACHE_TELEMETRY=off` to opt out while retaining remote caching. Re-run the installer to update an existing machine's hook.

Writer administration requires the complete private registry on the administering machine. Copy that registry securely from its administrator before adding a writer on another machine. `add-writer --new-registry` explicitly initializes a new cache; never use it to recover an existing registry.

Node processes running with filesystem permissions must allow the installed preload and hook directory. Remove the task-cache import from `NODE_OPTIONS` for a restricted process that cannot allow those files.

Local telemetry is queued to disk before command exit and uploaded by a short-lived detached Node process. Slow or offline endpoints do not delay `vp run`; unsent reports retry on a later run.
