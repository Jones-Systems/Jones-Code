/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { assert, describe, it } from "@effect/vitest";
import {
  DESKTOP_SUPERWHISPER_CHANNELS as channels,
  type SuperwhisperArmStatus,
  type SuperwhisperDeliveryPayload,
  type SuperwhisperEvent,
  type SuperwhisperLoss,
  type SuperwhisperRootResolution,
} from "@t3tools/contracts/jones/superwhisper";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as DesktopIpc from "../../ipc/DesktopIpc.ts";
import { DesktopSuperwhisperService } from "./DesktopSuperwhisperService.ts";
import { installSuperwhisperIpcHandlers } from "./index.ts";
import { methods } from "./ipcMethods.ts";
import { createSuperwhisperBridge } from "./preloadBridge.ts";

const arm = {
  armId: "arm-1",
  target: { kind: "draft", draftId: "draft-1" },
  state: "delivering",
  modeProfile: "auto",
  armedAt: "2026-01-01T00:00:00.000Z",
  boundFolderId: "folder-1",
  boundAt: "2026-01-01T00:00:01.000Z",
  modeName: "Voice",
  languageModelName: null,
  deliveryId: "delivery-1",
  reason: null,
} satisfies SuperwhisperArmStatus;

const delivery = {
  armId: arm.armId,
  deliveryId: arm.deliveryId,
  target: arm.target,
  folderId: arm.boundFolderId,
  text: "test speech",
  rawText: "test speech",
  usedLlmResult: false,
  modeName: arm.modeName,
  languageModelName: null,
  durationMs: 250,
  timeline: {
    recordingStartedAtMs: 1_767_225_601_000,
    segments: [{ text: "test", startMs: 0, endMs: 120 }],
  },
  recordingEndedAtMs: 1_767_225_601_250,
} satisfies SuperwhisperDeliveryPayload;

const loss = {
  captureId: arm.armId,
  environmentId: null,
  threadId: null,
  draftId: "draft-1",
  failureCode: "recording_stalled",
  phase: "recording",
  hadAudio: true,
  ageMs: 5,
  deliveryId: null,
  appVersion: null,
} satisfies SuperwhisperLoss;

const root = {
  status: "ready",
  recordingsDir: "/tmp/recordings",
  overrideDir: "/tmp/recordings",
  candidates: ["/tmp/recordings"],
  message: null,
} satisfies SuperwhisperRootResolution;

