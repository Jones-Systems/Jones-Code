import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestDetailView,
  PullRequestDiffResult,
  PullRequestRef,
} from "@t3tools/contracts/pullRequest";
import type { PullRequestReviewGuide } from "@t3tools/contracts/pullRequestReviewGuide";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { FileDiffMetadata } from "@pierre/diffs";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

const guideDiffFiles = vi.hoisted(() => new Map<string, FileDiffMetadata>());
vi.mock(import("./guide/useReviewGuideWriter"), () => ({ useReviewGuideWriter: vi.fn() }));
vi.mock(import("./guide/useGuideDiffFiles"), () => ({
  useGuideDiffFiles: () => ({
    files: guideDiffFiles,
    loading: false,
    error: null,
    retry: () => {},
  }),
}));
const { diffAtom, shown } = await vi.hoisted(async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const shown = { addition: "after()" };
  return {
    shown,
    diffAtom: Atom.make(() =>
      AsyncResult.success<PullRequestDiffResult>({
        patch: [
          "diff --git a/a.ts b/a.ts",
          "index 1111111..2222222 100644",
          "--- a/a.ts",
          "+++ b/a.ts",
          "@@ -1,3 +1,3 @@",
          "-before()",
          `+${shown.addition}`,
          " one()",
          " two()",
          "",
        ].join("\n"),
        truncated: false,
        nextCursor: null,
      }),
    ),
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const command = vi.fn();
  return { ...(await original()), useAtomCommand: (() => command) as never };
});
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    pullRequestEnvironment: { ...actual.pullRequestEnvironment, diff: (() => diffAtom) as never },
  };
});
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "../../state/server";
import type { ChatComposerHandle } from "../chat/ChatComposer";
import { useChatShortcuts } from "../chat/useChatShortcuts";
import { useReviewGuideWriter } from "./guide/useReviewGuideWriter";
import PullRequestCodeTab from "./PullRequestCodeTab";
import { PullRequestGuideTab } from "./PullRequestGuideTab";
import { pullRequestReviewKey, usePullRequestReviewStore } from "./pullRequestReviewStore";

const reference: PullRequestRef = {
  projectId: ProjectId.make("project"),
  repository: "owner/repo",
  number: 1,
};

const threeStopGuide: PullRequestReviewGuide = {
  headSha: "head",
  generatedAt: "2026-11-07T00:00:00.000Z",
  modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" } as never,
  stops: ["First", "Second", "Third"].map((title) => ({
    title,
    summary: `Prose for the ${title.toLowerCase()} stop.`,
    attention: null,
    excerpts: [],
    files: [],
    notes: [],
    questions: [],
  })),
};

const getShortcutContext = () => ({
  terminalFocus: false,
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  isWeb: true,
  isDesktop: false,
  modelPickerOpen: false,
});

function ChatBeside({
  composerKeys,
  maximizedAway,
}: {
  composerKeys: string[];
  maximizedAway: boolean;
}) {
  useChatShortcuts({
    enabled: true,
    keybindings: [],
    scriptKeybindings: [],
    getShortcutContext,
    threadFindActive: false,
    composerRef: {
      current: {
        insertTextAtEnd: (key: string) => {
          composerKeys.push(key);
          return true;
        },
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: {},
    fallback: () => undefined,
  });
  return <div data-chat-column-maximized-away={maximizedAway ? "true" : "false"} />;
}

it("steps with J and K beside a chat, also after a stop button or while the chat is maximized away", async () => {
  vi.mocked(useReviewGuideWriter).mockReturnValue({
    query: { isPending: false, error: null } as never,
    data: { guide: threeStopGuide, run: null, currentHeadSha: "head" },
    running: false,
    canWrite: false,
    write: async () => {},
  });
  const composerKeys: string[] = [];

  const tree = (maximizedAway: boolean) => (
    <>
      <ChatBeside composerKeys={composerKeys} maximizedAway={maximizedAway} />
      <PullRequestGuideTab
        environmentId={EnvironmentId.make("environment")}
        reference={reference}
        title="Test pull request"
        workspaceRoot="/workspace"
        active
        getShortcutContext={getShortcutContext}
        canComment={false}
        rangeComments={false}
        completionScope={null}
        onAskAboutLines={null}
        onAskAboutStop={null}
        onFinishReview={null}
        onOpenFile={() => {}}
      />
    </>
  );
  await using screen = await render(tree(true));

  await userEvent.keyboard("j");
  await expect.element(screen.getByText("Prose for the second stop.")).toBeVisible();
  await screen.rerender(tree(false));
  await userEvent.click(screen.getByText("Prose for the second stop."));
  await userEvent.keyboard("k");
  await expect.element(screen.getByText("Prose for the first stop.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Next stop" }));
  await userEvent.keyboard("j");
  await expect.element(screen.getByText("Prose for the third stop.")).toBeVisible();
  await userEvent.keyboard("k");
  await expect.element(screen.getByText("Prose for the second stop.")).toBeVisible();
  (document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent("keydown", { key: "J", bubbles: true, cancelable: true, composed: true }),
  );
  await expect.element(screen.getByText("Prose for the third stop.")).toBeVisible();
  // The K key on a Russian layout.
  (document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "л",
      code: "KeyK",
      bubbles: true,
      cancelable: true,
      composed: true,
    }),
  );
  await expect.element(screen.getByText("Prose for the second stop.")).toBeVisible();
  await userEvent.keyboard("a");
  expect(composerKeys).toEqual(["a"]);
});

