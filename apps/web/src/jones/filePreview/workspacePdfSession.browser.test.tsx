/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useDiffPanelStore } from "~/diffPanelStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { act, render } from "../../../test/render";
import DiffPanel from "../../components/DiffPanel";
import { BrowserDocumentFrame } from "../../components/files/BrowserDocumentFrame";
import "../../components/files/fileSaveSessions";
import {
  confirmProjectFileQueryData,
  setProjectFileQueryData,
} from "../../components/files/projectFilesQueryState";

it("preserves the no-retry native PDF route and pins its grant until the revision changes", async () => {
  using _native = vi.spyOn(navigator, "pdfViewerEnabled", "get").mockReturnValue(true);
  const urls = ["original", "renewed", "changed"].map((text) =>
    URL.createObjectURL(new Blob(["%PDF-1.4 " + text], { type: "application/pdf" })),
  );
  using _urls = { [Symbol.dispose]: () => urls.forEach(URL.revokeObjectURL) };
  const view = (src: string, revision: string) => (
    <BrowserDocumentFrame
      pdf
      title="Native PDF"
      src={src}
      documentId="native-resource"
      documentKey={revision}
    />
  );
  await using screen = await render(view(urls[0]!, "one"));
  const iframe = screen.container.querySelector("iframe");
  expect(iframe).not.toBeNull();
  expect(iframe!.src).toBe(`${urls[0]}#navpanes=0&view=FitH`);
  await screen.rerender(view(urls[1]!, "one"));
  expect(screen.container.querySelector("iframe")).toBe(iframe);
  expect(iframe!.src).toBe(`${urls[0]}#navpanes=0&view=FitH`);
  await screen.rerender(view(urls[2]!, "two"));
  expect(screen.container.querySelector("iframe")).not.toBe(iframe);
  expect(screen.container.querySelector("iframe")!.src).toBe(`${urls[2]}#navpanes=0&view=FitH`);
});

const { loads } = vi.hoisted(() => ({ loads: [] as string[] }));
vi.mock(import("../../components/files/PdfPreview"), async () => {
  const { useEffect } = await import("react");
  return {
    default: (props: Parameters<typeof import("../../components/files/PdfPreview").default>[0]) => {
      const position =
        typeof props.initialPosition === "function"
          ? props.initialPosition()
          : props.initialPosition;
      useEffect(() => {
        loads.push(props.src);
      }, [props.src]);
      return (
        <button
          onClick={() =>
            props.onPositionChange?.({ page: 2, offset: 90, left: 40, zoomPercent: 150 })
          }
        >
          {JSON.stringify(position)}
        </button>
      );
    },
  };
});

import { createWorkspacePdfSession } from "./workspacePdfSession";

it("bridges resource position across grant renewal and revision remounts without using the native plugin", async () => {
  using _native = vi.spyOn(navigator, "pdfViewerEnabled", "get").mockReturnValue(true);
  loads.length = 0;
  const session = createWorkspacePdfSession("environment/thread/resource");
  const view = (src: string, revision: string) => {
    session.selectRevision(revision);
    const load = session.load(src);
    return (
      <BrowserDocumentFrame
        pdf
        title="Owned PDF"
        src={load.src}
        documentId={session.resourceId}
        documentKey={`${revision}:${load.generation}`}
        pdfSession={session}
        onRetry={() => {}}
      />
    );
  };
  // Keep the cold mock import out of the first load assertion's polling window.
  await import("../../components/files/PdfPreview");
  await using screen = await render(view("first-grant", "one"));
  await vi.waitFor(() => expect(loads).toEqual(["first-grant"]));
  expect(screen.container.querySelector("iframe")).toBeNull();
  await act(() => screen.container.querySelector("button")!.click());
  await screen.rerender(view("renewed-grant", "one"));
  expect(loads).toEqual(["first-grant"]);
  await screen.rerender(<div>Authorization unavailable</div>);
  await screen.rerender(view("renewed-grant", "one"));
  await vi.waitFor(() => expect(loads).toEqual(["first-grant", "first-grant"]));
  expect(screen.container.textContent).toContain('"offset":90');
  await screen.rerender(view("changed-grant", "two"));
  await vi.waitFor(() => expect(loads).toEqual(["first-grant", "first-grant", "changed-grant"]));
  expect(screen.container.textContent).toContain('"page":2');
  expect(screen.container.textContent).toContain('"zoomPercent":150');
});

it("asks before a reload drops typed text, until its save is confirmed", () => {
  const file = [EnvironmentId.make("unsaved-file-reload"), "/workspace", "README.md"] as const;
  const reloadAsks = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  expect(reloadAsks()).toBe(false);

  setProjectFileQueryData(...file, "typed", "read");
  expect(reloadAsks()).toBe(true);

  confirmProjectFileQueryData(...file, "typed");
  expect(reloadAsks()).toBe(false);
});

