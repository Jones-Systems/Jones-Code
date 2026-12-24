/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { act, render } from "../../../test/render";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentRow } from "../../components/settings/EnvironmentRow";
import { JonesBlockedHostUpdates } from "./JonesBlockedHostUpdates";
import "../../index.css";

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => execute }));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../state/session", () => ({
  usePreparedConnection: () => {
    throw new Error("Layout fixture must not access a prepared connection");
  },
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  createRuntimeCommand: () => ({}),
}));
vi.mock("./blockedHostCommand", () => ({ executeBlockedHostUpdate: {} }));

describe("environment row control layout", () => {
  it.each([false, true])(
    "keeps multiline update controls above the subtitle and clickable (historical=%s)",
    async (historical) => {
      await page.viewport(1280, 900);
      execute.mockReset();
      execute.mockResolvedValue({
        _tag: "Success",
        value: {
          currency: "current",
          state: {
            phase: "blocked",
            message: "This host requires an update.",
            capability: { check: true, download: false, install: false },
          },
        },
      });
      const environmentId = EnvironmentId.make("synthetic-layout-host");
      const container = document.createElement("div");
      container.style.width = "720px";
      container.style.padding = "40px";
      await using screen = await render(
        <EnvironmentRow
          kind="server"
          label="Synthetic incompatible Jones host"
          subtitle={<span className="block">Saved connection is switched off</span>}
          below={
            <p className="text-xs">
              Reconnect when the host supports this app. The saved connection can remain switched
              off while its qualified update support is inspected.
            </p>
          }
        >
          <JonesBlockedHostUpdates environmentId={environmentId} historical={historical} />
        </EnvironmentRow>,
        { container, router: false },
      );
      const check = screen.getByRole("button", { name: "Check for builds", exact: true });
      await expect.element(check).toBeEnabled();
      if (historical) {
        await expect
          .element(
            screen.getByText(
              "Previously required an update. The saved connection remains switched off.",
            ),
          )
          .toBeVisible();
      }
      const button = check.element();
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      expect(hit === button || (hit !== null && button.contains(hit))).toBe(true);
      await check.click();
      expect(execute.mock.calls.filter(([input]) => input.request.action === "check")).toEqual([
        [{ environmentId, request: { action: "check" } }],
      ]);
      const controls = button.parentElement!.parentElement!;
      const subtitle = screen
        .getByText("Saved connection is switched off", { exact: true })
        .element();
      expect(subtitle.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        controls.getBoundingClientRect().bottom,
      );
    },
  );

  it("retains the compact name-line minimum for short header controls", async () => {
    await page.viewport(1280, 900);
    await using screen = await render(
      <EnvironmentRow
        kind="server"
        label="Compact host"
        subtitle="Saved connection"
        below={<p>Connection details</p>}
      >
        <span data-testid="compact-control" className="block size-3" />
      </EnvironmentRow>,
      { router: false },
    );
    const controls = screen.getByTestId("compact-control").element().parentElement!;
    const name = screen.getByText("Compact host", { exact: true }).element();
    expect(controls.getBoundingClientRect().height).toBe(name.getBoundingClientRect().height);
    expect(controls.getBoundingClientRect().height).toBe(
      Number.parseFloat(getComputedStyle(document.documentElement).fontSize) * 1.25,
    );
  });
});

describe("historical host update management", () => {
  it("labels history separately and requests fresh state before offering an update action", async () => {
    let settle!: (value: unknown) => void;
    execute.mockImplementation(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    await using root = await render(null, { container: container, router: false });
    try {
      const environmentId = EnvironmentId.make("historical-off-host");
      await act(async () => {
        await root.rerender(<JonesBlockedHostUpdates environmentId={environmentId} historical />);
      });
      expect(container.textContent).toContain("Previously required an update.");
      expect(container.textContent).toContain("The saved connection remains switched off.");
      expect(execute).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        request: { action: "state" },
      });
      expect(container.textContent).not.toContain("Check for builds");
      expect(container.textContent).not.toContain("Install");
      await act(async () => {
        settle({
          _tag: "Success",
          value: {
            currency: "unknown",
            state: {
              phase: "blocked",
              message: "Fresh authenticated status",
              capability: { check: true, download: false, install: false },
            },
          },
        });
      });
      expect(container.textContent).toContain("Fresh authenticated status");
      expect(container.textContent).toContain("Source relationship has not been verified.");
      expect(container.textContent).toContain("Check for builds");
      expect(container.textContent).not.toContain("Install");
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
      execute.mockReset();
    }
  });
});
