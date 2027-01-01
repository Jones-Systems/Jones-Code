import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";

import { render, type Screen, act } from "../../../test/render";

const { read, toast } = vi.hoisted(() => ({
  read: vi.fn<(input: unknown) => Promise<unknown>>(),
  toast: vi.fn(),
}));

const childEnvironmentId = EnvironmentId.make("child-environment");
const childThreadId = ThreadId.make("child-thread");
const parentEnvironmentId = EnvironmentId.make("parent-environment");
// The panel reads only identity, lineage and delegation from the current thread.
const child = {
  id: childThreadId,
  title: "Child",
  lineage: { rootThreadId: childThreadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  delegatedFrom: {
    environmentId: parentEnvironmentId,
    threadId: ThreadId.make("parent-thread"),
    title: "Parent",
  },
} as Partial<OrchestrationV2ThreadShell> as OrchestrationV2ThreadShell;

vi.mock(import("../../state/orchestration"), async (original) => {
  const Effect = await import("effect/Effect");
  type Reply =
    | { readonly _tag: "Success"; readonly value: unknown }
    | { readonly _tag: "Failure"; readonly cause: Cause.Cause<Error> };
  return {
    ...(await original()),
    threadTitlesRead: {
      label: "thread-titles-read",
      run: (_registry: unknown, input: unknown) =>
        Effect.promise(() => read(input) as Promise<Reply>).pipe(
          Effect.flatMap((reply) =>
            reply._tag === "Success" ? Effect.succeed(reply.value) : Effect.failCause(reply.cause),
          ),
        ),
    } as never,
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadProjection: () => null,
  useThreadOutline: () => null,
  useThreadRelationshipShells: () => [child],
  // The parent is absent from this client's shell, as for a parent never loaded here.
  useQuietThreadShell: () => null,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((id: EnvironmentId | null) =>
    id === parentEnvironmentId
      ? { label: "Linked", connection: { phase: "connected" } }
      : null) as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: toast } };
});

import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";

const childPath = `/${childEnvironmentId}/${childThreadId}`;
const parentPath = `/${parentEnvironmentId}/parent-thread`;

const live = { _tag: "Success", value: { "parent-thread": "Parent" } };

// Renders the child's panel; each read of its parent answers with the next of `replies`.
async function renderChild(...replies: ReadonlyArray<unknown>) {
  read.mockReset();
  for (const reply of replies) read.mockImplementationOnce(async () => reply);
  toast.mockReset();
  const screen = await render(
    <ThreadRelationshipsPanel
      environmentId={childEnvironmentId}
      threadId={childThreadId}
      showLineage
      showSideChats={false}
    />,
    { router: childPath },
  );
  await screen.getByRole("button", { name: "Linked threads" }).click();
  return screen;
}

const parentRow = (screen: Screen) =>
  screen.getByRole("button", { name: "Parent agent: Parent", exact: true });

it("opens a remote parent this client has not loaded", async () => {
  await using screen = await renderChild(live);
  await parentRow(screen).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(parentPath));
  expect(toast).not.toHaveBeenCalled();
});
const deleted = { _tag: "Success", value: {} };

it("leaves the user where they went when the parent read answers late", async () => {
  let answerLate!: (reply: unknown) => void;
  const late = new Promise((resolve) => {
    answerLate = resolve;
  });
  await using screen = await renderChild(late, deleted);
  await parentRow(screen).click();
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  await screen.router?.navigate({ to: "/new" });
  await act(async () => {
    answerLate(live);
    await late;
  });
  expect(toast).not.toHaveBeenCalled();
  expect(screen.router?.latestLocation.pathname).toBe("/new");
  await parentRow(screen).click();
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(toast).toHaveBeenCalledOnce());
  expect(screen.router?.latestLocation.pathname).toBe("/new");
});
