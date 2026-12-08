import { EnvironmentId, ProjectId, ThreadId, type DispatcherSlotState } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  observedDispatcherSlotAtom,
  readObservedDispatcherSlot,
  retryDispatcherSlot,
} from "./dispatcherSync";

const streams = vi.hoisted(() => ({
  attempts: new Map<string, number>(),
  slot: {
    slot: "primary" as const,
    revision: 6,
    binding: {
      threadId: "dispatcher",
      projectId: "project",
      threadCreatedAt: "2026-12-06T00:00:00Z",
      updatedAt: "2026-12-06T00:00:00Z",
    },
    previousThreadId: null,
    status: "ready" as const,
    modelSummary: null,
  },
}));

// The real subscription emits the current slot and stays open, so every value it delivers
// is a success that is still `waiting`.
vi.mock("@t3tools/client-runtime/state/runtime", async () => {
  const { Atom } = await import("effect/reactivity");
  const Stream = await import("effect/Stream");
  const family = Atom.family((environmentId: string) =>
    Atom.make(
      Stream.suspend(() => {
        const attempt = (streams.attempts.get(environmentId) ?? 0) + 1;
        streams.attempts.set(environmentId, attempt);
        return environmentId === "flaky" && attempt === 1
          ? Stream.fail(new Error("subscription rejected"))
          : Stream.concat(Stream.succeed(streams.slot), Stream.never);
      }),
    ),
  );
  return {
    createEnvironmentRpcSubscriptionAtomFamily:
      () =>
      ({ environmentId }: { environmentId: string }) =>
        family(environmentId),
    createEnvironmentRpcCommand: (_: unknown, options: { label: string }) => options,
  };
});
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: {} }));
vi.mock("../../state/session", () => ({ useEnvironmentsWithScope: () => new Set() }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

const slot = {
  ...streams.slot,
  binding: {
    ...streams.slot.binding,
    threadId: ThreadId.make("dispatcher"),
    projectId: ProjectId.make("project"),
  },
} satisfies DispatcherSlotState;

describe("observedDispatcherSlotAtom", () => {
  it("returns the live slot while the subscription stream remains open", async () => {
    const environmentId = EnvironmentId.make("live");
    const unmount = appAtomRegistry.mount(observedDispatcherSlotAtom(environmentId));
    await expect.poll(() => readObservedDispatcherSlot(environmentId)).toEqual(slot);
    expect(streams.attempts.get(environmentId)).toBe(1);
    // A live subscription is not restarted.
    retryDispatcherSlot(environmentId);
    expect(streams.attempts.get(environmentId)).toBe(1);
    unmount();
  });

  it("retries a failed subscription and then reads its live slot", async () => {
    const environmentId = EnvironmentId.make("flaky");
    const unmount = appAtomRegistry.mount(observedDispatcherSlotAtom(environmentId));
    await expect.poll(() => streams.attempts.get(environmentId)).toBe(1);
    expect(readObservedDispatcherSlot(environmentId)).toBeUndefined();
    retryDispatcherSlot(environmentId);
    await expect.poll(() => readObservedDispatcherSlot(environmentId)).toEqual(slot);
    expect(streams.attempts.get(environmentId)).toBe(2);
    unmount();
  });
});
