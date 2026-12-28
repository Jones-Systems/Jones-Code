/* oxlint-disable t3code/no-untranslated-copy -- test-only button text */
import { RouterContextProvider } from "@tanstack/react-router";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { DesktopSuperwhisperBridge } from "@t3tools/contracts/jones/superwhisper";
import type { UserInputQuestion } from "@t3tools/contracts/providerRuntime";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import { useState, type ReactNode } from "react";
import { expect, vi } from "vite-plus/test";
import { page, userEvent, type Locator } from "vite-plus/test/browser";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { useComposerDraftStore } from "~/composerDraftStore";
import { releaseAttachmentUpload, useAttachmentUploadStore } from "~/lib/attachmentUploadQueue";
import { imageContextReference } from "~/lib/composerContextRecords";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import * as fake from "../../../test/fakeEnvironment";
import { act, render, stubGlobal } from "../../../test/render";
import {
  makeQuestion,
  openThreads,
  path,
  threadWithQuestions,
} from "../questionAnswer/questionAppFixtures";
import { SuperwhisperCoordinator } from "./SuperwhisperCoordinator";
import { useSuperwhisperStore } from "./superwhisperStore";
import { armFixture, bridgeFixture, screenshotFixture } from "./superwhisperTestFixtures";

type FakeThread = fake.FakeThread;
export type Detect = NonNullable<DesktopSuperwhisperBridge["detectRecording"]>;
export type App = Awaited<ReturnType<typeof openRecording>>;
/** What a click or key does to the open app before the Enter under test. */
export type Go = (app: App) => Promise<unknown>;

export const recording = () => vi.fn<Detect>(async () => ({ available: true }));
/** One that has stopped, with only its transcript unfinished. */
export const stopped = (taken = false) =>
  vi.fn<Detect>(async () => ({ available: true, stopped: true, taken }));
export const noRecording = () => vi.fn<Detect>(async () => ({ available: false }));

let threadCount = 0;
export function newThread(...questions: UserInputQuestion[]): FakeThread {
  const name = `enter-${++threadCount}`;
  return questions.length > 0
    ? threadWithQuestions(name, questions)
    : fake.threadWithHistory(name, 1);
}
/** A thread whose composer offers Resume thread, which plain Enter also does. */
export function interruptedThread(): FakeThread {
  const thread = newThread();
  return { ...thread, runs: thread.runs.map((run) => ({ ...run, status: "interrupted" })) };
}
export const single = (index: number) => makeQuestion(index);
export const multi = (index: number) => makeQuestion(index, { multiSelect: true });

export const text = (shown: string | RegExp) => page.getByText(shown);
export const button = (name: string | RegExp) => page.getByRole("button", { name });
export const option = (name: string) => button(new RegExp(`Option ${name}`));
export const answerField = () => page.getByLabelText("Your answer");
export const composer = () => page.getByTestId("composer-editor");
export const messages = ({ id }: FakeThread) => text(new RegExp(`^Answer 0 for ${id}\\.`));
export const waiting = () => button("Waiting for Superwhisper recording. Click to cancel.");
export const cardToggle = () =>
  document.querySelector<HTMLButtonElement>("[data-pending-user-input-toggle]")!;
export const visible = (locator: Locator) =>
  expect.element(locator, { timeout: 3_000 }).toBeVisible();

export const click = (target: Locator | Element) => userEvent.click(target);
export const keys = (typed: string) => userEvent.keyboard(typed);
export const pressEnter = () => keys("{Enter}");
/** One press held down: the browser repeats the key until it is released. */
export const holdEnter = () => keys("{Enter>20/}");
export const inComposer = () => click(composer());
export const inAnswer = () => click(answerField());
export const onMessages: Go = ({ thread }) => click(messages(thread));
/** In the empty message box of an interrupted thread, where Enter resumes it. */
export async function atResume() {
  await visible(button("Resume thread"));
  await inComposer();
}
/** Clicks buttons in turn, by a pattern for each name, which leaves focus on `focused`. */
export async function pick(names: ReadonlyArray<string>, focused = names[0]!) {
  for (const name of names) await click(button(new RegExp(name)));
  await expect.element(button(new RegExp(focused)), { timeout: 3_000 }).toHaveFocus();
}
/** Lets React and an answered check finish, so a wrong capture or send would have happened. */
export const settle = () => act(async () => {});

/** A screenshot that has joined the draft and finished uploading. */
export async function addScreenshot(app: App, { inline = false } = {}) {
  const ref = scopeThreadRef(fake.ENVIRONMENT_ID, app.thread.id);
  const image = screenshotFixture(`${app.thread.id}-screenshot`);
  const attachmentId = `${image.id}-uploaded`;
  const assetUrls = fake.answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/api/assets/fake", expiresAt: 4_102_444_800_000 }),
  );
  const store = useComposerDraftStore.getState();
  app.defer(async () => {
    assetUrls[Symbol.dispose]();
    await act(() => {
      store.clearComposerContent(ref);
      releaseAttachmentUpload(image.id);
    });
  });
  await act(() => {
    useAttachmentUploadStore.setState(({ uploadsByImageId }) => ({
      uploadsByImageId: {
        ...uploadsByImageId,
        [image.id]: { status: "ready", environmentId: ref.environmentId, attachmentId },
      },
    }));
    store.addImage(ref, image);
    if (inline) store.setPrompt(ref, formatInlineContextReference(imageContextReference(image)));
  });
  await visible(button("Remove screenshot.png"));
  return attachmentId;
}