it("leaves a non-Latin key to a shortcut configured on it", async () => {
  vi.mocked(useReviewGuideWriter).mockReturnValue({
    query: { isPending: false, error: null } as never,
    data: { guide: threeStopGuide, run: null, currentHeadSha: "head" },
    running: false,
    canWrite: false,
    write: async () => {},
  });
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "j", command: "rightPanel.toggle", when: "rightPanelOpen" },
  ]);
  const get = appAtomRegistry.get.bind(appAtomRegistry);
  using _keybindings = vi
    .spyOn(appAtomRegistry, "get")
    .mockImplementation(((atom: Parameters<typeof get>[0]) =>
      atom === primaryServerKeybindingsAtom ? keybindings : get(atom)) as typeof get);
  await using screen = await render(
    <PullRequestGuideTab
      environmentId={EnvironmentId.make("environment")}
      reference={{ ...reference, number: 2 }}
      title="Test pull request"
      workspaceRoot="/workspace"
      active
      getShortcutContext={() => ({ ...getShortcutContext(), rightPanelOpen: true })}
      canComment={false}
      rangeComments={false}
      completionScope={null}
      onAskAboutLines={null}
      onAskAboutStop={null}
      onFinishReview={null}
      onOpenFile={() => {}}
    />,
  );
  await expect.element(screen.getByText("Prose for the first stop.")).toBeVisible();

  // The thread's own panel state decides the binding, and a focused button skips the composer.
  const russianJ = new KeyboardEvent("keydown", {
    key: "о",
    code: "KeyJ",
    bubbles: true,
    cancelable: true,
  });
  const nextStop = screen.getByRole("button", { name: "Next stop" }).element();
  (nextStop as HTMLElement).focus();
  nextStop.dispatchEvent(russianJ);
  expect(russianJ.defaultPrevented).toBe(false);
  await expect.element(screen.getByText("Prose for the first stop.")).toBeVisible();
});

const detail: PullRequestDetailView = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Test pull request",
  body: "",
  url: "https://github.com/owner/repo/pull/1",
  author: { login: "author", name: null, avatarUrl: null },
  viewer: "author",
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  headBranch: "feature",
  baseBranch: "main",
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    diff: true,
    comment: false,
    search: true,
    actions: [],
    mergeMethods: [],
    review: { inlineComment: true, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: false, comment: false },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
};

async function openCodeTab() {
  shown.addition = "after()";
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  const environmentId = EnvironmentId.make(expect.getState().currentTestName ?? "environment");
  const tab = (refreshes: number, number = 1) => {
    const shownDetail = { ...detail, number };
    return (
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={environmentId}
        reference={shownDetail}
        detail={shownDetail}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
        backgroundRefreshToken={refreshes}
      />
    );
  };
  const container = document.createElement("div");
  container.className = "grid h-[700px] w-[900px]";
  const screen = await render(tab(0), { container });
  const input = screen.getByRole("textbox", { name: "Comment on lines a.ts:1" });
  const pickFirstLine = async () => {
    const header = screen.getByText("a.ts", { exact: true }).first();
    await expect.element(header).toBeVisible();
    const root = header.element().getRootNode() as ShadowRoot;
    await userEvent.click(root.querySelector<HTMLElement>('[data-column-number="1"]')!);
    await expect.element(input).toBeVisible();
  };
  return {
    screen,
    tab,
    input,
    pickFirstLine,
    async [Symbol.asyncDispose]() {
      await screen[Symbol.asyncDispose]();
      usePullRequestReviewStore.getState().clear(pullRequestReviewKey(detail));
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
}

describe("a line comment in the code tab", () => {
  it("brings back a half-typed line comment after a push changed its file", async () => {
    await using opened = await openCodeTab();
    const { screen, tab, input, pickFirstLine } = opened;
    await pickFirstLine();
    await input.fill("Unsent review note");

    shown.addition = "pushed()";
    await screen.rerender(tab(1));
    await expect.element(screen.getByText("pushed()", { exact: true })).toBeVisible();
    await expect.element(input).not.toBeInTheDocument();

    await pickFirstLine();
    await expect.element(input).toHaveValue("Unsent review note");
  });

  it("brings back a half-typed line comment after the whitespace view changed", async () => {
    await using opened = await openCodeTab();
    const { screen, input, pickFirstLine } = opened;
    await pickFirstLine();
    await input.fill("Unsent review note");

    await screen.getByRole("button", { name: "Show whitespace changes" }).click();
    await expect.element(input).not.toBeInTheDocument();

    await pickFirstLine();
    await expect.element(input).toHaveValue("Unsent review note");
  });

  it("keeps a half-typed line comment with its own pull request", async () => {
    await using opened = await openCodeTab();
    const { screen, tab, input, pickFirstLine } = opened;
    await pickFirstLine();
    await input.fill("Unsent review note");

    await screen.rerender(tab(0, 2));
    await expect.element(input).not.toBeInTheDocument();
    await pickFirstLine();
    await expect.element(input).toHaveValue("");

    await screen.rerender(tab(0, 1));
    await expect.element(input).not.toBeInTheDocument();
    await pickFirstLine();
    await expect.element(input).toHaveValue("Unsent review note");
  });

  it.each(["Cancel", "Add to review"])("starts empty again after %s", async (action) => {
    await using opened = await openCodeTab();
    const { screen, input, pickFirstLine } = opened;
    await pickFirstLine();
    await input.fill("Finished note");
    await screen.getByRole("button", { name: action, exact: true }).click();
    await expect.element(input).not.toBeInTheDocument();

    await pickFirstLine();
    await expect.element(input).toHaveValue("");
  });
});
