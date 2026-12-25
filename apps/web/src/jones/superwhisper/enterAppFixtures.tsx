import type { DesktopSuperwhisperBridge } from "@t3tools/contracts/jones/superwhisper";
import { expect, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import {
  dispatchedCommands,
  ENVIRONMENT_ID,
  threadWithHistory,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { act, stubGlobal } from "../../../test/render";
import { openThreads, path } from "../questionAnswer/questionAppFixtures";
import { useSuperwhisperStore } from "./superwhisperStore";
import { armFixture, bridgeFixture } from "./superwhisperTestFixtures";

export type Detect = NonNullable<DesktopSuperwhisperBridge["detectRecording"]>;

export const recording = () => vi.fn<Detect>(async () => ({ available: true }));
export const noRecording = () => vi.fn<Detect>(async () => ({ available: false }));

export const answerField = () => page.getByLabelText("Your answer");
export const composer = () => page.getByTestId("composer-editor");
export const messages = (thread: FakeThread) =>
  page.getByText(new RegExp(`^Answer 0 for ${thread.id}\\.`));
export const cue = () => page.getByText("Superwhisper recording not attached");
export const pressEnter = () => userEvent.keyboard("{Enter}");
/** One press held down: the browser repeats the key until it is released. */
export const holdEnter = () => userEvent.keyboard("{Enter>20/}");
/** Lets React and an answered check finish, so a wrong capture or send would have happened. */
export const settle = () => act(async () => {});

export const answersSent = () =>
  dispatchedCommands().filter((command) => command.type === "runtime-request.respond");
/** Everything that reached the server and that an owner could mind. */
export const consequences = () =>
  dispatchedCommands().filter(({ type }) =>
    /^(message\.|run\.|queue\.|runtime-request\.)/.test(type),
  );

/** A thread whose composer offers Resume thread, which plain Enter also does. */
export function interruptedThread(name: string): FakeThread {
  const thread = threadWithHistory(name, 1);
  return {
    ...thread,
    runs: thread.runs.map((run) => ({ ...run, status: "interrupted" as const })),
  };
}

export const threadTarget = ({ id }: FakeThread) => ({
  kind: "thread",
  environmentId: ENVIRONMENT_ID,
  threadId: id,
});
export const questionTarget = (thread: FakeThread, questionId: string) => ({
  ...threadTarget(thread),
  kind: "question",
  requestId: thread.runtimeRequests![0]!.id,
  questionId,
});

/** The whole app on the first thread, on a desktop with the recorder. */
export async function openRecording(
  threads: readonly [FakeThread, ...ReadonlyArray<FakeThread>],
  detectRecording: Detect | undefined,
  width?: number,
) {
  await using stack = new AsyncDisposableStack();
  const { bridge } = bridgeFixture({ questionTargets: true });
  let arms = 0;
  bridge.arm.mockImplementation(async ({ target }) =>
    armFixture(target, `${threads[0].id}-arm-${++arms}`),
  );
  useSuperwhisperStore.getState().resetForTests();
  stack.defer(() => useSuperwhisperStore.getState().resetForTests());
  const { router } = stack.use(await openThreads(threads, width));
  // Added once the app is up, since a desktop shell provides far more than the recorder.
  stack.use(
    stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getWindowZoomFactor: () => 1,
      onMenuAction: () => () => {},
      superwhisper: { ...bridge, ...(detectRecording ? { detectRecording } : {}) },
    }),
  );
  await act(() => useSuperwhisperStore.setState({ supported: true, questionTargets: true }));
  await expect.element(messages(threads[0])).toBeVisible();
  const open = async (thread: FakeThread) => {
    await act(() => router.navigate({ to: path(thread.id) }));
    await expect.element(messages(thread)).toBeVisible();
  };
  const targets = () => bridge.arm.mock.calls.map(([{ target }]) => target);
  const resources = stack.move();
  return { bridge, router, open, targets, [Symbol.asyncDispose]: () => resources.disposeAsync() };
}
