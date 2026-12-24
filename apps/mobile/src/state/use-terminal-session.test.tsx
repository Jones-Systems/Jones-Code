/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TerminalSummary } from "@t3tools/contracts/terminal";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  listed: Promise.resolve(),
  list: () => {},
}));

// The real metadata feed is an open stream: it sends the current list and stays open.
vi.mock("./terminal", async () => {
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  const Stream = await import("effect/Stream");
  const metadata = Atom.make(
    Stream.fromEffect(
      Effect.promise(() => fixture.listed).pipe(Effect.as([] as ReadonlyArray<TerminalSummary>)),
    ).pipe(Stream.concat(Stream.never)),
  );
  return { terminalEnvironment: { metadata: () => metadata } };
});
vi.mock("./session", () => ({ useEnvironmentScope: () => true }));

import { useKnownTerminalSessions } from "./use-terminal-session";

function Probe() {
  const { sessions, isPending, error } = useKnownTerminalSessions({
    environmentId: EnvironmentId.make("viewer"),
    threadId: null,
  });
  return (
    <output>
      {isPending
        ? "Loading terminals"
        : error !== null
          ? error
          : sessions?.length === 0
            ? "No terminal sessions"
            : `${sessions?.length ?? "none"} sessions`}
    </output>
  );
}

it("reports an empty list from the open metadata stream as no sessions, not loading", async () => {
  fixture.listed = new Promise((resolve) => (fixture.list = resolve));
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <RegistryContext value={registry}>
          <Probe />
        </RegistryContext>,
      ),
    );
    expect(container.textContent).toBe("Loading terminals");
    await act(async () => fixture.list());
    await vi.waitFor(() => expect(container.textContent).toBe("No terminal sessions"));
  } finally {
    await act(async () => root.unmount());
    registry.dispose();
  }
});
