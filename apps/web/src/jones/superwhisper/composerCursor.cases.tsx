import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as fake from "../../../test/fakeEnvironment";
import { act } from "../../../test/render";
import { path } from "../questionAnswer/questionAppFixtures";
import * as enter from "./enterAppFixtures";
import { useSuperwhisperStore } from "./superwhisperStore";
import { armFixture, bridgeFixture, deliveryFixture } from "./superwhisperTestFixtures";

function dispatchedMessageTexts(threadId: string): ReadonlyArray<string> {
  return fake
    .dispatchedCommands()
    .filter(
      (command): command is Extract<typeof command, { readonly type: "message.dispatch" }> =>
        command.type === "message.dispatch" && command.threadId === threadId,
    )
    .map((command) => command.text);
}

describe("Superwhisper remembered chat cursor in the real composer", () => {
  afterEach(() => {
    useSuperwhisperStore.getState().resetForTests();
  });

  it("inserts at the cursor position when clicking Superwhisper and leaving the thread before delivery", async () => {
    const first = enter.newThread();
    const second = enter.newThread();
    const desktop = bridgeFixture({ questionTargets: true });
    desktop.bridge.arm.mockImplementation(async ({ target }) => armFixture(target, "cursor-away"));
    useSuperwhisperStore.getState().resetForTests();
    await using app = await enter.startApp([first, second], desktop);
    await vi.waitFor(() => expect(useSuperwhisperStore.getState().supported).toBe(true));

    await enter.inComposer();
    await enter.keys("Hello world.");
    for (let step = 0; step < " world.".length; step += 1) {
      await enter.keys("{ArrowLeft}");
    }

    await enter.click(enter.button("Consume Superwhisper recording"));
    await vi.waitFor(() => expect(desktop.bridge.arm).toHaveBeenCalledTimes(1));
    const armedTarget = desktop.bridge.arm.mock.calls[0]![0].target;

    await act(() => app.router.navigate({ to: path(second.id) }));
    await enter.visible(enter.messages(second));

    const delivery = {
      ...deliveryFixture(armedTarget, "cursor-away-delivery"),
      armId: "cursor-away",
      text: "kind",
    };
    using sends = fake.deferFakeSends();
    await act(() => desktop.emit({ type: "delivery-ready", delivery }));

    await vi.waitFor(() => expect(sends.requests).toHaveLength(1));
    sends.requests[0]!.acknowledge();
    await vi.waitFor(() => expect(desktop.bridge.acknowledgeDelivery).toHaveBeenCalledOnce());
    expect(dispatchedMessageTexts(first.id)).toEqual(["Hello kind world."]);
  });

  it("remembers the last cursor position after leaving and returning to the thread before clicking Superwhisper", async () => {
    const first = enter.newThread();
    const second = enter.newThread();
    const desktop = bridgeFixture({ questionTargets: true });
    desktop.bridge.arm.mockImplementation(async ({ target }) =>
      armFixture(target, "cursor-return"),
    );
    useSuperwhisperStore.getState().resetForTests();
    await using app = await enter.startApp([first, second], desktop);
    await vi.waitFor(() => expect(useSuperwhisperStore.getState().supported).toBe(true));

    await enter.inComposer();
    await enter.keys("Start end.");
    for (let step = 0; step < " end.".length; step += 1) {
      await enter.keys("{ArrowLeft}");
    }

    // Leaving and returning triggers programmatic focusAtEnd; the remembered position must win.
    await act(() => app.router.navigate({ to: path(second.id) }));
    await enter.visible(enter.messages(second));
    await act(() => app.router.navigate({ to: path(first.id) }));
    await enter.visible(enter.messages(first));

    await enter.click(enter.button("Consume Superwhisper recording"));
    await vi.waitFor(() => expect(desktop.bridge.arm).toHaveBeenCalledTimes(1));
    const armedTarget = desktop.bridge.arm.mock.calls[0]![0].target;

    const delivery = {
      ...deliveryFixture(armedTarget, "cursor-return-delivery"),
      armId: "cursor-return",
      text: "middle",
    };
    using sends = fake.deferFakeSends();
    await act(() => desktop.emit({ type: "delivery-ready", delivery }));

    await vi.waitFor(() => expect(sends.requests).toHaveLength(1));
    sends.requests[0]!.acknowledge();
    await vi.waitFor(() => expect(desktop.bridge.acknowledgeDelivery).toHaveBeenCalledOnce());
    expect(dispatchedMessageTexts(first.id)).toEqual(["Start middle end."]);
  });

  it("replaces a selected range after leaving the thread", async () => {
    const first = enter.newThread();
    const second = enter.newThread();
    const desktop = bridgeFixture({ questionTargets: true });
    desktop.bridge.arm.mockImplementation(async ({ target }) =>
      armFixture(target, "cursor-select"),
    );
    useSuperwhisperStore.getState().resetForTests();
    await using app = await enter.startApp([first, second], desktop);
    await vi.waitFor(() => expect(useSuperwhisperStore.getState().supported).toBe(true));

    await enter.inComposer();
    await enter.keys("Fix old bug.");
    // Move before " bug." then select "old" backwards.
    for (let step = 0; step < " bug.".length; step += 1) {
      await enter.keys("{ArrowLeft}");
    }
    for (let step = 0; step < "old".length; step += 1) {
      await enter.keys("{Shift>}{ArrowLeft}{/Shift}");
    }

    await enter.click(enter.button("Consume Superwhisper recording"));
    await vi.waitFor(() => expect(desktop.bridge.arm).toHaveBeenCalledTimes(1));
    const armedTarget = desktop.bridge.arm.mock.calls[0]![0].target;

    await act(() => app.router.navigate({ to: path(second.id) }));
    await enter.visible(enter.messages(second));

    const delivery = {
      ...deliveryFixture(armedTarget, "cursor-select-delivery"),
      armId: "cursor-select",
      text: "login",
    };
    using sends = fake.deferFakeSends();
    await act(() => desktop.emit({ type: "delivery-ready", delivery }));

    await vi.waitFor(() => expect(sends.requests).toHaveLength(1));
    sends.requests[0]!.acknowledge();
    await vi.waitFor(() => expect(desktop.bridge.acknowledgeDelivery).toHaveBeenCalledOnce());
    expect(dispatchedMessageTexts(first.id)).toEqual(["Fix login bug."]);
  });

  it("delivers and acknowledges a just-finished recording through bound, stabilizing, and delivering", async () => {
    const thread = enter.newThread();
    const desktop = bridgeFixture({ questionTargets: true });
    let activeArm: ReturnType<typeof armFixture> | null = null;
    const baseStatus = await desktop.bridge.getStatus();
    desktop.bridge.getStatus.mockImplementation(async () => ({
      ...baseStatus,
      activeArms: activeArm ? [activeArm] : [],
    }));
    desktop.bridge.arm.mockImplementation(async ({ target }) => {
      const armed = armFixture(target, "just-finished-arm");
      activeArm = armed;
      desktop.emit({ type: "arm-updated", arm: armed });
      const bound: ReturnType<typeof armFixture> = {
        ...armed,
        state: "bound",
        boundFolderId: "just-finished-folder",
        boundAt: "2026-12-06T15:00:00.750Z",
        modeName: "Voice",
      };
      activeArm = bound;
      desktop.emit({ type: "arm-updated", arm: bound });
      return bound;
    });
    useSuperwhisperStore.getState().resetForTests();
    await using _app = await enter.startApp([thread], desktop);
    await vi.waitFor(() => expect(useSuperwhisperStore.getState().supported).toBe(true));

    await enter.click(enter.button("Consume Superwhisper recording"));
    await vi.waitFor(() => expect(desktop.bridge.arm).toHaveBeenCalledTimes(1));
    expect(useSuperwhisperStore.getState().armsById["just-finished-arm"]).toMatchObject({
      state: "bound",
      boundFolderId: "just-finished-folder",
    });

    const armedTarget = desktop.bridge.arm.mock.calls[0]![0].target;
    const stabilizing: ReturnType<typeof armFixture> = {
      ...armFixture(armedTarget, "just-finished-arm"),
      state: "stabilizing",
      boundFolderId: "just-finished-folder",
      boundAt: "2026-12-06T15:00:00.750Z",
      modeName: "Voice",
    };
    activeArm = stabilizing;
    await act(() => desktop.emit({ type: "arm-updated", arm: stabilizing }));
    await enter.visible(enter.button("Waiting for the full transcript. Click to not send it."));
    expect(useSuperwhisperStore.getState().armsById["just-finished-arm"]).toMatchObject({
      state: "stabilizing",
      boundFolderId: "just-finished-folder",
    });

    const spoken = "Spoken just before the click.";
    const delivery = {
      ...deliveryFixture(armedTarget, "just-finished-delivery"),
      armId: "just-finished-arm",
      folderId: "just-finished-folder",
      text: spoken,
    };
    const delivering: ReturnType<typeof armFixture> = {
      ...stabilizing,
      state: "delivering",
      deliveryId: delivery.deliveryId,
    };
    activeArm = delivering;
    using sends = fake.deferFakeSends();
    await act(() => {
      desktop.emit({ type: "arm-updated", arm: delivering });
      desktop.emit({ type: "delivery-ready", delivery });
    });

    await vi.waitFor(() => expect(sends.requests).toHaveLength(1));
    sends.requests[0]!.acknowledge();
    await vi.waitFor(() =>
      expect(desktop.bridge.acknowledgeDelivery).toHaveBeenCalledExactlyOnceWith({
        armId: "just-finished-arm",
        deliveryId: "just-finished-delivery",
      }),
    );
    expect(dispatchedMessageTexts(thread.id)).toEqual(["Spoken just before the click."]);
    activeArm = null;
    await act(() =>
      desktop.emit({
        type: "arm-ended",
        arm: {
          ...delivering,
          state: "delivered",
        },
      }),
    );
    await enter.visible(enter.button("Consume Superwhisper recording"));
  });
});
