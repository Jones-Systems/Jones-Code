import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import * as entities from "../../state/entities";
import * as previewState from "../../previewStateStore";
import { previewRuntimeFor } from "../../browser/previewRuntime";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { reopenClosedView } from "../../reopenClosedView";
import { openTerminalLinkInPreview } from "../../components/preview/openTerminalLinkInPreview";
import { openPreviewSession } from "../../components/preview/openPreviewSession";

const environmentId = EnvironmentId.make("remote");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };
beforeEach(() => {
  vi.restoreAllMocks();
  previewState.resetPreviewStateForTests();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, browserLinkTarget: "app" });
  vi.spyOn(entities, "readEnvironmentSupportsServerBrowser").mockReturnValue(true);
  vi.spyOn(previewState, "isPreviewSupportedInRuntime").mockReturnValue(true);
});

it("keeps blank, external and named-profile tabs on the remote server", async () => {
  expect(previewRuntimeFor(environmentId)).toBe("server");
  for (const url of [
    "https://example.org",
    "https://localhost.example.org",
    "https://localhost@example.org",
    "bad input",
  ]) {
    expect(previewRuntimeFor(environmentId, { url })).toBe("server");
  }
  for (const host of ["localhost", "127.0.0.1", "[::1]", "foo.localhost"]) {
    const url = "http://" + host + ":3000/";
    expect(previewRuntimeFor(environmentId, { url })).toBeUndefined();
    expect(previewRuntimeFor(environmentId, { url, managedProfile: true })).toBe("server");
  }
  const openPreview = vi.fn(async () => AsyncResult.failure<never, string>(Cause.fail("offline")));
  await openPreviewSession({
    threadRef,
    openPreview,
    profileId: "office",
    url: "http://localhost:3000",
  });
  expect(openPreview).toHaveBeenCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ runtime: "server" }) }),
  );
  vi.spyOn(entities, "readEnvironmentSupportsServerBrowser").mockReturnValue(false);
  expect(previewRuntimeFor(environmentId)).toBeUndefined();
});

it("preserves the runtime of a closed server tab even for localhost", async () => {
  const snapshot = {
    threadId: threadRef.threadId,
    tabId: "old",
    runtime: "server",
    navStatus: { _tag: "Success", url: "http://localhost:3000/", title: "Example" },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-12-20",
  } as const;
  const openPreview = vi.fn(async () => AsyncResult.success({ ...snapshot, tabId: "new" }));
  await reopenClosedView(
    { kind: "browser", threadRef, snapshot },
    { openPreview, workspaceAvailable: true },
  );
  expect(openPreview).toHaveBeenCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ runtime: "server" }) }),
  );
});

it("does not redirect a failed remote terminal link to the client", async () => {
  using _error = vi.spyOn(console, "error").mockImplementation(() => {});
  const fallbackToBrowser = vi.fn();
  const openPreview = vi.fn(async () => AsyncResult.failure<never, string>(Cause.fail("offline")));
  await openTerminalLinkInPreview({
    threadRef,
    openPreview,
    url: "https://example.org/",
    fallbackToBrowser,
    forceBrowser: false,
  });
  expect(openPreview).toHaveBeenCalledOnce();
  expect(fallbackToBrowser).not.toHaveBeenCalled();
});
