// oxlint-disable effecttsgo/node-builtin-import -- Git checkout and configured destination validation.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import {
  WORKSPACE_FETCH_VERSION,
  WORKSPACE_SNAPSHOT_MEDIA_TYPE,
  WORKSPACE_SNAPSHOT_ROUTE,
  WorkspaceSnapshotInput,
  type WorkFetchInput,
  type WorkFetchResult,
} from "@t3tools/contracts/jones/workspaceInspection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Config from "../../config.ts";
import { LINK_EXPIRES_AT_HEADER, type McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as Settings from "../../serverSettings.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import { checkoutProtected, protectedLocation, protectedRoots } from "./disclosure.ts";
import { makeBoundedGit } from "./git.ts";
import { InspectionInputError } from "./inspect.ts";
import { applySnapshot } from "./snapshotApply.ts";
import { repositoryFingerprint } from "./snapshotGit.ts";
import { decodeSnapshot, MAX_SNAPSHOT_RESPONSE_BYTES } from "./snapshotHttp.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const transferFailed = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The workspace snapshot could not be downloaded or verified.",
  });
const localFailed = (cause: unknown) =>
  cause instanceof InspectionInputError
    ? invalid(cause.message)
    : new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The local workspace snapshot could not be restored.",
      });
const encodeInput = Schema.encodeSync(Schema.fromJsonString(WorkspaceSnapshotInput));
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ message: Schema.String })),
);
const mcpFailure = Schema.is(OrchestratorMcpFailure);

export class WorkspaceFetch extends Context.Service<
  WorkspaceFetch,
  {
    readonly fetch: <R>(
      scope: McpInvocationScope,
      input: WorkFetchInput,
      checkWrite: Effect.Effect<unknown, OrchestratorMcpFailure, R>,
    ) => Effect.Effect<WorkFetchResult, OrchestratorMcpFailure, R>;
  }
>()("t3/jones/workspaceInspection/WorkspaceFetch") {}

