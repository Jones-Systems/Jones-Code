import { describe, expect, it, vi } from "vite-plus/test";
import {
  EnvironmentId,
  type DesktopCompanionBridge,
  type DesktopCompanionState,
  type DesktopCompanionTicketRequest,
  type AuthSessionState,
} from "@t3tools/contracts";
import { subscribeCompanionController } from "./controller.ts";
import { registerCompanionGuest } from "./guest.ts";
import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { companionTicketEligibility } from "./ticket.ts";

const environmentId = EnvironmentId.make("env");
const initial: DesktopCompanionState = {
  config: { enabled: true, environmentId, hostId: "mini", label: "Mini", browserOnly: true },
  status: "awaiting_ticket",
  assignments: [],
  connectionGeneration: null,
};
function fixture() {
  let stateListener!: (state: DesktopCompanionState) => void;
  let ticketListener!: (request: DesktopCompanionTicketRequest) => void;
  let read!: (state: DesktopCompanionState) => void;
  const cleanup = vi.fn();
  const bridge: DesktopCompanionBridge = {
    getState: () =>
      new Promise((resolve) => {
        read = resolve;
      }),
    configure: async () => initial,
    retry: async () => {},
    setTicketProviderReady: vi.fn(async () => {}),
    completeTicket: vi.fn(async () => {}),
    onState: (listener) => {
      stateListener = listener;
      return cleanup;
    },
    onTicketRequest: (listener) => {
      ticketListener = listener;
      return cleanup;
    },
    onNotice: () => cleanup,
  };
  const state = vi.fn();
  return {
    bridge,
    state,
    cleanup,
    read: (value: DesktopCompanionState) => read(value),
    emit: (value: DesktopCompanionState) => stateListener(value),
    request: (requestId: string) => ticketListener({ requestId, environmentId }),
  };
}
const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};
describe("renderer companion controller", () => {
  it("subscribes before initial read and rejects an older read overtaken by events", async () => {
    const f = fixture();
    const stop = subscribeCompanionController({
      ...f,
      ticket: async () => ({ _tag: "unavailable" }),
      notice: vi.fn(),
    });
    const newer = { ...initial, status: "online" as const, connectionGeneration: 2 };
    f.emit(newer);
    f.read(initial);
    await flush();
    expect(f.state).toHaveBeenLastCalledWith(newer);
    expect(f.bridge.setTicketProviderReady).toHaveBeenCalledWith(true);
    stop();
    expect(f.cleanup).toHaveBeenCalledTimes(3);
    expect(f.bridge.setTicketProviderReady).toHaveBeenLastCalledWith(false);
  });
  it("accepts a fresh ticket across serialized status updates of the same config", async () => {
    const f = fixture();
    let resolve!: (value: { _tag: "ready"; url: string }) => void;
    const stop = subscribeCompanionController({
      ...f,
      ticket: () =>
        new Promise((done) => {
          resolve = done;
        }),
      notice: vi.fn(),
    });
    f.read(initial);
    await flush();
    f.request("first");
    f.emit({ ...initial, config: { ...initial.config }, status: "connecting" });
    resolve({
      _tag: "ready",
      url: "wss://fixture.test/api/jones/preview-companion/ws?wsTicket=fixture",
    });
    await flush();
    expect(f.bridge.completeTicket).toHaveBeenCalledOnce();
    stop();
  });
  it("drops results after config changes, a newer request, or cleanup", async () => {
    const f = fixture();
    const pending: Array<(value: { _tag: "unavailable" }) => void> = [];
    const stop = subscribeCompanionController({
      ...f,
      ticket: () => new Promise((resolve) => pending.push(resolve)),
      notice: vi.fn(),
    });
    f.read(initial);
    await flush();
    f.request("first");
    f.request("second");
    pending[0]!({ _tag: "unavailable" });
    await flush();
    expect(f.bridge.completeTicket).not.toHaveBeenCalled();
    f.emit({ ...initial, config: { ...initial.config, enabled: false } });
    pending[1]!({ _tag: "unavailable" });
    await flush();
    expect(f.bridge.completeTicket).not.toHaveBeenCalled();
    f.emit(initial);
    f.request("third");
    stop();
    pending[2]!({ _tag: "unavailable" });
    await flush();
    expect(f.bridge.completeTicket).not.toHaveBeenCalled();
  });
});

describe("companion guest registration", () => {
  it("does not navigate until registration has installed guards", async () => {
    let finish!: () => void;
    const navigate = vi.fn();
    const register = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const result = registerCompanionGuest({
      ready: Promise.resolve(),
      isCurrent: () => true,
      register,
      url: () => "https://preview.test/",
      navigate,
    });
    await Promise.resolve();
    expect(register).toHaveBeenCalledOnce();
    expect(navigate).not.toHaveBeenCalled();
    finish();
    await expect(result).resolves.toBe(true);
    expect(navigate).toHaveBeenCalledWith("https://preview.test/");
  });
  it("never loads an assignment removed during registration", async () => {
    let current = true;
    const navigate = vi.fn();
    await expect(
      registerCompanionGuest({
        ready: Promise.resolve(),
        isCurrent: () => current,
        register: async () => {
          current = false;
        },
        url: () => "https://preview.test/",
        navigate,
      }),
    ).resolves.toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });
  it("keeps about:blank when registration rejects", async () => {
    const navigate = vi.fn();
    await expect(
      registerCompanionGuest({
        ready: Promise.resolve(),
        isCurrent: () => true,
        register: async () => {
          throw new Error("unassigned");
        },
        url: () => "https://preview.test/",
        navigate,
      }),
    ).rejects.toThrow("unassigned");
    expect(navigate).not.toHaveBeenCalled();
  });
});

const prepared: PreparedConnection = {
  environmentId,
  label: "Fixture",
  httpBaseUrl: "https://fixture.test",
  socketUrl: "wss://fixture.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "fixture-only" },
  target: new BearerConnectionTarget({ environmentId, label: "Fixture", connectionId: "fixture" }),
};
const session: AuthSessionState = {
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["bearer-access-token"],
    sessionCookieName: "fixture",
  },
  scopes: ["preview:operate", "orchestration:read"],
  sessionMethod: "bearer-access-token",
};
const input = { registered: true, enabled: true, prepared, session };
describe("renderer transferable ticket eligibility", () => {
  it("uses a registered enabled connection and current grants", () => {
    expect(companionTicketEligibility(input)).toBeNull();
    expect(companionTicketEligibility({ ...input, registered: false })).toEqual({
      _tag: "unavailable",
    });
    expect(companionTicketEligibility({ ...input, enabled: false })).toEqual({
      _tag: "unavailable",
    });
    expect(
      companionTicketEligibility({
        ...input,
        session: { ...session, scopes: ["orchestration:read"] },
      }),
    ).toEqual({ _tag: "auth_required" });
    expect(
      companionTicketEligibility({ ...input, prepared: { ...prepared, httpAuthorization: null } }),
    ).toEqual({ _tag: "auth_required" });
  });
  it("rejects relay and base paths as unsupported before a ticket request", () => {
    expect(
      companionTicketEligibility({
        ...input,
        prepared: {
          ...prepared,
          target: new RelayConnectionTarget({ environmentId, label: "Relay" }),
        },
      }),
    ).toEqual({ _tag: "unsupported" });
    expect(
      companionTicketEligibility({
        ...input,
        prepared: { ...prepared, httpBaseUrl: "https://fixture.test/prefix" },
      }),
    ).toEqual({ _tag: "unsupported" });
  });
});
