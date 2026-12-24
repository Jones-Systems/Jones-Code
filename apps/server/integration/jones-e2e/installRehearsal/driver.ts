// oxlint-disable effecttsgo/any-unknown-in-error-context -- HTTP client failures surface as rejected promises to the plan runner, as in the client.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type { FleetHostStatus } from "@t3tools/contracts/jones/fleet-updates";
import type {
  JonesInstallPlanDevice,
  JonesInstallPlanRequest,
  JonesInstallPlanResult,
} from "@t3tools/contracts/jones/installPlan";
import type {
  JonesOperationReadInput,
  JonesOperationReadResult,
  JonesOperationReceipt,
  JonesOperationStartInput,
  JonesRecoveryPreflight,
  JonesRecoveryPreflightInput,
} from "@t3tools/contracts/jones/jonesOperations";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import type { FaultProxy } from "./faultProxy.ts";
import type { FollowerHost } from "./follower.ts";

const headers = { authorization: "Bearer rehearsal-operator" };

/** The real environment HTTP contract clients, sent through the follower's fault proxy. */
export function followerClient(baseUrl: string) {
  const run = <A>(
    work: (clients: {
      readonly updates: Effect.Success<ReturnType<typeof groupClient<"jonesUpdates">>>;
      readonly fleet: Effect.Success<ReturnType<typeof groupClient<"jonesFleetUpdates">>>;
    }) => Effect.Effect<A, unknown>,
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const updates = yield* groupClient("jonesUpdates", baseUrl);
        const fleet = yield* groupClient("jonesFleetUpdates", baseUrl);
        return yield* work({ updates, fleet });
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    );
  return {
    state: () =>
      run(({ updates }) =>
        updates.state({ headers, query: {} }),
      ) as Promise<JonesUpdateState | null>,
    status: (operationId?: string) =>
      run(({ fleet }) =>
        fleet.status({ headers, query: operationId === undefined ? {} : { operationId } }),
      ) as Promise<FleetHostStatus>,
    start: (input: JonesOperationStartInput) =>
      run(({ updates }) =>
        input.admission === undefined
          ? updates.operationStart({ headers, payload: input as never })
          : updates.operationStartBound({ headers, payload: input as never }),
      ) as Promise<JonesOperationReceipt>,
    fence: (input: JonesOperationStartInput) =>
      run(({ updates }) =>
        input.admission === undefined
          ? updates.operationFence({ headers, payload: input as never })
          : updates.operationFenceBound({ headers, payload: input as never }),
      ) as Promise<JonesOperationReceipt>,
    read: (input: JonesOperationReadInput) =>
      run(({ updates }) =>
        updates.operationRead({ headers, payload: input }),
      ) as Promise<JonesOperationReadResult>,
    recoveryPreflight: (input: JonesRecoveryPreflightInput) =>
      run(({ updates }) =>
        updates.recoveryPreflight({ headers, payload: input }),
      ) as Promise<JonesRecoveryPreflight>,
    fleet: (
      action: "planDirective" | "fenceDirective" | "releaseDirective" | "leader",
      input: unknown,
    ) =>
      run(({ fleet }) =>
        fleet[action]({ headers, payload: input as never }),
      ) as Promise<FleetHostStatus>,
  };
}

const groupClient = <Group extends "jonesUpdates" | "jonesFleetUpdates">(
  group: Group,
  baseUrl: string,
) =>
  Effect.flatMap(HttpClient.HttpClient, (httpClient) =>
    HttpApiClient.group(EnvironmentHttpApi, { httpClient, group, baseUrl }),
  );

export type FollowerClient = ReturnType<typeof followerClient>;

/** The structural driver contract of the client's `advanceInstallPlan`. */
interface PlanDriver {
  readonly claimant: string;
  readonly now: () => number;
  readonly cancelled: () => boolean;
  readonly desktop: (request: JonesInstallPlanRequest) => Promise<JonesInstallPlanResult>;
  readonly observe: (environmentId: EnvironmentId) => Promise<{
    readonly observation: {
      readonly state: JonesUpdateState | null;
      readonly freshness: "fresh";
      readonly heardAt: number;
    };
    readonly canOperate: boolean;
    readonly fleetStatus?: FleetHostStatus | null;
  }>;
  readonly authority: (device: JonesInstallPlanDevice) => {
    readonly canDispatch: boolean;
    readonly canReadReceipt: boolean;
    readonly enrollment: unknown;
    readonly fleetStatus: FleetHostStatus | null | undefined;
    readonly boundAdmission?: 1;
  };
  readonly operation: (environmentId: EnvironmentId, request: unknown) => Promise<unknown>;
  readonly host: (environmentId: EnvironmentId, request: unknown) => Promise<FleetHostStatus>;
}

