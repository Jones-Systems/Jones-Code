/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as QueueCompatibility from "../../orchestration-v2/QueueCompatibility.ts";
import * as StorageCleanup from "../../storageCleanup.ts";
import * as TokenAccountingService from "../../tokenAccounting/TokenAccountingService.ts";
import * as ProcessAttribution from "../resourceTelemetry/ProcessAttribution.ts";
import * as ServerCompute from "../serverCompute/ServerCompute.ts";
import * as SettlementOrigins from "../settlementOrigins/SettlementOrigins.ts";
import { WorkstreamFleetWorker } from "../workstreams/personal/fleetWorker.ts";
import * as PersonalWorkstreams from "../workstreams/personal/service.ts";

/** Jones services the RPC layer requires; the wire benchmark's requests never call the mocked ones. */
export const layerJonesWireBenchmarkServices = Layer.mergeAll(
  Layer.mock(PersonalWorkstreams.PersonalWorkstreams)({}),
  Layer.mock(WorkstreamFleetWorker)({}),
  Layer.mock(QueueCompatibility.QueueCompatibility)({}),
  Layer.mock(ServerCompute.ServerCompute)({}),
  Layer.mock(SettlementOrigins.SettlementOrigins)({}),
  Layer.mock(StorageCleanup.StorageCleanup)({}),
  Layer.mock(TokenAccountingService.TokenAccountingService)({ isAvailable: Effect.succeed(false) }),
  ProcessAttribution.layer,
  NodeCrypto.layerSecureRandom,
);
