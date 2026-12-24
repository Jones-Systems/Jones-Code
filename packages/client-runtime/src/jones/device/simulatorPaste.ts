// oxlint-disable effecttsgo/global-timers -- This browser and WebView transport runs without an Effect runtime.
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Why a paste did not reach the device. The text is never part of a failure. */
export type DevicePasteFailure =
  | "too-long"
  | "unsupported"
  | "disconnected"
  | "rejected"
  | "unanswered";

/** Below the direct gateway's 1 MiB message limit, which closes the input socket when exceeded. */
const MAX_MESSAGE_BYTES = 512 * 1024;
// serve-sim gives up on a clipboard write after 30 s and on a busy clipboard after 1 s.
const ANSWER_TIMEOUT_MS = 35_000;

const decodeAnswer = Schema.decodeUnknownOption(
  Schema.Struct({ requestId: Schema.Int, ok: Schema.Boolean }),
);

/**
 * serve-sim's paste input message: the hub writes the simulator's clipboard and presses Cmd+V
 * inside its ordered input queue, so keys sent before and after stay in order. It travels on
 * the input socket, which already belongs to one device and needs operate permission.
 */
export function createSimulatorPaste(options: {
  readonly encode: (body: { requestId: number; text: string }) => Uint8Array<ArrayBuffer>;
  /** False when input is not connected, so nothing was sent. */
  readonly send: (message: Uint8Array<ArrayBuffer>) => boolean;
}) {
  const waiting = new Map<number, (failure: DevicePasteFailure | null) => void>();
  let lastRequestId = 0;

  return {
    async send(text: string): Promise<DevicePasteFailure | null> {
      if (text.length > MAX_MESSAGE_BYTES) return "too-long";
      const requestId = ++lastRequestId;
      const message = options.encode({ requestId, text });
      if (message.byteLength > MAX_MESSAGE_BYTES) return "too-long";
      if (!options.send(message)) return "disconnected";
      return new Promise((resolve) => {
        const timer = setTimeout(() => settle("unanswered"), ANSWER_TIMEOUT_MS);
        const settle = (failure: DevicePasteFailure | null) => {
          clearTimeout(timer);
          waiting.delete(requestId);
          resolve(failure);
        };
        waiting.set(requestId, settle);
      });
    },
    receive(payload: unknown) {
      const answer = decodeAnswer(payload);
      if (Option.isSome(answer))
        waiting.get(answer.value.requestId)?.(answer.value.ok ? null : "rejected");
    },
    /** The socket is gone, so no answer can arrive. A paste is never repeated on another one. */
    disconnect() {
      for (const settle of waiting.values()) settle("disconnected");
    },
  };
}
