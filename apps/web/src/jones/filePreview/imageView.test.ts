import { expect, it } from "vite-plus/test";
import { imageFit, shouldResetImageZoom } from "./imageView";

it("fits panels independently of the window and preserves SVG upscaling", () => {
  const input = {
    naturalSize: { width: 100, height: 50 },
    viewerSize: { width: 1280, height: 800 },
    panelSize: { width: 400, height: 200 },
    layout: "panel" as const,
    maxHeight: 640,
    mimeType: undefined,
  };
  expect(imageFit(input)).toBe(1);
  expect(imageFit({ ...input, mimeType: "image/svg+xml" })).toBe(4);
  expect(imageFit({ ...input, panelSize: { width: 40, height: 20 } })).toBe(0.4);
  expect(imageFit({ ...input, panelSize: { width: 0, height: 0 } })).toBe(0);
  expect(
    imageFit({
      ...input,
      layout: "dialog",
      viewerSize: { width: 100, height: 100 },
      maxHeight: 50,
    }),
  ).toBe(0.92);
});

it("preserves zoom on initial panel measurement and resets on subsequent resizes", () => {
  const viewerSize = { width: 1280, height: 800 };
  const unmeasured = { viewerSize, panelSize: { width: 0, height: 0 }, layout: "panel" as const };
  const measured = { viewerSize, panelSize: { width: 468, height: 528 }, layout: "panel" as const };
  const resized = { viewerSize, panelSize: { width: 308, height: 528 }, layout: "panel" as const };

  expect(shouldResetImageZoom(unmeasured, measured)).toBe(false);
  expect(
    shouldResetImageZoom({ ...unmeasured, panelSize: { width: 468, height: 0 } }, measured),
  ).toBe(false);
  expect(
    shouldResetImageZoom(measured, { ...measured, panelSize: { width: 468, height: 528 } }),
  ).toBe(false);
  expect(shouldResetImageZoom(measured, resized)).toBe(true);
  expect(shouldResetImageZoom(measured, { ...measured, layout: "dialog" })).toBe(true);
  expect(
    shouldResetImageZoom(measured, { ...measured, viewerSize: { width: 1024, height: 768 } }),
  ).toBe(true);
});
