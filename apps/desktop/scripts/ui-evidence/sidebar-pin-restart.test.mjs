import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import { loadScenario } from "./scenario-api.mjs";
import sidebarPinRestart, {
  assertBackendPinState,
  controlMetadataBytes,
  assertControlUnchanged,
  shelfRowSelector,
} from "./scenarios/sidebar-pin-restart.mjs";

const fixture = { projectId: "project", threadId: "target", controlThreadId: "control" };
const pinnedAt = "2026-10-21T12:00:00.000Z";
function snapshot(targetPinned, controlPinned = false) {
  return {
    threads: [
      { id: fixture.threadId, pinned: targetPinned },
      { id: fixture.controlThreadId, pinned: controlPinned },
    ].map(({ id, pinned }) => ({
      id,
      projectId: fixture.projectId,
      pinnedAt: pinned ? pinnedAt : null,
      pinOrderKey: pinned ? "n" : null,
    })),
  };
}

NodeTest.test("standalone scenario loads through the native harness contract", async () => {
  const loaded = await loadScenario(
    NodeURL.fileURLToPath(new URL("./scenarios/sidebar-pin-restart.mjs", import.meta.url)),
  );
  NodeAssert.equal(loaded.run.constructor.name, "AsyncFunction");
  NodeAssert.match(loaded.identity.sha256, /^[a-f0-9]{64}$/);
});

NodeTest.test("pin oracle accepts pin and unpin only for the selected thread", () => {
  NodeAssert.deepEqual(assertBackendPinState(snapshot(true), fixture, true), {
    pinnedAt,
    pinOrderKey: "n",
  });
  NodeAssert.deepEqual(assertBackendPinState(snapshot(false), fixture, false), {
    pinnedAt: null,
    pinOrderKey: null,
  });
});

NodeTest.test("negative control: a no-op or wrong-thread pin fails the pin assertion", () => {
  for (const state of [snapshot(false), snapshot(false, true)]) {
    NodeAssert.throws(
      () => assertBackendPinState(state, fixture, true),
      /Backend target is pinned/,
    );
  }
  NodeAssert.throws(
    () => assertBackendPinState(snapshot(true, true), fixture, true),
    /Backend control thread remains unpinned/,
  );
});

NodeTest.test("negative control: unpin must clear both pin fields", () => {
  const staleOrder = snapshot(false);
  staleOrder.threads[0].pinOrderKey = "n";
  for (const state of [snapshot(true), staleOrder]) {
    NodeAssert.throws(
      () => assertBackendPinState(state, fixture, false),
      /Backend target has no pin metadata/,
    );
  }
});

NodeTest.test("negative control: current-server pin must include an order key", () => {
  for (const pinOrderKey of [undefined, null, "", " ", " n "]) {
    const state = snapshot(true);
    state.threads[0].pinOrderKey = pinOrderKey;
    NodeAssert.throws(
      () => assertBackendPinState(state, fixture, true),
      /Backend target has a pin order key/,
    );
  }
});

NodeTest.test("missing target cannot pass the unpinned oracle", () => {
  const state = snapshot(false);
  state.threads.shift();
  NodeAssert.throws(
    () => assertBackendPinState(state, fixture, false),
    /Backend contains exactly one target thread/,
  );
});

NodeTest.test("control metadata comparison detects unrelated edits and pin mutations", () => {
  const initial = snapshot(false);
  const before = controlMetadataBytes(initial, fixture);
  assertControlUnchanged(snapshot(true), fixture, before);
  for (const patch of [{ title: "changed" }, { pinOrderKey: "n" }, { updatedAt: pinnedAt }]) {
    const changed = snapshot(true);
    Object.assign(changed.threads[1], patch);
    NodeAssert.throws(
      () => assertControlUnchanged(changed, fixture, before),
      /Control thread stored metadata remains byte-stable/,
    );
  }
});

NodeTest.test(
  "shelf selectors target the two-band Unassigned workstream list for pinned and unpinned states",
  () => {
    const pinned = shelfRowSelector("target", true);
    const unpinned = shelfRowSelector("target", false);
    NodeAssert.equal(
      pinned,
      'section[data-native-workstream="null"] > ul[data-personal-thread-list] > li[data-personal-thread]:has(~ li[data-personal-pinned-divider]) li[data-thread-item$=":target"]',
    );
    NodeAssert.equal(
      unpinned,
      'section[data-native-workstream="null"] > ul[data-personal-thread-list] > li[data-personal-thread]:not(:has(~ li[data-personal-pinned-divider])) li[data-thread-item$=":target"]',
    );
    NodeAssert.notEqual(pinned, unpinned);
  },
);

NodeTest.test(
  "no-action variant fails the real pin oracle without swallowing the assertion",
  async () => {
    const threads = [];
    const events = [];
    const selection = [];
    const locator = (selector = "", role = "") => ({
      waitFor: async () => {},
      count: async () =>
        (!selector.includes(":not(:has(") &&
          selector.includes(":has(~ li[data-personal-pinned-divider])")) ||
        role === "Unpin thread"
          ? 0
          : 1,
      isVisible: async () => true,
      hover: async () => selection.push(["hover", selector, role]),
      getByText: (title, { exact }) => ({
        waitFor: async ({ state }) => selection.push([state, selector, title, exact]),
      }),
      click: async () => selection.push(["click", selector, role]),
      focus: async () => {},
      getByRole: (_, { name }) => locator(selector, name),
    });
    const ctx = {
      fixture: {},
      workspace: "/scratch/workspace",
      completeOnboarding: async () => {},
      step: async (_, run) => run(),
      capture: async () => {},
      assert: (condition, name) => {
        if (!condition) throw new Error(`Scenario assertion failed: ${name}`);
      },
      dispatch: async (command) => {
        if (command.type === "thread.create")
          threads.push({
            id: command.threadId,
            projectId: command.projectId,
            title: command.title,
            pinnedAt: null,
            pinOrderKey: null,
          });
      },
      readSnapshot: async () => {
        events.push("read");
        return { threads };
      },
      restart: async () => {
        throw new Error("Negative control must fail before restart");
      },
      page: {
        locator,
        getByTestId: () => locator(),
        waitForFunction: async (_, threadId) => selection.push(["route", threadId]),
        keyboard: {
          press: async () => {
            events.push("pin-gesture");
          },
        },
      },
    };
    await NodeAssert.rejects(sidebarPinRestart(ctx, { skipPinGesture: true }), {
      message: "Scenario assertion failed: Backend target is pinned",
    });
    NodeAssert.deepEqual(events, ["read", "read"]);
    const { threadId, title } = ctx.fixture;
    const row = shelfRowSelector(threadId, false);
    NodeAssert.deepEqual(selection, [
      ["hover", row, title],
      ["visible", '[data-slot="tooltip-popup"][data-open]', title, true],
      ["click", row, title],
      ["route", threadId],
    ]);
  },
);
