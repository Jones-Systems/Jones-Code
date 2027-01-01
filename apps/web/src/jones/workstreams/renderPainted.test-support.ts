import type { ReactNode } from "react";
import { render, type RenderOptions, type Screen } from "../../../test/render";

const nextPaint = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });

/**
 * `render`, then waits for the first painted frame. The browser skips `content-visibility: auto`
 * Workstream groups until then, so `elementFromPoint` and row positions are wrong for a gesture
 * that starts earlier. A person cannot act before that frame.
 */
export async function renderPainted(ui: ReactNode, options?: RenderOptions): Promise<Screen> {
  const screen = await render(ui, options);
  const rerender = screen.rerender;
  await nextPaint();
  return Object.assign(screen, {
    rerender: async (next: ReactNode) => {
      await rerender(next);
      await nextPaint();
    },
  });
}
