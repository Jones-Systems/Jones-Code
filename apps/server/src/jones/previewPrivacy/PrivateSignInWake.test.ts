import { expect, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { describe, vi } from "vite-plus/test";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import { idleThreadProjection, liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { SessionControl } from "../../preview/SessionControl.ts";
import { makePrivateSignIn, PrivatePageChanged } from "./PrivateSignIn.ts";
import * as PrivateSignInWake from "./PrivateSignInWake.ts";

describe("who is told that a private sign-in is over", () => {
  const setup = (...keys: ReadonlyArray<string>) => {
    const order: Array<string> = [];
    const tabs = new Map(keys.map((key) => [key, { control: new SessionControl(null) }]));
    const prepareRelease = vi.fn(async () => ({
      navStatus: { _tag: "Idle" as const },
      current: () => true,
    }));
    const privacy = makePrivateSignIn({
      tabs,
      prepareRelease,
      publish: async (key, isPrivate) => void order.push(`${key} ${isPrivate}`),
      releaseViewer: async () => {},
      discardRecording: async () => {},
      changed: () => {},
      askedSignInOver: (key, how) => void order.push(`${key} ${how}`),
    });
    return { privacy, prepareRelease, order, told: () => order.filter((e) => /ed$/.test(e)) };
  };

  it("tells it once, after the release, and not for a page-change warning", async () => {
    const { privacy, prepareRelease, order, told } = setup("tab");
    await privacy.start("tab");
    privacy.claim("tab", "owner");
    await expect(privacy.end("tab", "other")).rejects.toThrow();
    prepareRelease.mockRejectedValueOnce(new PrivatePageChanged({ warningId: "warning" }));
    await expect(privacy.end("tab", "owner", null)).rejects.toThrow();
    expect(told()).toEqual([]);
    expect(privacy.isPrivate("tab")).toBe(true);

    await Promise.all([privacy.end("tab", "owner", "warning"), privacy.end("tab", "owner")]);
    await privacy.end("tab", "owner");
    expect(order.slice(-2)).toEqual(["tab false", "tab ended"]);
    expect(told()).toEqual(["tab ended"]);
    privacy.forget("tab");
    expect(told()).toHaveLength(1);
  });

  it("stays silent for a person's own sign-in, and remembers a request they take over", async () => {
    const { privacy, told } = setup("tab");
    await privacy.start("tab", "owner");
    await privacy.end("tab", "owner");
    await privacy.start("tab", "owner");
    privacy.forget("tab");
    expect(told()).toEqual([]);

    const taken = setup("tab");
    await taken.privacy.start("tab");
    await taken.privacy.start("tab", "owner");
    await taken.privacy.end("tab", "owner");
    expect(taken.told()).toEqual(["tab ended"]);
  });

  it("waits for the last pop-up before reporting a closed sign-in", async () => {
    const { privacy, told } = setup("tab", "popup");
    await privacy.start("tab");
    privacy.popupFrom("tab").join("popup");
    privacy.forget("tab");
    privacy.forget("tab");
    expect(told()).toEqual([]);
    privacy.forget("popup");
    expect(told()).toEqual(["tab closed"]);
  });

  it("starts nothing when the server closes its tabs to stop", async () => {
    const { privacy, told } = setup("tab");
    await privacy.start("tab");
    privacy.stop();
    privacy.forget("tab");
    expect(told()).toEqual([]);
  });
});

const threadId = ThreadId.make("thread:asked");
const otherId = ThreadId.make("thread:other");

const create = Effect.fnUntraced(function* (id: ThreadId) {
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make(`seed:${id}`),
        type: "thread.created",
        threadId: id,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(liveThreadShell(id)).thread,
      },
    ],
  });
});
const readThread = Effect.fnUntraced(function* (id: ThreadId) {
  return yield* (yield* ThreadManagement.ThreadManagementService).getThreadRecords(id, [
    "messages",
    "runs",
  ]);
});
const say = Effect.fnUntraced(function* (text: string) {
  yield* (yield* ThreadManagement.ThreadManagementService).dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`command:${text}`),
    threadId,
    messageId: MessageId.make(`message:${text}`),
    text,
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "user",
    creationSource: "web",
  });
  return (yield* readThread(threadId)).runs.at(-1)!;
});
/** Sends the wake and returns the run it made, once the thread has it. */
const wake = Effect.fnUntraced(function* (id: ThreadId, how: "ended" | "closed" = "ended") {
  const eventSink = yield* EventSink.EventSinkV2;
  yield* (yield* PrivateSignInWake.PrivateSignInWake).send(id, how);
  yield* eventSink.stream({ afterSequence: 0 }).pipe(
    Stream.filter(
      ({ event }) =>
        event.type === "run.created" &&
        event.threadId === id &&
        event.payload.userMessageId.startsWith("message:private-sign-in:"),
    ),
    Stream.runHead,
  );
  const { messages, runs } = yield* readThread(id);
  const message = messages.find(({ notification }) => notification !== undefined)!;
  return { message, run: runs.find(({ userMessageId }) => userMessageId === message.id)! };
});
const layer = PrivateSignInWake.layer.pipe(
  Layer.provideMerge(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "private-sign-in-wake",
      adapterRegistry: ProviderAdapterRegistry.layerSingle(
        McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          model: "gpt-5",
          cwd: process.cwd(),
          capabilities: CodexProviderCapabilities,
          turns: [],
        }),
      ),
    }),
  ),
);

it.effect("an idle or settled thread starts a run that says only that the sign-in ended", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* create(threadId);
    yield* threads.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("command:settle"),
      threadId,
    });
    const { message, run } = yield* wake(threadId);
    expect(run.status).not.toBe("queued");
    expect((yield* threads.getThreadShell(threadId))?.settledOverride ?? null).toBeNull();
    expect(message.text).toBe(
      "The private sign-in you asked for ended. That does not mean it worked: take a fresh preview_snapshot to check.",
    );
    expect(message.notification).toEqual({
      source: { kind: "system" },
      outcome: "updated",
      summary: "Private sign-in ended",
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("a wake waits for the running turn", () =>
  Effect.gen(function* () {
    yield* create(threadId);
    const active = yield* say("working");
    const { run } = yield* wake(threadId);
    expect(run).toMatchObject({ status: "queued" });
    expect(run.queueHeld).not.toBe(true);
    expect((yield* readThread(threadId)).runs.find(({ id }) => id === active.id)?.status).toBe(
      active.status,
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("a wake stays held in a thread the person stopped", () =>
  Effect.gen(function* () {
    yield* create(threadId);
    const active = yield* say("working");
    yield* (yield* ThreadManagement.ThreadManagementService).dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("command:stop"),
      threadId,
      runId: active.id,
    });
    const { run } = yield* wake(threadId);
    expect(run).toMatchObject({ status: "queued", queueHeld: true });
  }).pipe(Effect.provide(layer)),
);

it.effect("an archived thread is left alone, and a missing one fails without a sound", () =>
  Effect.gen(function* () {
    yield* create(threadId);
    yield* create(otherId);
    yield* (yield* ThreadManagement.ThreadManagementService).dispatch({
      type: "thread.archive",
      commandId: CommandId.make("command:archive"),
      threadId,
    });
    const wakes = yield* PrivateSignInWake.PrivateSignInWake;
    yield* wakes.send(threadId, "ended");
    yield* wakes.send(ThreadId.make("thread:missing"), "ended");
    const { message } = yield* wake(otherId, "closed");
    expect(message.text).toContain("because its browser tab closed");
    expect((yield* readThread(threadId)).messages).toEqual([]);
  }).pipe(Effect.provide(layer)),
);
