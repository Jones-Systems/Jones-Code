/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Layer from "effect/Layer";

import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { StorageCleanup } from "../../storageCleanup.ts";
import { UsageLimitSources } from "../../usage/UsageLimitSources.ts";
import * as ReceiverInspection from "../remoteAdmissionIntegration/Inspection.ts";
import * as ReceiverProtocol from "../remoteAdmissionIntegration/protocolTools.ts";
import * as RemoteAdmissionIntake from "../remoteAdmissionIntegration/RemoteAdmissionIntake.ts";
import * as SidebarProfiles from "../sidebarProfiles/service.ts";
import * as PersonalWorkstreams from "../workstreams/personal/service.ts";

/**
 * The services only Jones toolkits in `McpHttpServer.layerTools` declare, for upstream suites
 * that list tools without calling them. Registration stores tool definitions, so no handler
 * here is ever invoked. These are the ToolCatalog golden fixture's stand-ins.
 */
export const layerUnused = Layer.mergeAll(
  Layer.mock(ReceiverInspection.ReceiverInspection)({}),
  Layer.mock(ReceiverProtocol.ReceiverPeerProtocol)({}),
  Layer.mock(RemoteAdmissionIntake.RemoteAdmissionIntake)({
    isLiveClaim: () => false,
    register: () => {},
  }),
  Layer.mock(SidebarProfiles.SidebarProfiles)({}),
  Layer.mock(PersonalWorkstreams.PersonalWorkstreams)({}),
  Layer.mock(StorageCleanup)({}),
  Layer.mock(UsageLimitSources)({}),
  ProviderAdapterRegistry.layerFromAdapters([]),
  NodeHttpServer.layerTest,
);
