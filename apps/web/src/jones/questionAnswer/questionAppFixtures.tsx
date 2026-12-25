/* oxlint-disable t3code/no-untranslated-copy -- the questions stand in for text a provider writes */
import { createMemoryHistory } from "@tanstack/react-router";
import {
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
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
  threadWithHistory,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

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

export function threadWithQuestions(name: string, questions: UserInputQuestion[]): FakeThread {
  const baseThread = threadWithHistory(name, 1);
  const requestId = RuntimeRequestId.make(`${name}-user-input`);
  const nodeId = NodeId.make(requestId);
  const timestamp = baseThread.runs[0]!.requestedAt;
  return {
    ...baseThread,
    runtimeRequests: [
      {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make(`${name}-session`),
        },
        createdAt: timestamp,
        resolvedAt: null,
      },
    ],
    items: [
      ...baseThread.items,
      {
        id: TurnItemId.make(requestId),
        threadId: baseThread.id,
        runId: null,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: baseThread.items.length,
        status: "completed",
        title: null,
        startedAt: timestamp,
        completedAt: timestamp,
        updatedAt: timestamp,
        type: "user_input_request",
        requestId,
        questions,
      },
    ],
  };
}

export const path = (id: string) => `/${ENVIRONMENT_ID}/${id}`;

/** Boots the whole app on the first thread. The test file mocks the connection driver. */
export async function openThreads(
  threads: readonly [FakeThread, ...ReadonlyArray<FakeThread>],
  width = 1400,
) {
  await using stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment(threads));
  stack.use(vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel"));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(width, 900);
  const router = getRouter(createMemoryHistory({ initialEntries: [path(threads[0].id)] }));
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  await refreshFakeShell();
  const resources = stack.move();
  return { router, [Symbol.asyncDispose]: () => resources.disposeAsync() };
}
