/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "~/index.css";

import ChatMarkdown from "~/components/ChatMarkdown";
import { FileLinkOpenerContext } from "~/components/files/fileLinkOpener";
import { FilePreviewDialogHost, openFileLinkFromChat } from "~/components/files/FilePreviewDialog";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { parseRemoteFileHref } from "./remoteFileLink";
import RemoteFilePreview from "./RemoteFilePreview";

const origin = {
  environmentId: EnvironmentId.make("workstation"),
  threadId: ThreadId.make("remote-file-test"),
};
const destination = EnvironmentId.make("vps:example");
const path = "/home/example/release notes.txt";
const href = `t3-file://v1/${encodeURIComponent(destination)}/${encodeURIComponent(path)}`;

const asset = vi.hoisted(() => ({
  allowed: true,
  read: vi.fn(),
}));
vi.mock(import("~/components/files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: (environmentId, cwd, relativePath) => {
    asset.read(environmentId, cwd, relativePath);
    return {
      data: {
        contents: "Content from the VPS",
        truncated: false,
        byteLength: 20,
        relativePath: relativePath ?? "",
      },
      error: null,
      readError: null,
      isFile: true,
      isNotFile: false,
      isPending: false,
      changedOnDisk: false,
      isOverwriting: false,
      refresh: () => {},
    };
  },
}));
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: asset.allowed, isPending: false, error: null }),
}));

function OpenReference() {
  const surface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, origin),
  );
  return (
    <>
      <ChatMarkdown text={`[Release notes](${href})`} cwd="/same/repo" threadRef={origin} />
      {surface?.kind === "remote-file" ? (
        <aside aria-label="Files">
          <RemoteFilePreview {...surface.target} />
        </aside>
      ) : null}
    </>
  );
}

// The chat, which hosts the file dialog. The thread has no project, so no local file could open.
function ChatWithFileDialog() {
  return (
    <AppAtomRegistryProvider>
      <FileLinkOpenerContext value={openFileLinkFromChat}>
        <OpenReference />
        <FilePreviewDialogHost
          threadRef={origin}
          panelOnThreadPage={false}
          workspaceRoot={undefined}
          projectName={null}
          projectId={undefined}
          composerDraftTarget={origin}
          keybindings={[]}
          availableEditors={[]}
          pendingSurfaceIds={new Set()}
          onPendingChange={() => {}}
          workspaceMutationId={null}
        />
      </FileLinkOpenerContext>
    </AppAtomRegistryProvider>
  );
}

function applyClientSettings(stack: DisposableStack, settings: typeof DEFAULT_CLIENT_SETTINGS) {
  const previous = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests(settings);
}

it("opens the cited computer's file in the chat's dialog by default, then in the panel", async () => {
  using stack = new DisposableStack();
  applyClientSettings(stack, DEFAULT_CLIENT_SETTINGS);
  asset.allowed = true;
  asset.read.mockClear();
  useRightPanelStore.setState({ byThreadKey: {} });
  await using screen = await render(<ChatWithFileDialog />);

  await screen.getByRole("button", { name: "Release notes" }).click();
  const dialog = page.getByRole("dialog", { name: path });
  await expect.element(dialog.getByText("Content from the VPS")).toBeVisible();
  expect(asset.read).toHaveBeenCalledWith(destination, "/", path);
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, origin),
  ).toBeNull();

  await dialog.getByRole("button", { name: "Open in panel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  const panel = screen.getByRole("complementary", { name: "Files" });
  await expect.element(panel.getByText("Content from the VPS")).toBeVisible();
});

it("opens the cited computer's file in the panel when file links open there", async () => {
  using stack = new DisposableStack();
  applyClientSettings(stack, { ...DEFAULT_CLIENT_SETTINGS, fileLinkOpenTarget: "panel" });
  asset.allowed = true;
  useRightPanelStore.setState({ byThreadKey: {} });
  await using screen = await render(<ChatWithFileDialog />);

  await screen.getByRole("button", { name: "Release notes" }).click();
  await expect.element(screen.getByRole("complementary", { name: "Files" })).toBeVisible();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("opens the cited computer's file on click without fetching it in the conversation", async () => {
  asset.allowed = true;
  asset.read.mockClear();
  useRightPanelStore.setState({ byThreadKey: {} });
  await using screen = await render(<OpenReference />);

  expect(asset.read).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Release notes" }).click();
  await expect.element(screen.getByRole("complementary", { name: "Files" })).toBeVisible();
  await expect.element(screen.getByText("Content from the VPS")).toBeVisible();
  expect(asset.read).toHaveBeenCalledWith(destination, "/", path);
  expect(asset.read.mock.calls.every(([environmentId]) => environmentId === destination)).toBe(
    true,
  );
});

it("does not request an asset when the target computer withholds filesystem access", async () => {
  asset.allowed = false;
  asset.read.mockClear();
  useRightPanelStore.setState({ byThreadKey: {} });
  await using screen = await render(<OpenReference />);

  await screen.getByRole("button", { name: "Release notes" }).click();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("This computer does not grant file read access.");
  expect(asset.read).not.toHaveBeenCalled();
});

it("accepts encoded absolute paths and refuses relative, malformed and network paths", () => {
  expect(parseRemoteFileHref(href)).toEqual({ environmentId: destination, absolutePath: path });
  for (const absolutePath of ["/a", "C:\\work\\file.md", "/home/a#b.md"]) {
    expect(
      parseRemoteFileHref(`t3-file://v1/exact/${encodeURIComponent(absolutePath)}`),
    ).toMatchObject({ environmentId: "exact", absolutePath });
  }
  for (const path of [
    "../file",
    "C:file.md",
    "//server/share/file",
    "\\\\server\\share\\file",
    "%",
    "/directory/",
    "/path\0bad",
  ]) {
    expect(parseRemoteFileHref(`t3-file://v1/exact/${encodeURIComponent(path)}`)).toBeNull();
  }
  expect(parseRemoteFileHref("t3-file://v1/exact/%2Ffile%ZZ")).toBeNull();
});
