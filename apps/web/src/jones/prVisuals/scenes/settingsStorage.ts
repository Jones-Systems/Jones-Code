// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.

import * as Effect from "effect/Effect";
import { page } from "vite-plus/test/browser";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { answerRpc, ENVIRONMENT_ID } from "../../../../test/fakeEnvironment";
import type { VisualScene } from "../kit/sdk";

// Named by string: revisions before this read exist without it and never call it.
const GET_INSTALL_COPIES = "server.getInstallCopies";

const checkedAt = "2026-03-12T09:30:00.000Z";
const example = {
  checkedAt,
  status: "proposed",
  copies: {
    offered: 5,
    offeredBytes: 61_300_000_000,
    keptBytes: 12_400_000_000,
    uncovered: 1,
    uncoveredBytes: 12_100_000_000,
  },
  removed: 0,
  removedBytes: 0,
};
const stuck = {
  checkedAt,
  status: "held",
  reason: "Unsettled database retirement; retention held.",
  heldBytes: 73_700_000_000,
  removed: 0,
  removedBytes: 0,
};

export const settingsStorage: VisualScene = {
  id: "settingsStorage",
  title: "Old database copies in Maintenance settings",
  async run(ctx) {
    await ctx.prepare({ width: 1100, height: 620 });
    let status: unknown = example;
    using _copies = answerRpc(GET_INSTALL_COPIES, () => Effect.sync(() => status));
    const app = await ctx.mountApp({
      route: null,
      threads: [],
      serverCapabilities: { storageCleanup: true, installRetention: true, installCopies: true },
    });
    await ctx.waitForVisible('[data-slot="sidebar-inner"]', { label: "the workspace" });

    const show = async (key: string, title: string, text: string) => {
      await app.router.navigate({ to: "/settings/maintenance" });
      const section = await ctx.waitForVisible("#storage-artifacts", {
        label: "maintenance settings",
      });
      const row = page.getByText(text).first();
      if (ctx.side === "after") await ctx.waitForVisible(row, { label: text });
      section.scrollIntoView({ block: "start", behavior: "instant" });
      await ctx.settle();
      await ctx.captureAnchored(key, {
        title,
        anchor: "#storage-artifacts",
        target: row,
        absentOnBaseReason: "The page has no word on saved database copies.",
      });
    };
    await show("offered", "Copies that can be removed", "5 old copies (61.3 GB) can be removed.");
    // The page rereads every 30 seconds; the scene asks at once, where there is something to ask.
    status = stuck;
    const query: typeof serverEnvironment.installCopies | undefined =
      serverEnvironment.installCopies;
    if (query) appAtomRegistry.refresh(query({ environmentId: ENVIRONMENT_ID, input: {} }));
    await show(
      "stuck",
      "Cleanup that is stuck",
      "Cleanup is stuck, so nothing is being removed. An earlier update or install did not finish cleanly.",
    );
  },
};
