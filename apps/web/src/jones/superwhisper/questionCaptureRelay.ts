import { answerDraftKey } from "@t3tools/client-runtime/jones/attention-notifications";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import type { SuperwhisperQuestionTarget } from "@t3tools/contracts/jones/superwhisper";
import type { AnyRouter } from "@tanstack/react-router";
import { randomUUID } from "../../lib/utils";
import { usePendingUserInputAnswers } from "../../questionAttachments";
import { getAnswerDraftStore } from "../attentionNotifications/attentionStores";
import type { QuestionFill } from "./finishQuestionFill";
import { pressQuestionCapture } from "./pressQuestionCapture";
import {
  applyQuestionCaptures,
  useQuestionCaptures,
  type QuestionCapturesState,
} from "./questionCaptures";

/**
 * Only the main window can reach the recorder, while the pop-out window holds the attachments of
 * the question it shows. The main window shares every question's recording with the pop-out,
 * presses the button for it, and lets it send a request the recording completed. Both are this
 * app at the same origin and build, so messages need no versioned decoding.
 */
type RelayMessage =
  | { readonly kind: "who" }
  | { readonly kind: "hello" }
  | { readonly kind: "bye" }
  | {
      readonly kind: "state";
      readonly state: QuestionCapturesState;
    }
  | {
      readonly kind: "press";
      readonly target: SuperwhisperQuestionTarget;
      readonly pressedAt: number;
    }
  | { readonly kind: "finish"; readonly id: string; readonly fill: QuestionFill }
  | { readonly kind: "finishing"; readonly id: string };

const CHANNEL_NAME = "jones-superwhisper-questions-v1";
const POPOUT_REPLY_TIMEOUT_MS = 1_500;
const ANSWER_SYNC_TIMEOUT_MS = 1_000;

function openChannel(onMessage: (message: RelayMessage) => void) {
  if (typeof BroadcastChannel === "undefined") return null;
  const channel = new BroadcastChannel(CHANNEL_NAME);
  channel.addEventListener("message", (event) => onMessage(event.data as RelayMessage));
  return {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel.postMessage takes no target origin
    post: (message: RelayMessage) => channel.postMessage(message),
    close: () => channel.close(),
  };
}

type Finisher = (fill: QuestionFill) => Promise<"accepted" | "silent">;
let popoutFinisher: Finisher | null = null;

/**
 * `none`: this window shows the question itself. `silent`: a pop-out has it but did not answer,
 * so only the user can say whether the answers are complete.
 */
export async function finishInPopout(fill: QuestionFill): Promise<"none" | "accepted" | "silent"> {
  const key = answerDraftKey(fill.environmentId, fill.threadId, fill.requestId);
  if (!popoutFinisher || getAnswerDraftStore().get(key)?.lease !== "popout") return "none";
  return popoutFinisher(fill);
}

export function startQuestionCaptureLeader(router: AnyRouter): () => void {
  const replies = new Map<string, () => void>();
  const channel = openChannel((message) => {
    switch (message.kind) {
      case "hello":
        popoutFinisher = finish;
        postState();
        break;
      case "bye":
        popoutFinisher = null;
        break;
      case "press":
        pressQuestionCapture(message.target, router, message.pressedAt);
        break;
      case "finishing":
        replies.get(message.id)?.();
        break;
    }
  });
  if (!channel) return () => {};
  const finish: Finisher = (fill) =>
    new Promise((resolve) => {
      const id = randomUUID();
      const timeout = setTimeout(() => {
        replies.delete(id);
        resolve("silent");
      }, POPOUT_REPLY_TIMEOUT_MS);
      replies.set(id, () => {
        clearTimeout(timeout);
        replies.delete(id);
        resolve("accepted");
      });
      channel.post({ kind: "finish", id, fill });
    });
  const postState = () => {
    const { supported, captures } = useQuestionCaptures.getState();
    channel.post({ kind: "state", state: { supported, captures } });
  };
  const unsubscribe = useQuestionCaptures.subscribe(postState);
  // An open pop-out answers with `hello`, so a reload of this window finds it again.
  channel.post({ kind: "who" });
  return () => {
    unsubscribe();
    channel.close();
    popoutFinisher = null;
  };
}

let relayPress: ((target: SuperwhisperQuestionTarget) => void) | null = null;

/** Presses the recorder button from whichever window shows the question. */
export function pressQuestionCaptureFromCard(
  target: SuperwhisperQuestionTarget,
  router: AnyRouter,
) {
  if (relayPress) relayPress(target);
  else pressQuestionCapture(target, router);
}

/** The answers reach this window on their own channel, which can trail the relay. */
async function answersArrived({ environmentId, threadId, requestId, answers }: QuestionFill) {
  const key = userInputDraftKey(environmentId, threadId, requestId);
  const arrived = () => {
    const local = usePendingUserInputAnswers.getState()[key];
    return Object.entries(answers).every(([id, text]) => local?.[id]?.customAnswer === text);
  };
  for (const startedAt = Date.now(); !arrived();) {
    if (Date.now() - startedAt > ANSWER_SYNC_TIMEOUT_MS) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

export function startQuestionCaptureFollower(
  finish: (fill: QuestionFill, maySend: boolean) => Promise<void>,
): () => void {
  const channel = openChannel((message) => {
    if (message.kind === "state") {
      applyQuestionCaptures(message.state);
    } else if (message.kind === "who") {
      hello();
    } else if (message.kind === "finish") {
      channel?.post({ kind: "finishing", id: message.id });
      void answersArrived(message.fill).then((arrived) => finish(message.fill, arrived));
    }
  });
  if (!channel) return () => {};
  const hello = () => channel.post({ kind: "hello" });
  relayPress = (target) => channel.post({ kind: "press", target, pressedAt: Date.now() });
  hello();
  const bye = () => channel.post({ kind: "bye" });
  window.addEventListener("pagehide", bye);
  return () => {
    window.removeEventListener("pagehide", bye);
    bye();
    channel.close();
    relayPress = null;
  };
}