/** Everything that reached the server and that an owner could mind. */
export const sent = () =>
  fake
    .dispatchedCommands()
    .map(({ type }) => type)
    .filter((type) => /^(message\.|run\.|queue\.|runtime-request\.)/.test(type));
const texts = (locator: Locator) => locator.elements().map(({ textContent }) => textContent);
/** What Enter could change besides starting a capture. */
export const state = () => ({
  sent: sent(),
  picked: texts(page.getByRole("button", { name: /^Option/, pressed: true })),
  shown: texts(text(/^(\d\/\d|Clicked \d+)$/)),
  toggle: cardToggle()?.dataset.pendingUserInputToggle,
  notices: texts(
    text(/^(Superwhisper recording not attached|Couldn't check for a Superwhisper recording)$/),
  ).length,
});

/** Enter, pressed twice, records for `arms` alone or shows one `notice`, and does nothing else. */
export async function expectEnter(
  app: App,
  arms: ReadonlyArray<string>,
  { notice, press = pressEnter }: { notice?: string | RegExp; press?: () => Promise<void> } = {},
) {
  const before = state();
  // Checked after each press, since two presses put a toggle back.
  for (const _press of [1, 2]) {
    await press();
    await app.armed(...arms);
    if (notice) await visible(text(notice));
    await settle();
    await app.armed(...arms);
    expect(app.bridge.cancel).not.toHaveBeenCalled();
    expect(state()).toEqual({ ...before, notices: notice ? 1 : 0 });
  }
}

function ClickCounter() {
  const [clicks, setClicks] = useState(0);
  return (
    <button className="fixed top-0 left-0 z-50" onClick={() => setClicks(clicks + 1)}>
      {`Clicked ${clicks}`}
    </button>
  );
}

const desktopShell = (superwhisper: DesktopSuperwhisperBridge) =>
  stubGlobal("desktopBridge", {
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
    getWindowZoomFactor: () => 1,
    onMenuAction: () => () => {},
    superwhisper,
  });

/** One run of the whole app, whose desktop connects once the app is up. */
export async function startApp(
  threads: readonly [FakeThread, ...ReadonlyArray<FakeThread>],
  desktop = bridgeFixture({ questionTargets: true }),
) {
  await using stack = new AsyncDisposableStack();
  const { router } = stack.use(await openThreads(threads));
  stack.use(desktopShell(desktop.bridge));
  await visible(messages(threads[0]));
  const recorder = (
    <AppAtomRegistryProvider>
      <RouterContextProvider router={router}>
        <SuperwhisperCoordinator />
      </RouterContextProvider>
    </AppAtomRegistryProvider>
  );
  stack.use(await render(recorder, { router: false }));
  const resources = stack.move();
  return { ...desktop, router, [Symbol.asyncDispose]: () => resources.disposeAsync() };
}

/** The whole app on the first thread, on a desktop with the recorder. */
export async function openRecording(
  threads: readonly [FakeThread, ...ReadonlyArray<FakeThread>],
  detect: Detect | null = recording(),
) {
  await using stack = new AsyncDisposableStack();
  const [thread] = threads;
  const { bridge } = bridgeFixture({ questionTargets: true });
  let arms = 0;
  bridge.arm.mockImplementation(async ({ target }) => armFixture(target, `${thread.id}-${++arms}`));
  useSuperwhisperStore.getState().resetForTests();
  stack.defer(() => useSuperwhisperStore.getState().resetForTests());
  const { router } = stack.use(await openThreads(threads));
  // Added once the app is up, since a desktop shell provides far more than the recorder.
  stack.use(desktopShell({ ...bridge, ...(detect ? { detectRecording: detect } : {}) }));
  await act(() => useSuperwhisperStore.setState({ supported: true, questionTargets: true }));
  await visible(messages(thread));
  const target = (id: string) => ({
    kind: id.startsWith("q-") ? "question" : "thread",
    environmentId: fake.ENVIRONMENT_ID,
    threadId: id.startsWith("enter-") ? id : thread.id,
    ...(id.startsWith("q-") && { requestId: thread.runtimeRequests![0]!.id, questionId: id }),
  });
  const resources = stack.move();
  const show = async (ui: ReactNode) => void resources.use(await render(ui));
  return {
    bridge,
    thread,
    defer: (restore: () => Promise<void>) => resources.defer(restore),
    show,
    showPopover: () =>
      show(
        <Popover>
          <PopoverTrigger openOnHover delay={0} className="fixed top-0 left-0 z-50">
            Open me
          </PopoverTrigger>
          <PopoverPopup initialFocus={false}>Popover details</PopoverPopup>
        </Popover>,
      ),
    /** Clicks a button beside the app, which keeps focus and counts its clicks. */
    clickBeside: async () => {
      await show(<ClickCounter />);
      await click(button("Clicked 0"));
      await visible(button("Clicked 1"));
    },
    open: async (next: FakeThread) => {
      await act(() => router.navigate({ to: path(next.id) }));
      await visible(messages(next));
    },
    /** The captures so far: "thread" or a question's id for the first thread, or another's id. */
    armed: (...ids: ReadonlyArray<string>) =>
      vi.waitFor(() =>
        expect(bridge.arm.mock.calls.map(([call]) => call.target)).toEqual(ids.map(target)),
      ),
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}
