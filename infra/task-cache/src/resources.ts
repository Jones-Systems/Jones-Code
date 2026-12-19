import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { retain } from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as NodeURL from "node:url";
import { stackName } from "../jones/identity.ts";
import { adoptsExistingResources, baseNameForStack } from "../jones/deploymentProfile.ts";

const protocol = new URL("../vendor/vite-plus-remote-cache-cloudflare/", import.meta.url);

// The Jones stack names every resource `jones-task-cache[-<stage>]`; upstream keeps `t3-task-cache`.
export const cacheName = Effect.gen(function* () {
  const { name: stack, stage } = yield* Alchemy.Stack;
  const base = baseNameForStack(stack);
  return stage === "prod" ? base : `${base}-${stage}`;
});

// Upstream adopts its existing production resources; the Jones stack forces no adoption. The D1
// provider still reads a same-named database as ours, so the README requires planning the first
// Jones deployment and seeing a create for every database and bucket: migration 0003 drops the
// cache tables of whatever database it runs against.
const adoption = Alchemy.Stack.pipe(Effect.map(({ name }) => adoptsExistingResources(name)));

export const Index = Effect.gen(function* () {
  const name = yield* cacheName;
  const { name: stack } = yield* Alchemy.Stack;
  // Jones links to the original migration names and bytes so the existing ledger still applies.
  const migrations =
    stack === stackName
      ? new URL("../jones/migrations/", import.meta.url)
      : new URL("migrations", protocol);
  return yield* Cloudflare.D1.Database("Index", {
    name,
    migrations: NodeURL.fileURLToPath(migrations),
  }).pipe(adopt(adoption), retain());
});

export const Artifacts = cacheName.pipe(
  Effect.flatMap((name) =>
    Cloudflare.R2.Bucket("Artifacts", {
      name,
      lifecycleRules: [
        {
          id: "remote-cache-generations",
          deleteObjectsTransition: { condition: { type: "Age", maxAge: 9 * 86400 } },
          abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 86400 } },
        },
      ],
    }).pipe(adopt(adoption), retain()),
  ),
);

// Fingerprint-keyed simulator/emulator dev clients; separate from the 9-day task-cache generations.
export const NativeClients = cacheName.pipe(
  Effect.flatMap((name) =>
    Cloudflare.R2.Bucket("NativeClients", {
      name: `${name}-native-clients`,
      lifecycleRules: [
        {
          id: "native-client-retention",
          deleteObjectsTransition: { condition: { type: "Age", maxAge: 30 * 86400 } },
          abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 86400 } },
        },
      ],
    }).pipe(retain()),
  ),
);

export const Savings = cacheName.pipe(
  Effect.flatMap((name) =>
    Cloudflare.D1.Database("Savings", {
      name: `${name}-savings`,
      migrations: NodeURL.fileURLToPath(new URL("../migrations/savings", import.meta.url)),
    }).pipe(retain()),
  ),
);

// Writer and reader token digests, keyed `<role>/<name>`; administered with scripts/manage.ts.
export const Credentials = cacheName.pipe(
  Effect.flatMap((name) =>
    Cloudflare.KV.Namespace("Credentials", { title: `${name}-credentials` }).pipe(retain()),
  ),
);
