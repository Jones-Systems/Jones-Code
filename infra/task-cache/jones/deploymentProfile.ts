// Jones-owned: chooses the unchanged upstream deployment or the isolated Jones one. One function,
// resolveDeploymentProfile, makes every decision; the Worker cannot see deploy-time environment,
// so derivedConfig republishes the decisions as Config keys Alchemy binds to it. The stack and
// the Worker therefore cannot disagree about whether Axiom is on.
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Identity from "./identity.ts";

export type Environment = Readonly<Record<string, string | undefined>>;
export type DeploymentMode = "upstream" | "jones";

export interface DeploymentProfile {
  readonly mode: DeploymentMode;
  readonly stackName: string;
  /** Prefix of the Worker, both D1 databases and both R2 buckets (`<base>[-<stage>]`). */
  readonly baseName: string;
  /** Upstream adopts its pre-existing production resources. Jones never adopts. */
  readonly adoptExisting: boolean;
  /** A dedicated, account-pinned Alchemy Cloudflare state store; upstream uses the default. */
  readonly stateStore: { readonly accountId: string; readonly workerName: string } | undefined;
  /** Whether Axiom providers, resources, dashboard output and the Worker exporter exist. */
  readonly axiom: boolean;
}

export class DeploymentProfileError extends Schema.TaggedError<DeploymentProfileError>()(
  "DeploymentProfileError",
  { message: Schema.String },
) {}

export const profileError = (message: string) => new DeploymentProfileError({ message });

export const profileKey = "JONES_TASK_CACHE_PROFILE";
export const disableAxiomKey = "TASK_CACHE_DISABLE_AXIOM";
/** Derived keys the Worker reads. They are never set by hand: `derivedConfig` overrides them. */
export const workerModeKey = "TASK_CACHE_PROFILE";
export const workerAxiomKey = "TASK_CACHE_AXIOM_ENABLED";

export const upstreamStackName = "T3TaskCache";
export const upstreamBaseName = "t3-task-cache";

const truthy = (value: string | undefined) =>
  value !== undefined && /^(?:1|true|yes|on)$/i.test(value.trim());
const present = (value: string | undefined) => value !== undefined && value.trim() !== "";

export function resolveDeploymentProfile(env: Environment): DeploymentProfile {
  const selected = env[profileKey]?.trim() ?? "";
  if (selected !== "" && selected !== "upstream" && selected !== "jones")
    throw profileError(`${profileKey} must be "jones" or "upstream".`);
  const axiomDisabled = truthy(env[disableAxiomKey]);
  if (selected !== "jones") {
    return {
      mode: "upstream",
      stackName: upstreamStackName,
      baseName: upstreamBaseName,
      adoptExisting: true,
      stateStore: undefined,
      // Upstream resolves Axiom credentials through its Alchemy profile, so absent variables
      // say nothing. Only an explicit switch turns it off.
      axiom: !axiomDisabled,
    };
  }
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? "";
  if (!/^[a-f0-9]{32}$/.test(accountId))
    throw profileError(
      "The Jones deployment requires an explicit 32-character CLOUDFLARE_ACCOUNT_ID so its state store and resources cannot land in another account.",
    );
  return {
    mode: "jones",
    stackName: Identity.stackName,
    baseName: Identity.baseName,
    adoptExisting: false,
    stateStore: { accountId, workerName: Identity.stateStoreName },
    // Jones observability is optional: it needs an Axiom token and is never assumed.
    axiom: !axiomDisabled && (present(env.AXIOM_TOKEN) || present(env.AXIOM_API_KEY)),
  };
}

// Resource definitions run both when deploying and inside the bundled Worker, where no
// environment exists. The stack name is available in both, so it selects the naming and
// adoption rules without a second source of truth.
export const baseNameForStack = (stack: string) =>
  stack === Identity.stackName ? Identity.baseName : upstreamBaseName;
export const adoptsExistingResources = (stack: string) => stack !== Identity.stackName;

/** The Config the Worker initializer reads. Defaults keep an already-deployed upstream Worker unchanged. */
export const axiomEnabled = Config.Boolean(workerAxiomKey).pipe(Config.withDefault(true));
export const workerMode = Config.String(workerModeKey).pipe(Config.withDefault("upstream"));

/** Publishes the profile's decisions to the Worker. Primary, so a stray variable cannot override it. */
export const derivedConfig = (profile: DeploymentProfile) =>
  ConfigProvider.layerAdd(
    ConfigProvider.fromUnknown({
      [workerModeKey]: profile.mode,
      [workerAxiomKey]: String(profile.axiom),
    }),
    { asPrimary: true },
  );

/** The `alchemy state read` arguments for the stack's outputs, kept in step with alchemy.run.ts. */
export const stateReadArguments = (profile: DeploymentProfile) => [
  "state",
  "read",
  `${profile.stackName}/prod/output`,
  "--backend",
  "cloudflare",
  ...(profile.stateStore ? ["--name", profile.stateStore.workerName] : []),
  "--no-input",
  // Alchemy logs its upgrade notice to stdout, which would corrupt the JSON output.
  "--log-level",
  "error",
];

/**
 * Jones deployments take every credential registry from the deployment environment. The
 * upstream fallback to `~/.config/t3-task-cache/*` would let a developer machine's private
 * files silently decide who can read or write the Jones cache, so the legacy layer refuses.
 */
export const refuseLocalRegistryFallback = Effect.gen(function* () {
  const selected = yield* Config.String(profileKey).pipe(Config.withDefault(""));
  if (selected.trim() === "jones")
    return yield* profileError(
      "The Jones deployment never reads ~/.config/t3-task-cache registries. Use the Jones credential layer.",
    );
});
