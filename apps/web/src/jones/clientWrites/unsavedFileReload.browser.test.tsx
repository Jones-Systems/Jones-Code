/* oxlint-disable t3code/no-mock-soup-in-tests -- the write and the session grant come from the connection runtime, which has no server to talk to here. */
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, render } from "../../../test/render";

const { writeFile } = vi.hoisted(() => ({ writeFile: vi.fn() }));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: writeFile as never,
}));
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  const { AsyncResult: Result, Atom } = await import("effect/reactivity");
  const sessionAtom = Atom.make(Result.initial());
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: () => sessionAtom,
    } as never,
    readEnvironmentScope: () => true,
  };
});
vi.mock(import("~/state/projects"), async (original) => {
  const actual = await original();
  const { AsyncResult: Result, Atom } = await import("effect/reactivity");
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      readFile: Atom.family(() =>
        Atom.make(() => Result.success({ contents: "read", truncated: false })),
      ) as never,
    },
  };
});

import {
  changeFileSaveSession,
  dropFileDraft,
  useFileSaveSession,
} from "~/components/files/fileSaveSessions";
import { setProjectFileQueryData } from "~/components/files/projectFilesQueryState";

const target = {
  environmentId: EnvironmentId.make("unsaved-file-reload"),
  cwd: "/workspace",
  relativePath: "README.md",
};
const onPendingChange = () => undefined;

function Editor() {
  useFileSaveSession(target, onPendingChange);
  return <div>editor</div>;
}
function type(contents: string) {
  setProjectFileQueryData(target.environmentId, target.cwd, target.relativePath, contents, "read");
  changeFileSaveSession(target, contents);
}
/** Whether the browser would ask before it reloads the page. */
function reloadAsks() {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

const forgetDraft = () => ({ [Symbol.dispose]: () => dropFileDraft(target) });

it("asks before a reload drops text whose save failed", async () => {
  writeFile.mockReset().mockResolvedValue(AsyncResult.failure(Cause.fail("host is not connected")));
  using _draft = forgetDraft();
  await using _screen = await render(<Editor />, { router: false });
  using _timers = fakeTimers();
  expect(reloadAsks()).toBe(false);

  type("typed while offline");
  await vi.runAllTimersAsync();

  expect(writeFile).toHaveBeenCalled();
  expect(reloadAsks()).toBe(true);
});

it("asks until the save is confirmed, and not after", async () => {
  writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  using _draft = forgetDraft();
  await using _screen = await render(<Editor />, { router: false });
  using _timers = fakeTimers();

  type("typed");
  expect(reloadAsks()).toBe(true);
  await vi.runAllTimersAsync();

  expect(reloadAsks()).toBe(false);
});
