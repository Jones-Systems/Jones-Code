// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.

// A thread with changes and its right panel open on the diff: the chat and the changed files
// side by side. It is the baseline frame for any change to the split layout, the right panel's
// chrome, or how the diff renders.
import { page } from "vite-plus/test/browser";

import type { SeedDiffFile } from "../kit/envAdapter";
import type { VisualScene } from "../kit/sdk";

const DIFF_FILES: ReadonlyArray<SeedDiffFile> = [
  {
    path: "apps/web/src/components/sidebarWidth.ts",
    ops: [
      [" ", "export const SIDEBAR_MIN_WIDTH = 220;"],
      ["-", "export const SIDEBAR_MAX_WIDTH = 420;"],
      ["+", "export const SIDEBAR_MAX_WIDTH = 480;"],
      [" ", ""],
      ["-", "export function clampSidebarWidth(next: number) {"],
      ["-", "  return next;"],
      ["+", "export function clampSidebarWidth(next: number): number {"],
      ["+", "  return Math.min(Math.max(next, SIDEBAR_MIN_WIDTH), SIDEBAR_MAX_WIDTH);"],
      [" ", "}"],
    ],
  },
  {
    path: "apps/web/src/components/SidebarResizeHandle.tsx",
    ops: [
      [" ", 'import { useCallback } from "react";'],
      ["+", 'import { clampSidebarWidth } from "./sidebarWidth";'],
      [" ", ""],
      [" ", "export function SidebarResizeHandle(props: { onResize: (width: number) => void }) {"],
      ["-", "  const onMove = useCallback((x: number) => props.onResize(x), [props]);"],
      [
        "+",
        "  const onMove = useCallback((x: number) => props.onResize(clampSidebarWidth(x)), [props]);",
      ],
      ["+", "  // Clamped here, so a drag past either edge stops at the limit."],
      ["+", "  return null;"],
      [" ", "}"],
    ],
  },
];

/** Whether `needle` is rendered anywhere in the document, inside open shadow roots too. */
function documentShows(needle: string): boolean {
  const visit = (root: Element | ShadowRoot): boolean => {
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot !== null && visit(element.shadowRoot)) return true;
    }
    return (root.textContent ?? "").includes(needle);
  };
  return visit(document.body);
}

export const rightPanelAndDiff: VisualScene = {
  id: "rightPanelAndDiff",
  title: "Right panel: chat beside the diff",
  async run(ctx) {
    await ctx.prepare({ width: 1440, height: 900, theme: ctx.theme });

    const threadId = `right-panel-${ctx.theme}`;
    await ctx.mountApp({
      threads: [
        {
          id: threadId,
          title: "Clamp the sidebar width",
          exchanges: [
            {
              user: "Make dragging the sidebar edge stop at the limits instead of jumping.",
              assistant:
                "Done. The drag now stops at the minimum and maximum width, and the maximum " +
                "grew a little.\n\n- raised the maximum width\n- clamped every resize in one place",
            },
          ],
        },
      ],
      route: { threadId },
      diff: { branch: "feature/sidebar-width", baseRef: "main", files: DIFF_FILES },
      rightPanel: { threadId, kind: "diff" },
    });

    await ctx.waitForVisible("[data-right-panel-tabbar]", { label: "the right panel's tab bar" });
    await ctx.waitForVisible(page.getByRole("textbox", { name: /^Message /i }).first(), {
      label: "the composer",
    });
    // A blank or loading diff is no evidence; wait for the seeded file, or fail with that.
    await ctx.waitUntil(
      "the diff panel to render the seeded changed file",
      () => documentShows("sidebarWidth.ts"),
      { timeoutMs: 25_000 },
    );
    // The diff's syntax highlighting runs in a worker after the rows appear.
    await ctx.settle(1_200);

    await ctx.capture("chat-and-diff", {
      title: "Right panel: chat beside the branch diff",
    });
  },
};