describe("Superwhisper desktop IPC", () => {
  it.effect("registers and scopes every method, validates input and encodes results", () =>
    Effect.gen(function* () {
      const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
      const seen: unknown[] = [];
      const losses: unknown[] = [];
      const mainFrame = {};
      const ipc = DesktopIpc.make(
        {
          removeHandler: (channel) => {
            handlers.delete(channel);
          },
          handle: (channel, listener) => {
            handlers.set(channel, listener);
          },
          removeAllListeners: () => {},
          on: () => {},
        },
        DesktopIpc.windowSenderGuard(Effect.succeedSome({ webContents: { id: 1, mainFrame } })),
      );

      const service = Layer.mock(DesktopSuperwhisperService, {
        getStatus: Effect.succeed({
          supported: true,
          root,
          activeArms: [arm],
          questionTargets: true,
        }),
        arm: (input) =>
          Effect.sync(() => {
            seen.push(input);
            return { ...arm, internalField: "not on the wire" };
          }),
        cancel: (input) =>
          Effect.sync(() => {
            seen.push(input);
            return { cancelled: true, arm: { ...arm, state: "cancelled" } };
          }),
        listActiveArms: Effect.succeed([arm]),
        listPendingDeliveries: Effect.succeed([delivery]),
        acknowledgeDelivery: (input) =>
          Effect.sync(() => {
            seen.push(input);
            return { acknowledged: true };
          }),
        setRootOverride: (input) =>
          Effect.sync(() => {
            seen.push(input);
            return root;
          }),
        detectRecording: Effect.succeed({ available: true }),
        listLosses: Effect.succeed([loss]),
        forgetLosses: (input) => Effect.sync(() => void losses.push(input)),
        settleInterrupted: (input) => Effect.sync(() => void losses.push(input)),
      });

      const appEvent = { sender: { id: 1 }, senderFrame: mainFrame };
      const invoke = (channel: string, payload?: unknown) =>
        Effect.promise(async () => {
          const handle = handlers.get(channel);
          if (handle === undefined) throw new Error(`Missing handler for ${channel}`);
          return await handle(appEvent, payload);
        });

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* installSuperwhisperIpcHandlers();
          assert.sameMembers(
            [...handlers.keys()],
            Object.values(channels).filter((channel) => channel !== channels.event),
          );
          assert.deepEqual(yield* invoke(channels.getStatus), {
            supported: true,
            root,
            activeArms: [arm],
            questionTargets: true,
          });
          const armInput = { target: arm.target, modeProfile: "auto" };
          assert.deepEqual(
            yield* invoke(channels.arm, {
              ...armInput,
              target: { ...arm.target, draftId: " draft-1 " },
            }),
            arm,
          );
          assert.deepEqual(yield* invoke(channels.listActiveArms), [arm]);
          assert.deepEqual(yield* invoke(channels.listPendingDeliveries), [delivery]);

          const ackInput = { armId: arm.armId, deliveryId: delivery.deliveryId };
          assert.deepEqual(yield* invoke(channels.acknowledgeDelivery, ackInput), {
            acknowledged: true,
          });
          const cancelInput = { armId: arm.armId };
          assert.deepEqual(yield* invoke(channels.cancel, cancelInput), {
            cancelled: true,
            arm: { ...arm, state: "cancelled" },
          });
          const overrideInput = { recordingsDir: root.recordingsDir };
          assert.deepEqual(yield* invoke(channels.setRootOverride, overrideInput), root);
          assert.deepEqual(yield* invoke(channels.detectRecording), { available: true });
          assert.deepEqual(seen, [armInput, ackInput, cancelInput, overrideInput]);

          assert.deepEqual(yield* invoke(channels.listLosses), [loss]);
          const forget = { captureIds: [arm.armId] };
          const settled = { armId: arm.armId, failureCode: null };
          yield* invoke(channels.forgetLosses, forget);
          yield* invoke(channels.settleInterrupted, settled);
          assert.deepEqual(losses, [forget, settled]);

          const armMethod = methods.find((method) => method.channel === channels.arm);
          if (armMethod === undefined) return yield* Effect.die("Arm method missing");
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(armMethod.handler({ target: { kind: "draft", draftId: "" } })),
            ),
          );
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(armMethod.handler({ ...armInput, modeProfile: "invalid" })),
            ),
          );
          assert.lengthOf(seen, 4);
          const question = {
            kind: "question",
            environmentId: "env",
            threadId: "thread",
            requestId: "request",
            questionId: "Which one?",
          };
          yield* invoke(channels.arm, { target: question });
          assert.deepEqual(seen.at(-1), { target: question });

          const result = yield* Effect.promise(async () => {
            try {
              await handlers.get(channels.listPendingDeliveries)?.(
                { sender: { id: 2 } },
                undefined,
              );
              return "accepted";
            } catch {
              return "rejected";
            }
          });
          assert.equal(result, "rejected");
        }),
      ).pipe(Effect.provide(service), Effect.provideService(DesktopIpc.DesktopIpc, ipc));
      assert.equal(handlers.size, 0);
    }),
  );

  it.effect(
    "uses the frozen channels in preload, ignores invalid events and removes the exact listener",
    () =>
      Effect.promise(async () => {
        type Listener = (event: Electron.IpcRendererEvent, input: unknown) => void;
        const listeners = new Map<string, Listener>();
        const invocations: unknown[][] = [];
        const ipc = {
          invoke: (...args: unknown[]) => {
            invocations.push(args);
            return Promise.resolve(undefined);
          },
          on: (channel: string, listener: Listener) => {
            listeners.set(channel, listener);
          },
          removeListener: (channel: string, listener: Listener) => {
            if (listeners.get(channel) === listener) listeners.delete(channel);
          },
        } as unknown as Pick<Electron.IpcRenderer, "invoke" | "on" | "removeListener">;
        const bridge = createSuperwhisperBridge(ipc);
        await bridge.getStatus();
        await bridge.arm({ target: arm.target });
        await bridge.cancel({ armId: arm.armId });
        await bridge.listActiveArms();
        await bridge.listPendingDeliveries();
        await bridge.acknowledgeDelivery({ armId: arm.armId, deliveryId: delivery.deliveryId });
        await bridge.setRootOverride({ recordingsDir: null });
        await bridge.detectRecording?.();
        await bridge.listLosses?.();
        await bridge.forgetLosses?.({ captureIds: [arm.armId] });
        await bridge.settleInterrupted?.({ armId: arm.armId, failureCode: "app_closed" });
        assert.deepEqual(invocations, [
          [channels.getStatus],
          [channels.arm, { target: arm.target }],
          [channels.cancel, { armId: arm.armId }],
          [channels.listActiveArms],
          [channels.listPendingDeliveries],
          [channels.acknowledgeDelivery, { armId: arm.armId, deliveryId: delivery.deliveryId }],
          [channels.setRootOverride, { recordingsDir: null }],
          [channels.detectRecording],
          [channels.listLosses],
          [channels.forgetLosses, { captureIds: [arm.armId] }],
          [channels.settleInterrupted, { armId: arm.armId, failureCode: "app_closed" }],
        ]);

        const seen: SuperwhisperEvent[] = [];
        const unsubscribe = bridge.onEvent((event) => seen.push(event));
        const receive = listeners.get(channels.event);
        if (receive === undefined) throw new Error("Expected an IPC event listener");
        const electronEvent = {} as Electron.IpcRendererEvent;
        receive(electronEvent, null);
        receive(electronEvent, { type: "delivery-ready", delivery: { ...delivery, rawText: 123 } });
        receive(electronEvent, { type: "arm-updated", arm: { ...arm, state: "invalid" } });
        receive(electronEvent, { type: "arm-updated", arm });
        receive(electronEvent, { type: "delivery-ready", delivery });
        const question = {
          kind: "question",
          environmentId: "env",
          threadId: "thread",
          requestId: "request",
          questionId: "Which one?",
        };
        receive(electronEvent, {
          type: "arm-updated",
          arm: { ...arm, target: { ...question, requestId: "" } },
        });
        receive(electronEvent, { type: "arm-updated", arm: { ...arm, target: question } });
        assert.deepEqual(seen as unknown[], [
          { type: "arm-updated", arm },
          { type: "delivery-ready", delivery },
          { type: "arm-updated", arm: { ...arm, target: question } },
        ]);
        unsubscribe();
        assert.isFalse(listeners.has(channels.event));
      }),
  );
});
