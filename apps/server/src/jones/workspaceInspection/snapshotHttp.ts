import {
  MAX_WORKSPACE_BUNDLE_BYTES,
  MAX_WORKSPACE_MANIFEST_BYTES,
  WORKSPACE_SNAPSHOT_MEDIA_TYPE,
  WORKSPACE_SNAPSHOT_ROUTE,
  WorkspaceSnapshotInput,
  WorkspaceSnapshotManifest,
} from "@t3tools/contracts/jones/workspaceInspection";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { LINK_EXPIRES_AT_HEADER } from "../../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { bundleDigest, type SnapshotPackage } from "./snapshotExport.ts";
import * as WorkspaceInspection from "./WorkspaceInspection.ts";

const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const refuse = (status: number, message: string) =>
  HttpServerResponse.jsonUnsafe({ message }, { status, headers });

export const MAX_SNAPSHOT_RESPONSE_BYTES =
  4 + MAX_WORKSPACE_MANIFEST_BYTES + MAX_WORKSPACE_BUNDLE_BYTES;
const decodeInput = Schema.decodeUnknownEffect(WorkspaceSnapshotInput);
const decodeManifest = Schema.decodeUnknownSync(WorkspaceSnapshotManifest);

function encodeSnapshot(snapshot: SnapshotPackage) {
  const manifest = Buffer.from(JSON.stringify(snapshot.manifest));
  if (manifest.length > MAX_WORKSPACE_MANIFEST_BYTES) return null;
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(manifest.length);
  return Buffer.concat([prefix, manifest, snapshot.bundle]);
}

export function decodeSnapshot(bytes: Buffer): SnapshotPackage {
  if (bytes.length < 4) throw new Error("Missing snapshot manifest.");
  const length = bytes.readUInt32BE();
  if (length > MAX_WORKSPACE_MANIFEST_BYTES || length + 4 >= bytes.length)
    throw new Error("Invalid snapshot manifest length.");
  const manifest = decodeManifest(JSON.parse(bytes.subarray(4, 4 + length).toString("utf8")));
  const bundle = bytes.subarray(4 + length);
  if (bundle.length !== manifest.bundleBytes || bundleDigest(bundle) !== manifest.bundleSha256)
    throw new Error("Invalid snapshot bundle digest.");
  return { manifest, bundle };
}

const serveSnapshot = Effect.fn("WorkspaceInspection.serveSnapshot")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined)
    return refuse(403, "Snapshots do not accept browser requests.");
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const client = yield* Effect.option(auth.authenticateMcpClient(request));
  if (client._tag === "None") return refuse(401, "A linked environment session is required.");
  if (!client.value.peerLink) return refuse(403, "A linked environment session is required.");
  const settings = yield* ServerSettings.ServerSettingsService;
  // Linked environments are always on unless a managed policy turns them off.
  if (settings.managedPolicy?.limits?.linkedEnvironments === false)
    return refuse(403, "Linked environments is disabled on the source.");
  const input = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(8192)),
    Effect.flatMap(decodeInput),
    Effect.option,
  );
  if (input._tag === "None") return refuse(400, "The snapshot request is invalid.");
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const inspection = yield* WorkspaceInspection.WorkspaceInspection;
  const exported = yield* Effect.result(
    inspection.exportSnapshot(
      {
        environmentId,
        capabilities: new Set(),
        issuedAt: 0,
        requestNamespace: "workspace-snapshot",
        thread: undefined,
        client: {
          sessionId: client.value.sessionId,
          label: client.value.label,
          access: client.value.access,
          linked: true,
        },
        linkedEnvironments: true,
      },
      input.value,
    ),
  );
  if (exported._tag === "Failure") {
    const error = exported.failure;
    return refuse(
      error.code === "capability_denied"
        ? 403
        : error.code === "thread_not_found"
          ? 404
          : error.code === "invalid_request"
            ? 422
            : 500,
      error.message,
    );
  }
  const body = encodeSnapshot(exported.success);
  if (body === null) return refuse(422, "The snapshot contains too many omissions to report.");
  return HttpServerResponse.uint8Array(body, {
    contentType: WORKSPACE_SNAPSHOT_MEDIA_TYPE,
    headers: {
      ...headers,
      ...(client.value.linkExpiresAt === undefined
        ? {}
        : {
            [LINK_EXPIRES_AT_HEADER]: DateTime.formatIso(client.value.linkExpiresAt),
          }),
    },
  });
});

export const routeLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<
      | EnvironmentAuth.EnvironmentAuth
      | ServerEnvironment.ServerEnvironment
      | ServerSettings.ServerSettingsService
      | WorkspaceInspection.WorkspaceInspection
    >();
    yield* router.add(
      "POST",
      WORKSPACE_SNAPSHOT_ROUTE,
      serveSnapshot().pipe(Effect.provideContext(services)),
    );
  }),
);
