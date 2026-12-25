import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as RpcClientError from "effect/rpc/RpcClientError";
import { mSource } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";

import {
  queueActionFailure,
  resolveThreadQueueRowControls,
} from "./threadQueueControlPresentation";

describe("threadQueueControlPresentation", () => {
  it.each([
    { busy: false, isEditing: false, expected: true },
    { busy: true, isEditing: false, expected: false },
  ])(
    "gates sending a stopped thread's queued message with $busy busy and $isEditing editing",
    ({ busy, isEditing, expected }) => {
      const controls = resolveThreadQueueRowControls({
        busy,
        isEditing,
        canPromoteToSteer: false,
        canSendNow: true,
        text: "Queued message",
      });

      expect(controls.canSend).toBe(expected);
    },
  );

  it("keeps the row already open in the composer from being reopened or steered", () => {
    const editing = resolveThreadQueueRowControls({
      busy: false,
      canPromoteToSteer: true,
      canSendNow: false,
      isEditing: true,
      text: "Being edited",
    });

    expect(editing.isEditing).toBe(true);
    expect(editing.canEdit).toBe(false);
    expect(editing.canSend).toBe(false);
    expect(editing.canDismiss).toBe(true);
  });

  it("lets the owner cancel a guest's queued message but not rewrite it", () => {
    const guest = resolveThreadQueueRowControls({
      busy: false,
      canPromoteToSteer: true,
      canSendNow: false,
      isGuestMessage: true,
      text: "Why?",
    });

    expect(guest.canEdit).toBe(false);
    expect(guest.canDismiss).toBe(true);
  });

  it.each([
    { action: "send", title: "Could not send queued message" },
    { action: "move", title: "Could not save the queued message" },
    { action: "remove", title: "Could not remove the queued message" },
  ] as const)("says why a queue $action did not happen", ({ action, title }) => {
    const offline = AsyncResult.failure(Cause.fail(new Error("Studio is not connected.")));

    expect(queueActionFailure(action, offline, mSource)).toEqual({
      title,
      message: "Studio is not connected.",
    });
    expect(queueActionFailure(action, AsyncResult.success(undefined), mSource)).toBeNull();
  });

  it("does not claim a removal failed when the connection went before the answer", () => {
    const lostReply = Cause.fail(
      new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({ message: "socket closed", cause: null }),
      }),
    );

    for (const cause of [lostReply, Cause.interrupt()]) {
      expect(queueActionFailure("remove", AsyncResult.failure(cause), mSource)).toEqual({
        title: "Could not confirm that the queued message was removed",
        message: "Check the queue when you are connected again.",
      });
    }
  });
});
