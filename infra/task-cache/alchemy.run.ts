import * as AWS from "@alchemy.run/aws";
import { adopt } from "alchemy/AdoptPolicy";
import * as Alchemy from "alchemy";
import * as Axiom from "@alchemy.run/axiom";
import * as Layer from "effect/Layer";
import { Observability } from "./src/observability.ts";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as Secrets from "alchemy/Secrets";
import { WriterSecrets } from "./src/deploymentConfig.ts";
import * as Worker from "./src/worker.ts";
import { credentialSecrets } from "./jones/credentials.ts";
import * as Profile from "./jones/deploymentProfile.ts";

// JONES_TASK_CACHE_PROFILE=jones selects the isolated Jones stack, resource names, state store and
// credential rules. Without it every value below is the unchanged upstream deployment.
const profile = Profile.resolveDeploymentProfile(process.env);

const withAxiom = () => Axiom.providers().pipe(Layer.provideMerge(Cloudflare.providers()));
// The Axiom providers (and their credential lookup) exist only when Axiom is enabled. With it off
// no Axiom resource is ever yielded below, so the narrower layer is never asked for them.
const providers = profile.axiom
  ? withAxiom()
  : (Cloudflare.providers() as unknown as ReturnType<typeof withAxiom>);

export default Alchemy.Stack(
  profile.stackName,
  {
    providers,
    state: profile.stateStore
      ? Cloudflare.state({
          accountId: profile.stateStore.accountId,
          workerName: profile.stateStore.workerName,
        })
      : // Secrets are sealed client-side under infra/state-key's KMS key before they reach the store.
        Cloudflare.state().pipe(
          Layer.provide(AWS.stateEncryption({ kmsKeyId: "alias/t3code-alchemy-state" })),
        ),
    secrets: [
      Secrets.DotEnv(),
      Secrets.ProcessEnv(),
      profile.mode === "jones" ? credentialSecrets : WriterSecrets,
      Profile.derivedConfig(profile),
    ],
  },
  Effect.gen(function* () {
    const worker = yield* Worker.Worker;
    // The dashboard exists only with the rest of the Axiom resources.
    const dashboard = profile.axiom ? (yield* Observability).dashboard.uid : undefined;
    return {
      url: worker.url,
      workerName: worker.workerName,
      ...(dashboard === undefined ? {} : { dashboard }),
    };
  }).pipe(
    Effect.provide(Worker.layer),
    // Upstream adopts its existing production resources. Jones forces no adoption, even with --adopt.
    adopt(profile.adoptExisting),
  ),
);
