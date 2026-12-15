import { afterEach, describe, expect, it, vi } from "vite-plus/test";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function loadPreviewState(path: string, hosted: boolean, electron: boolean) {
  vi.resetModules();
  vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.example.com");
  vi.stubEnv("VITE_HOSTED_APP_CHANNEL", "");
  vi.stubEnv("VITE_HTTP_URL", "");
  vi.stubEnv("VITE_WS_URL", "");
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      location: new URL(path, hosted ? "https://preview.example.com" : "https://local.example.com"),
      ...(electron ? { desktopBridge: {} } : {}),
    }),
  );
  return import("./standaloneQueuePreview");
}

describe("standalone work queue preview", () => {
  it.each([
    ["/work-queue", true, false, true],
    ["/work-queue?sample=1", true, false, true],
    ["/work-queue", false, false, false],
    ["/work-queue", true, true, false],
    ["/", true, false, false],
    ["/welcome", true, false, false],
    ["/connect", true, false, false],
    ["/work-queue/", true, false, false],
    ["/work-queue/other", true, false, false],
  ])("opens %s as the preview: hosted=%s, Electron=%s", async (path, hosted, electron, preview) => {
    const { isStandaloneQueuePreview } = await loadPreviewState(path, hosted, electron);
    expect(isStandaloneQueuePreview(new URL(path, "https://x.example").pathname)).toBe(preview);
  });

  it("opens live Prompts once the app has left the preview", async () => {
    const { isStandaloneQueuePreview } = await loadPreviewState("/work-queue", true, false);
    expect(isStandaloneQueuePreview("/work-queue")).toBe(true);
    expect(isStandaloneQueuePreview("/work-queue")).toBe(true);
    expect(isStandaloneQueuePreview("/welcome")).toBe(false);
    expect(isStandaloneQueuePreview("/work-queue")).toBe(false);
  });
});
