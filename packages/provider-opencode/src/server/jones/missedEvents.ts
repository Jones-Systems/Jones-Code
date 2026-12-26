import type { Event, Message, Part, SessionStatus } from "@opencode-ai/sdk/v2";

/**
 * The SDK reopens a dropped event stream by itself, but OpenCode never repeats the events sent in
 * between. This rebuilds one session's from its saved messages and its status, read in the reverse
 * order: what an idle session wrote is then already in the messages.
 */
export function missedOpenCodeEvents(input: {
  readonly sessionId: string;
  readonly status: SessionStatus | undefined;
  readonly messages: ReadonlyArray<{
    readonly info: Message;
    readonly parts: ReadonlyArray<Part>;
  }>;
  /** Prompts whose work is being followed; messages before the first belong to earlier turns. */
  readonly promptIds: ReadonlySet<string>;
  /** False while a prompt is still being sent, when an idle session has not started on it yet. */
  readonly promptsStarted: boolean;
  /** Parts whose final state already arrived. */
  readonly isSettled: (part: Part) => boolean;
}): ReadonlyArray<Event> {
  const { sessionId: sessionID } = input;
  const events: Array<Event> = [];
  const start = input.messages.findIndex(({ info }) => input.promptIds.has(info.id));
  const messages = start === -1 ? [] : input.messages.slice(start);
  for (const { info, parts } of messages) {
    if (info.role === "user") {
      events.push({ id: "", type: "message.updated", properties: { sessionID, info } });
      continue;
    }
    const completed = info.time.completed !== undefined;
    // Announced as running, so its parts are not completed with the text from before the gap.
    const running = { ...info, time: { created: info.time.created } };
    events.push({ id: "", type: "message.updated", properties: { sessionID, info: running } });
    for (const part of parts) {
      // OpenCode saves streamed text only when the part ends; until then the copy T3 has is newer.
      const open =
        !completed &&
        (part.type === "text" || part.type === "reasoning") &&
        part.time?.end === undefined;
      if (open || input.isSettled(part)) continue;
      events.push({
        id: "",
        type: "message.part.updated",
        properties: { sessionID, part, time: 0 },
      });
    }
    if (!completed) continue;
    events.push({ id: "", type: "message.updated", properties: { sessionID, info } });
    if (info.summary === true) {
      events.push({ id: "", type: "session.compacted", properties: { sessionID } });
    }
  }
  const status = input.status ?? { type: "idle" };
  const last = messages.at(-1)?.info;
  if (status.type === "idle" && input.promptsStarted && last !== undefined) {
    const finished = last.role === "assistant" && last.time.completed !== undefined;
    const error =
      last.role === "assistant" && last.error !== undefined
        ? last.error
        : finished
          ? undefined
          : {
              name: "UnknownError" as const,
              data: {
                message:
                  "OpenCode stopped before finishing this turn while T3 Code was reconnecting.",
              },
            };
    if (error !== undefined) {
      events.push({ id: "", type: "session.error", properties: { sessionID, error } });
    }
  }
  events.push({ id: "", type: "session.status", properties: { sessionID, status } });
  return events;
}
