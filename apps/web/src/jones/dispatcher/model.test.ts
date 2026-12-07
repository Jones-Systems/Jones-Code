import { EnvironmentId, type DispatcherSlotState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { orderDispatcherHosts, selectDispatcherHost, type DispatcherHost } from "./model";

const laptop = EnvironmentId.make("laptop");
const mini = EnvironmentId.make("mini");
const vps = EnvironmentId.make("vps");
const old = EnvironmentId.make("old");
const slot = {
  slot: "primary",
  revision: 0,
  binding: null,
  status: "unbound",
  modelSummary: null,
  previousThreadId: null,
} satisfies DispatcherSlotState;

function host(environmentId: EnvironmentId, state: Partial<DispatcherHost> = {}): DispatcherHost {
  return { environmentId, label: environmentId, available: true, slot, canRotate: true, ...state };
}

describe("Dispatcher failover", () => {
  it("defaults to the primary host, skips offline, older and not-yet-observed hosts", () => {
    const hosts = [
      host(vps),
      host(old, { available: false, slot: undefined }),
      host(laptop, { available: false }),
      host(mini),
    ];
    expect(orderDispatcherHosts(hosts, laptop, []).map((value) => value.environmentId)).toEqual([
      laptop,
      vps,
      old,
      mini,
    ]);
    expect(
      selectDispatcherHost(orderDispatcherHosts(hosts, laptop, [laptop, old, mini, vps]), null)
        ?.environmentId,
    ).toBe(mini);
    expect(
      selectDispatcherHost(
        orderDispatcherHosts([host(laptop, { slot: undefined }), host(mini)], laptop, []),
        null,
      )?.environmentId,
    ).toBe(mini);
  });

  it("can inspect another live host and resumes automatic failover if it goes offline", () => {
    const hosts = [host(laptop), host(mini)];
    expect(selectDispatcherHost(hosts, mini)?.environmentId).toBe(mini);
    expect(
      selectDispatcherHost([host(laptop), host(mini, { available: false })], mini)?.environmentId,
    ).toBe(laptop);
    expect(selectDispatcherHost([host(laptop, { available: false })], null)).toBeUndefined();
  });
});