interface ClientModules {
  readonly runner: { readonly advanceInstallPlan: (driver: PlanDriver) => Promise<void> };
  readonly model: {
    readonly matchPlanEnrollment: (
      device: JonesInstallPlanDevice,
      state: JonesUpdateState | null | undefined,
      status: FleetHostStatus | null | undefined,
    ) => unknown;
  };
}

/**
 * The shared client plan runner, loaded by URL: the server package does not depend on the client
 * runtime, but this is exactly the code the web and desktop clients run.
 */
export const loadClientModules = async (): Promise<ClientModules> => ({
  runner: (await import(
    /* @vite-ignore */ new URL(
      "../../../../../packages/client-runtime/src/jones/installPlan/runner.ts",
      import.meta.url,
    ).href
  )) as ClientModules["runner"],
  model: (await import(
    /* @vite-ignore */ new URL(
      "../../../../../packages/client-runtime/src/jones/installPlan/model.ts",
      import.meta.url,
    ).href
  )) as ClientModules["model"],
});

export interface FleetEndpoint {
  readonly host: FollowerHost;
  readonly proxy: FaultProxy;
  readonly client: FollowerClient;
}

/**
 * One client window: the shared runner against the Laptop's coordinator and each follower's real
 * HTTP routes. A follower in `unreachable` is observed as disconnected, like a closed tunnel.
 */
export function planDriver(input: {
  readonly modules: ClientModules;
  readonly desktop: (request: JonesInstallPlanRequest) => Promise<JonesInstallPlanResult>;
  readonly endpoints: ReadonlyArray<FleetEndpoint>;
  readonly now: () => number;
  readonly claimant?: string;
}) {
  const statuses = new Map<string, FleetHostStatus | null>();
  const states = new Map<string, JonesUpdateState | null>();
  const endpoint = (environmentId: EnvironmentId) => {
    const found = input.endpoints.find((e) => e.host.environmentId === environmentId);
    if (found === undefined) throw new Error(`No rehearsal follower ${environmentId}.`);
    return found;
  };
  const driver: PlanDriver = {
    claimant: input.claimant ?? "rehearsal-window",
    now: input.now,
    cancelled: () => false,
    desktop: input.desktop,
    observe: async (environmentId) => {
      const { client } = endpoint(environmentId);
      const state = await client.state();
      const fleetStatus = await client.status();
      states.set(environmentId, state);
      statuses.set(environmentId, fleetStatus);
      return {
        observation: { state, freshness: "fresh", heardAt: input.now() },
        canOperate: true,
        fleetStatus,
      };
    },
    authority: (device) => {
      const fleetStatus = statuses.get(device.environmentId);
      return {
        canDispatch: true,
        canReadReceipt: true,
        enrollment: input.modules.model.matchPlanEnrollment(
          device,
          states.get(device.environmentId),
          fleetStatus,
        ),
        fleetStatus,
        boundAdmission: 1,
      };
    },
    operation: async (environmentId, request) => {
      const { client } = endpoint(environmentId);
      const command = request as {
        readonly action: "operationStart" | "operationFence" | "operationRead";
        readonly input: JonesOperationStartInput & JonesOperationReadInput;
        readonly beforeSend?: () => boolean | Promise<boolean>;
      };
      if (command.beforeSend !== undefined && !(await command.beforeSend()))
        throw new Error("The operation failed its local check and was not sent.");
      return command.action === "operationRead"
        ? client.read(command.input)
        : command.action === "operationFence"
          ? client.fence(command.input)
          : client.start(command.input);
    },
    host: async (environmentId, request) => {
      const { client } = endpoint(environmentId);
      const command = request as {
        readonly action: "status" | "planDirective" | "fenceDirective" | "releaseDirective";
        readonly input?: unknown;
        readonly operationId?: string;
        readonly beforeSend?: () => boolean | Promise<boolean>;
      };
      if (command.beforeSend !== undefined && !(await command.beforeSend()))
        throw new Error("The host request failed its local check and was not sent.");
      return command.action === "status"
        ? client.status(command.operationId)
        : client.fleet(command.action, command.input);
    },
  };
  return {
    /** One runner pass; per-device failures stay inside the pass, as in the client. */
    pass: () => input.modules.runner.advanceInstallPlan(driver),
  };
}
