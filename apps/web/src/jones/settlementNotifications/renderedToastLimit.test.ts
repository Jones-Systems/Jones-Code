import { describe, expect, it } from "vite-plus/test";

import { limitRenderedToasts } from "./renderedToastLimit";

const toast = (
  id: string,
  options: { limited?: boolean; transitionStatus?: "starting" | "ending" } = {},
) => ({ id, ...options });

describe("limitRenderedToasts", () => {
  it("shows a rendered toast that the store limited for unrendered toasts", () => {
    // The store counted three newer toasts scoped to other threads, which the surface omits.
    const rendered = limitRenderedToasts([toast("settled", { limited: true })]);
    expect(rendered).toEqual([{ id: "settled", limited: false }]);
  });

  it("limits rendered toasts newest first, skipping toasts that are closing", () => {
    const rendered = limitRenderedToasts([
      toast("newest"),
      toast("closing", { transitionStatus: "ending" }),
      toast("second"),
      toast("third"),
      toast("oldest"),
    ]);
    expect(rendered.map((entry) => [entry.id, entry.limited ?? false])).toEqual([
      ["newest", false],
      ["closing", false],
      ["second", false],
      ["third", false],
      ["oldest", true],
    ]);
  });

  it("keeps toast objects whose flag is unchanged", () => {
    const front = toast("front", { limited: false });
    const hidden = toast("hidden", { limited: true });
    const rendered = limitRenderedToasts([front, hidden], 1);
    expect(rendered[0]).toBe(front);
    expect(rendered[1]).toBe(hidden);
  });
});
