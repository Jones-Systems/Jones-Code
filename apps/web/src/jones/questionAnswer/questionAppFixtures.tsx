/* oxlint-disable t3code/no-untranslated-copy -- the questions stand in for text a provider writes */
import { createMemoryHistory } from "@tanstack/react-router";
import { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import type { UserInputQuestion } from "@t3tools/contracts/providerRuntime";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  refreshFakeShell,
  threadWithQuestion,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

type UserInputItem = Extract<FakeThread["items"][number], { type: "user_input_request" }>;

export function makeQuestion(
  index: number,
  overrides?: Partial<UserInputQuestion>,
): UserInputQuestion {
  return {
    id: `q-${index}`,
    header: `Topic ${index}`,
    question: `Question prompt ${index}?`,
    options: [
      { label: `Option ${index}A`, description: `First choice for ${index}` },
      { label: `Option ${index}B`, description: `Second choice for ${index}` },
    ],
    multiSelect: false,
    ...overrides,
  };
}

/** A one-turn thread whose live session waits on the answers to `questions`. */
export function threadWithQuestions(name: string, questions: UserInputQuestion[]): FakeThread {
  const thread = threadWithQuestion(name, "");
  const { responseMode: _byMessage, ...item } = thread.items.at(-1) as UserInputItem;
  const providerSessionId = ProviderSessionId.make(`${name}-session`);
  return {
    ...thread,
    runtimeRequests: thread.runtimeRequests!.map((request) => ({
      ...request,
      responseCapability: { type: "live", providerSessionId },
    })),
    items: [...thread.items.slice(0, -1), { ...item, runId: null, questions }],
  };
}

export const path = (id: string) => `/${ENVIRONMENT_ID}/${id}`;

/** Boots the whole app on the first thread. The test file mocks the connection driver. */
export async function openThreads(
  threads: readonly [FakeThread, ...ReadonlyArray<FakeThread>],
  width = 1400,
  initialPath = path(threads[0].id),
) {
  await using stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment(threads));
  stack.use(vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel"));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(width, 900);
  const router = getRouter(createMemoryHistory({ initialEntries: [initialPath] }));
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  await refreshFakeShell();
  const resources = stack.move();
  return { router, [Symbol.asyncDispose]: () => resources.disposeAsync() };
}
