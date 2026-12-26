/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DISPATCHER_SLOT_VERSION,
  type DispatcherSlotState,
} from "@t3tools/contracts/jones/dispatcher";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import {
  readObservedDispatcherSlot,
  retryDispatcherSlot,
  useDispatcherHosts,
} from "./useDispatcherHosts";

const live = EnvironmentId.make("live-open-stream");
const flaky = EnvironmentId.make("flaky-subscription");
const slot = {
  slot: "primary",
  revision: 4,
  binding: {
    threadId: ThreadId.make("dispatcher"),
    projectId: ProjectId.make("project"),
    threadCreatedAt: "2026-12-06T00:00:00Z",
    updatedAt: "2026-12-06T00:00:00Z",
  },
  previousThreadId: null,
  status: "ready",
  modelSummary: null,
} satisfies DispatcherSlotState;

const streams = vi.hoisted(() => ({ attempts: new Map<string, number>() }));

// The real subscription is an open stream: it emits the current slot and then stays open,
// so every value arrives as a success that is still `waiting`.
vi.mock("@t3tools/client-runtime/state/runtime", async () => {
  const { Atom } = await import("effect/reactivity");
  const Stream = await import("effect/Stream");
  const family = Atom.family((environmentId: string) =>
    Atom.make(
      Stream.suspend(() => {
        const attempt = (streams.attempts.get(environmentId) ?? 0) + 1;
        streams.attempts.set(environmentId, attempt);
        return environmentId === "flaky-subscription" && attempt === 1
          ? Stream.fail(new Error("subscription rejected"))
          : Stream.concat(Stream.succeed(slot), Stream.never);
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
vi.mock("../../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentCatalog: { sessionGenerationAtom: Atom.family(() => Atom.make(0)) } };
});
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({
    isReady: true,
    environments: [live, flaky].map((environmentId) => ({
      environmentId,
      displayLabel: environmentId,
      entry: { enabled: true },
      connection: { phase: "connected" },
      serverConfig: {
        environment: { capabilities: { dispatcherSlotVersion: DISPATCHER_SLOT_VERSION } },
      },
    })),
  }),
  readEnvironment: () => undefined,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: (environments: readonly { environmentId: EnvironmentId }[]) =>
    new Set(environments.map(({ environmentId }) => environmentId)),
  readEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

function HostsProbe() {
  const { hosts } = useDispatcherHosts();
  return (
    <ul>
      {hosts.map((host) => (
        <li key={host.environmentId}>
          {`${host.label}: ${host.readiness} · ${host.pending ? "pending" : "settled"} · `}
          {`revision ${host.slot?.revision ?? "none"} · `}
          {`observed ${readObservedDispatcherSlot(host.environmentId)?.revision ?? "none"}`}
        </li>
      ))}
      <button type="button" onClick={() => retryDispatcherSlot(flaky)}>
        Retry flaky
      </button>
    </ul>
  );
}

it("uses live slot values while the subscription stays open and retries a failed one", async () => {
  await using screen = await render(
    <AppAtomRegistryProvider>
      <HostsProbe />
    </AppAtomRegistryProvider>,
  );
  await expect
    .element(screen.getByText(`${live}: ready · settled · revision 4 · observed 4`))
    .toBeVisible();
  await expect
    .element(screen.getByText(`${flaky}: failed · settled · revision none · observed none`))
    .toBeVisible();
  expect(streams.attempts.get(live)).toBe(1);

  await userEvent.click(screen.getByRole("button", { name: "Retry flaky" }));
  await expect
    .element(screen.getByText(`${flaky}: ready · settled · revision 4 · observed 4`))
    .toBeVisible();
  expect(streams.attempts.get(flaky)).toBe(2);

  // A live subscription is not restarted by a retry.
  retryDispatcherSlot(live);
  retryDispatcherSlot(flaky);
  expect(streams.attempts.get(live)).toBe(1);
  expect(streams.attempts.get(flaky)).toBe(2);
});