const make = Effect.gen(function* () {
  const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const http = yield* Effect.serviceOption(HttpClient.HttpClient);
  const settings = yield* Settings.ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const config = yield* Config.ServerConfig;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const gate = yield* Semaphore.make(1);

  const fetch: WorkspaceFetch["Service"]["fetch"] = Effect.fn("WorkspaceFetch.fetch")(function* (
    scope,
    { sourceEnvironmentId, branch, projectId, ...sourceInput },
    checkWrite,
  ) {
    if (links._tag === "None" || http._tag === "None") return yield* transferFailed();
    if (sourceEnvironmentId === scope.environmentId)
      return yield* invalid("Choose a linked source environment.");
    if (scope.linkedEnvironments === false || !(yield* links.value.enabled))
      return yield* denied("Linked environments is disabled on the destination.");
    const link = yield* links.value
      .resolve(sourceEnvironmentId, { recordLinkMetadata: false })
      .pipe(Effect.mapError(() => invalid("The linked source environment could not be verified.")));
    if (link.capabilities.workspaceFetchVersion !== WORKSPACE_FETCH_VERSION)
      return yield* invalid(
        "The linked source does not advertise this workspace snapshot version.",
      );
    const downloaded = yield* http.value
      .execute(
        HttpClientRequest.post(link.url + WORKSPACE_SNAPSHOT_ROUTE).pipe(
          HttpClientRequest.setHeaders({
            authorization: "Bearer " + link.token,
            accept: WORKSPACE_SNAPSHOT_MEDIA_TYPE,
          }),
          HttpClientRequest.setBody(HttpBody.text(encodeInput(sourceInput), "application/json")),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.flatMap((response) =>
          Effect.gen(function* () {
            if (response.status === 401 || response.status === 403)
              return yield* denied(
                "The source rejected this link or its worktree reading grant. Check project exclusions.",
              );
            if (response.status === 422 || response.status === 404) {
              const chunks = yield* readBody(response.stream, 8192);
              const reason = decodeRefusal(chunks.toString("utf8"));
              const message = reason._tag === "Some" ? reason.value.message : null;
              return yield* invalid(
                typeof message === "string" &&
                  message.length <= 512 &&
                  !/[\p{Cc}\p{Cf}]/u.test(message)
                  ? message
                  : "The source could not export that checkout.",
              );
            }
            if (
              response.status !== 200 ||
              response.headers["content-type"] !== WORKSPACE_SNAPSHOT_MEDIA_TYPE
            )
              return yield* transferFailed();
            const body = yield* readBody(response.stream, MAX_SNAPSHOT_RESPONSE_BYTES);
            const snapshot = yield* Effect.try({
              try: () => decodeSnapshot(body),
              catch: transferFailed,
            });
            return { snapshot, expiry: response.headers[LINK_EXPIRES_AT_HEADER] };
          }),
        ),
        Effect.mapError((cause) => (mcpFailure(cause) ? cause : transferFailed())),
        Effect.timeoutOrElse({
          duration: "100 seconds",
          orElse: () => Effect.fail(transferFailed()),
        }),
      );
    const { snapshot, expiry } = downloaded;
    const parsedExpiry = expiry === undefined ? null : DateTime.make(expiry);
    if (parsedExpiry?._tag === "Some")
      yield* links.value.recordExpiry(sourceEnvironmentId, link.generation, parsedExpiry.value);
    const peer = links.value;
    return yield* gate.withPermits(1)(
      Effect.gen(function* () {
        // Recheck the same link generation and the caller's local write mode after the download.
        const current = yield* peer
          .currentGeneration(sourceEnvironmentId)
          .pipe(Effect.mapError(transferFailed));
        if (current._tag !== "Some" || current.value !== link.generation || !(yield* peer.enabled))
          return yield* denied(
            "The linked source changed while the workspace snapshot was downloading.",
          );
        const requested = projectId ?? null;
        const caller = scope.thread?.threadId ?? null;
        const roots = yield* sql<{ readonly workspace_root: string; readonly preferred: number }>`
          SELECT workspace_root,
            CASE WHEN project_id = (SELECT project_id FROM orchestration_v2_projection_threads
              WHERE thread_id = ${caller} AND deleted_at IS NULL) THEN 1 ELSE 0 END AS preferred
          FROM projection_projects
          WHERE deleted_at IS NULL AND (${requested} IS NULL OR project_id = ${requested})
          ORDER BY preferred DESC, project_id LIMIT 129`.pipe(Effect.mapError(localFailed));
        const configured = yield* settings.getSettings.pipe(
          Effect.map((current) => current.worktreesDirectory),
          Effect.mapError(localFailed),
        );
        const worktrees = resolveWorktreesDirectory(configured, config.worktreesDir, path, home);
        if (worktrees === null)
          return yield* invalid("The configured local worktree directory is invalid.");
        const target = yield* Effect.tryPromise({
          try: async (signal) => {
            const git = makeBoundedGit(performance.now() + 20_000, signal, 2000);
            const blocked = await protectedRoots([
              config.stateDir,
              config.secretsDir,
              config.authorityStateDir,
            ]);
            const matches = new Set<string>();
            for (const row of roots.slice(0, 128)) {
              const root = await NodeFSP.realpath(row.workspace_root).catch(() => null);
              if (root === null || checkoutProtected(root, blocked)) continue;
              const fingerprint = await repositoryFingerprint(git, root).catch(() => null);
              if (
                fingerprint !== snapshot.manifest.repository ||
                (
                  await git.text(root, ["rev-parse", "--show-toplevel"], { limit: 8192 })
                ).trimEnd() !== root
              )
                continue;
              if (row.preferred) return { root, blocked };
              matches.add(root);
            }
            const [root] = matches;
            if (root === undefined || matches.size > 1 || roots.length > 128)
              throw new InspectionInputError(
                "Select a local project with the same origin repository as the linked checkout.",
              );
            return { root, blocked };
          },
          catch: localFailed,
        });
        yield* checkWrite;
        // Wait for the bounded Git apply and its rollback even if the request disconnects.
        return yield* Effect.uninterruptible(
          Effect.tryPromise({
            try: async (signal) => {
              const directory = await canonicalLocation(worktrees, path);
              if (
                path.dirname(directory) === directory ||
                checkoutProtected(directory, target.blocked) ||
                protectedLocation(directory, [target.root])
              )
                throw new InspectionInputError(
                  "The configured local worktree directory is protected.",
                );
              const parent = path.join(directory, path.basename(target.root));
              const git = makeBoundedGit(performance.now() + 90_000, signal, 45_000);
              return applySnapshot(
                git,
                target.root,
                parent,
                branch ?? "fetch/" + NodeCrypto.randomUUID(),
                snapshot,
                target.blocked,
              );
            },
            catch: localFailed,
          }),
        );
      }),
    );
  });
  return WorkspaceFetch.of({ fetch });
});

function readBody<E>(stream: Stream.Stream<Uint8Array, E>, limit: number) {
  return stream.pipe(
    Stream.runFoldEffect(
      () => ({ chunks: [] as Buffer[], bytes: 0 }),
      (body, chunk) => {
        body.bytes += chunk.length;
        if (body.bytes > limit) return Effect.fail(transferFailed());
        body.chunks.push(Buffer.from(chunk));
        return Effect.succeed(body);
      },
    ),
    Effect.map(({ chunks, bytes }) => Buffer.concat(chunks, bytes)),
  );
}

async function canonicalLocation(location: string, path: Path.Path): Promise<string> {
  try {
    return await NodeFSP.realpath(location);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    const parent = path.dirname(location);
    if (parent === location) throw cause;
    return path.join(await canonicalLocation(parent, path), path.basename(location));
  }
}

export const layer = Layer.effect(WorkspaceFetch, make);