// Two repositories of a project can change the same path.
const threadRef = {
  environmentId: EnvironmentId.make("diff-comments"),
  threadId: ThreadId.make("thread"),
};
const cwd = "/worktree";
const changedPath = "package.json";
const source = {
  id: "unstaged",
  kind: "working-tree",
  title: "Changes",
  baseRef: null,
  headRef: null,
  diff: `diff --git a/${changedPath} b/${changedPath}\n--- a/${changedPath}\n+++ b/${changedPath}\n@@ -1 +1 @@\n-before\n+after\n`,
  diffHash: "hash",
  truncated: false,
  patchesDeferred: true,
  files: [{ path: changedPath, previousPath: null, additions: 1, deletions: 1 }],
};
const success = <A,>(value: A) => Atom.make(AsyncResult.success(value));
const review = {
  diffPreview: success({
    cwd,
    generatedAt: DateTime.makeUnsafe("2026-10-30T00:00:00Z"),
    sources: [source],
  }),
  patch: success(source),
  status: success({
    isRepo: true,
    refName: "dev",
    workingTree: { rootPath: cwd, files: [], insertions: 0, deletions: 0 },
    pr: null,
  }),
  refs: success({ isRepo: true, nextCursor: null, totalCount: 0, refs: [] }),
  commits: success({ commits: [], truncated: false }),
  config: Atom.make(null),
  workspace: { projectId: ProjectId.make("project"), worktreePath: cwd },
  detail: { projection: { checkpoints: [], checkpointScopes: [] } },
  none: [],
  empty: { data: null, error: null, isPending: false },
  project: {},
  taskFolder: null as Atom.Atom<unknown> | null,
};
vi.mock(import("~/state/review"), () => ({
  reviewEnvironment: {
    diffPreview: () => review.diffPreview,
    branchCommits: () => review.commits,
    diffFilePatch: () => review.patch,
    diffFileContents: {},
  } as never,
}));
vi.mock(import("~/state/vcs"), async (original) => ({
  ...(await original()),
  vcsEnvironment: { status: () => review.status, listRefs: () => review.refs } as never,
}));
vi.mock(import("~/state/server"), async (original) => ({
  ...(await original()),
  serverEnvironment: { configValueAtom: () => review.config } as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useThreadWorkspace: () => review.workspace,
  useProject: () => review.project as never,
  useThreadCheckpointSummaries: () => review.none,
  useQuietThreadVisibleTurnItems: () => review.none,
  useQuietThreadProjection: () => review.detail as never,
  useEnvironmentSupportsReviewFileGroups: () => true,
}));
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
  filesystemEnvironment: { taskFolder: () => review.taskFolder } as never,
}));
vi.mock(import("~/state/queries"), async (original) => ({
  ...(await original()),
  useCheckpointDiff: () => review.empty as never,
  useTurnItemDetail: () => review.empty as never,
}));
vi.mock(import("../../components/diffs/DiffCommentAnnotation"), () => ({
  DiffCommentAnnotation: ({ kind, onComment }) =>
    kind === "draft" ? (
      <button onClick={() => onComment?.("Check this")}>Submit comment</button>
    ) : (
      <p>Saved comment</p>
    ),
}));

/** Comments on the changed line of `repository`, or of the thread's folder. */
async function commentOnChange(repository: string | null) {
  review.project = {
    workspaceRoot: "/project",
    repositoryIdentity: null,
    ...(repository === null ? {} : { trackedFolders: [{}] }),
  };
  const repositories =
    repository === null
      ? []
      : [{ repositoryPath: repository, name: "api", worktreePath: repository }];
  review.taskFolder = success({ taskFolder: { root: cwd, repositories } });
  const drafts = useComposerDraftStore.getState();
  const showRepository = (path: string | null) =>
    useDiffPanelStore.getState().selectGitRepository(threadRef, path);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  drafts.setReviewComments(threadRef, []);
  useDiffPanelStore.getState().selectGitScope(threadRef, "unstaged");
  showRepository(repository);
  const screen = await render(
    <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
      <DiffPanel
        threadRef={threadRef}
        composerDraftTarget={threadRef}
        workspaceMutationId={null}
        visible
      />
    </div>,
  );
  const addedLine = screen.getByText("after", { exact: true });
  const placed = screen.getByText("Saved comment");
  await expect.element(addedLine).toBeVisible();
  await userEvent.hover(addedLine);
  const gutterButton = await vi.waitFor(() => {
    const button = screen.container
      .querySelector("diffs-container")
      ?.shadowRoot?.querySelector<HTMLButtonElement>("[data-utility-button]");
    expect(button).not.toBeNull();
    return button!;
  });
  await userEvent.click(gutterButton);
  await userEvent.click(screen.getByRole("button", { name: "Submit comment" }));
  await expect.element(placed).toBeVisible();
  const comments = () =>
    useComposerDraftStore.getState().getComposerDraft(threadRef)?.reviewComments ?? [];
  return {
    placed,
    comments,
    /** Rewrites the comment the way it was saved before comments named their repository. */
    saveAsBefore: () =>
      act(() =>
        drafts.setReviewComments(threadRef, [
          { ...comments()[0]!, sectionId: "unstaged", filePath: changedPath },
        ]),
      ),
    async show(path: string | null) {
      await act(() => showRepository(path));
      await expect.element(addedLine).toBeVisible();
    },
    async [Symbol.asyncDispose]() {
      await screen[Symbol.asyncDispose]();
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
}

it("names a comment's file by its repository, and keeps it off the thread folder's file", async () => {
  await using panel = await commentOnChange(`${cwd}/api`);
  expect(panel.comments().map((comment) => comment.filePath)).toEqual([`api/${changedPath}`]);

  await panel.show(null);
  expect(panel.placed.elements()).toEqual([]);
});

it("keeps an older comment in the composer when two repositories could be meant", async () => {
  await using panel = await commentOnChange(`${cwd}/api`);
  await panel.saveAsBefore();
  const saved = panel.comments();

  for (const repository of [`${cwd}/api`, null]) {
    await panel.show(repository);
    expect(panel.placed.elements()).toEqual([]);
  }
  expect(saved).toHaveLength(1);
  expect(panel.comments()).toEqual(saved);
});

it("still places an older comment in the thread's only repository", async () => {
  await using panel = await commentOnChange(null);
  await panel.saveAsBefore();

  await expect.element(panel.placed).toBeVisible();
});
