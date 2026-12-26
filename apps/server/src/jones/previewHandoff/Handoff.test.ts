import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { chromium } from "playwright-core";
import { vi } from "vite-plus/test";
import { waitFor } from "../../preview/ServerBrowserPage.ts";
import { SubmissionSettle, ViewerInputSequence } from "./SubmissionSettle.ts";
import { makeTabHandoff } from "./TabHandoff.ts";
import * as Broker from "../../mcp/PreviewAutomationBroker.ts";
import { SessionControl } from "../../preview/SessionControl.ts";

it("drains accepted input before letting an agent resume", async () => {
  const control = new SessionControl("agent");
  await control.take("viewer");
  const generation = control.generation;
  const events: string[] = [];
  const queued = control.human("viewer", async () => {
    events.push("input");
  });
  const releasing = control.release("viewer", async () => {
    events.push("released");
  });
  const late = control.human("viewer", async () => {}).catch(() => "rejected");
  const blocked = control.agent("agent", async () => {}).catch(() => "blocked");
  await Promise.all([queued, releasing]);
  expect(await late).toBe("rejected");
  expect(await blocked).toBe("blocked");
  expect(events).toEqual(["input", "released"]);
  expect(control.generation).toBe(generation + 1);
});

it.effect("ignores page-supplied tab IDs and forgets a selected tab absent from live tabs", () =>
  Effect.gen(function* () {
    const broker = yield* Broker.make.pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const environmentId = EnvironmentId.make("environment");
    const scope = {
      environmentId,
      requestNamespace: "session",
      thread: {
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["preview"] as const),
      issuedAt: 1,
    };
    const host = { clientId: "client", environmentId };
    let connectionId = "";
    const targets: Array<string | undefined> = [];
    const events = yield* broker.connect(host);
    yield* Stream.runForEach(events, (event) => {
      connectionId = event.connectionId;
      if (event.type === "connected") return Effect.void;
      const { operation, tabId, requestId } = event.request;
      targets.push(tabId);
      return broker.respond({
        clientId: host.clientId,
        connectionId,
        requestId,
        ok: true,
        result:
          operation === "open"
            ? { tabId: "mine" }
            : operation === "evaluate"
              ? { tabId: "other" }
              : {},
      });
    }).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;
    for (const operation of ["open", "evaluate", "snapshot"] as const)
      yield* broker.invoke({ scope, operation, input: {} });
    yield* broker.focusHost({ ...host, connectionId, focused: true, liveTabs: [] });
    yield* broker.invoke({ scope, operation: "snapshot", input: {} });
    expect(targets).toEqual([undefined, "mine", "mine", undefined]);
  }),
);

it("Keep control cancels the current drain without invalidating the viewer", async () => {
  const control = new SessionControl("agent");
  await control.take("viewer");
  const generation = control.generation;
  const started = Promise.withResolvers<void>();
  const release = control.release("viewer", async (signal) => {
    started.resolve();
    return new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
  });
  expect(control.phase).toBe("releasing-input");
  await started.promise;
  expect(control.phase).toBe("releasing-navigation");
  expect(control.cancelRelease("other")).toBe(false);
  expect(control.cancelRelease("viewer")).toBe(true);
  await release;
  expect(control.generation).toBe(generation);
  expect(control.phase).toBe("idle");
  expect(await control.human("viewer", async () => "continued")).toBe("continued");
  await expect(
    control.release("viewer", async () => {
      throw new Error("failed key up");
    }),
  ).rejects.toThrow("failed key up");
  expect(control.controller).toBe("viewer");
});

it("disconnect without input has no hold, expiry invalidates even observations taken during a hold", async () => {
  vi.useFakeTimers();
  try {
    const control = new SessionControl("agent");
    const handoff = makeTabHandoff();
    const expired = vi.fn();
    await control.take("idle");
    await control.disconnect("idle");
    expect(control.held).toBe(false);
    await control.take("active");
    await control.disconnect("active", undefined, expired);
    handoff.saw(control, "agent", control.generation);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(control.handoffStatus).toMatchObject({ phase: "disconnect-hold", holdRemainingMs: 1 });
    await expect(control.agent("agent", async () => {})).rejects.toMatchObject({
      reason: "humanControl",
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(expired).toHaveBeenCalledOnce();
    expect(control.handoffStatus).toEqual({ phase: "idle", handoffOutcome: "unknown" });
    expect(handoff.needsSnapshot(control, "agent")).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("waits for a delayed submission, bounds a stalled navigation and reports lost mutations", async () => {
  vi.useFakeTimers();
  try {
    const submission = new SubmissionSettle();
    const signal = new AbortController().signal;
    submission.dispatched();
    const done = vi.fn();
    const released = submission.settle(() => false, signal).then(done);
    await vi.advanceTimersByTimeAsync(150);
    const request = {};
    submission.started({}, "GET");
    submission.started(request, "POST");
    expect(submission.pendingMutationCount).toBe(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(done).not.toHaveBeenCalled();
    submission.finished(request);
    await vi.advanceTimersByTimeAsync(50);
    await released;
    expect(done).toHaveBeenCalledWith("settled");
    submission.dispatched();
    const stalled = submission.settle(() => true, signal);
    await vi.advanceTimersByTimeAsync(5200);
    expect(await stalled).toBe("still-loading");
    submission.dispatched();
    submission.started(request, "PUT");
    submission.finished(request, true);
    const lost = submission.settle(() => false, signal);
    await vi.advanceTimersByTimeAsync(201);
    expect(await lost).toBe("unknown");
    const control = new SessionControl(null);
    await control.take("viewer");
    const navigation = Promise.withResolvers<void>();
    control.trackUntilHandoff(navigation.promise);
    const release = control.release("viewer");
    await vi.advanceTimersByTimeAsync(5200);
    await release;
    expect(control.handoffStatus).toEqual({ phase: "idle", handoffOutcome: "still-loading" });
    navigation.resolve();
  } finally {
    vi.useRealTimers();
  }
});

it("a sign-in barrier cannot acknowledge a missing frame or a closed viewer", async () => {
  const sequence = new ViewerInputSequence();
  sequence.received(1);
  const gap = sequence.through(3);
  sequence.received(3);
  await expect(gap).rejects.toThrow("incomplete");
  const next = new ViewerInputSequence();
  const pending = next.through(4);
  next.close();
  await expect(pending).rejects.toThrow("incomplete");
});

it("distinguishes an attached hidden element, a visible element and a detached element", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent("<button hidden>Continue</button>");
    const input = { selector: "button", timeoutMs: 1000 };
    await waitFor(page, { ...input, state: "attached" });
    await waitFor(page, { ...input, state: "hidden" });
    await expect(
      waitFor(page, { ...input, state: "visible", timeoutMs: 60 }),
    ).rejects.toMatchObject({ tag: "PreviewAutomationTimeoutError" });
    await page.setContent("<button>Continue</button>");
    await waitFor(page, { ...input, state: "visible" });
    await page.setContent("<p>Done</p>");
    await waitFor(page, { ...input, state: "hidden" });
  } finally {
    await browser.close();
  }
});
