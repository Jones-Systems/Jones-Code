import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Option from "effect/Option";
import { it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { AppRoot } from "~/AppRoot";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { appAtomRegistry as registry } from "~/rpc/atomRegistry";
import { getRouter } from "~/router";
import { environmentShell } from "~/state/shell";
import {
  environmentSession,
  readEnvironmentScope,
  readEnvironmentScopeAccess,
  refreshEnvironmentSession,
} from "~/state/session";
import { environmentThreadShells } from "~/state/threads";
import { useUiStateStore } from "~/uiStateStore";
import { DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS } from "../environmentFilters/model";
import { sidebarEnvironmentFiltersAtom } from "../environmentFilters/state";
import {
  ENVIRONMENT_ID,
  deferNextFakeAuthSession,
  installFakeEnvironment,
  publishFakeShellTitles,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../../test/render";

vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (original) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    original<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});
// Match the full-app fixture: unanswered unrelated RPCs must not add slow-request toasts.
vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

type Clock = {
  kind: "clock";
  nodeBefore: number;
  nodeAfter: number;
  browserNow: number;
  browserOrigin: number;
  nodeOrigin: number;
};
type KeyReceipt = { kind: "key"; enqueued: number; nodeOrigin: number };
type DragReceipt = { kind: "drag"; dragging: boolean; cancelled: boolean };
declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    rendererBoundedProbe: (
      action: "clock" | "key" | "drag",
      value?: string,
    ) => Promise<Clock | KeyReceipt | DragReceipt>;
  }
}

const N = 4_000;
const LIMIT = 256;
const GATES = Object.freeze({ enqueueHandlerMs: 100, inputFrameMs: 250, longTaskMs: 250 });
type Entry = { kind: string; at: number; [field: string]: unknown };
type Window = {
  name: string;
  start: number;
  end: number | null;
  entries: Entry[];
  capped: boolean;
  dropped: number;
  shellEmissions: number;
  quietListEmissions: number;
  sessionTransitions: { at: number; status: string; allowed: boolean }[];
  result: Record<string, unknown>;
};
type EventTiming = PerformanceEntry & {
  processingStart: number;
  processingEnd: number;
  interactionId?: number;
};
const keyOf = (row: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(row.environmentId, row.id));
const quietAtom = environmentThreadShells.quietThreadShellsAtom;
const shellAtom = environmentShell.stateValueAtom(ENVIRONMENT_ID);
const sessionAtom = environmentSession.sessionStateAtom(ENVIRONMENT_ID);

it("attributes setup only for the retained 4000-row AppRoot fixture", async () => {
  const bodyStart = performance.now();
  const report: Record<string, unknown> = {
    schema: "jones-renderer-bounded/1",
    authorityEffect: "none",
    sourceBase: "dcf6b3592d5d9e4c5d42600616e83fe9ab41984d",
    scenario: { rows: N, viewport: [1400, 900], currentSidebar: true, gates: GATES },
    interpretation: "Synthetic current-source diagnostic; no historical or installed-Mac attribution",
    warmup: {},
    windows: [] as Window[],
    postNavigationTyping: "not_observed",
    semanticOutcome: "not_observed",
    timingOutcome: "not_observed",
    errors: [] as string[],
  };
  const setupLedger: { stage: string; phase: string; at: number }[] = [];
  let setupStage = "initial";
  const checkpoint = (name: string, phase: string) => {
    setupStage = name;
    if (setupLedger.length >= 32) throw new Error("Setup ledger cap reached");
    const entry = { stage: name, phase, at: performance.now() - bodyStart };
    setupLedger.push(entry);
    console.info(`JONES_SETUP_STAGE ${JSON.stringify(entry)}`);
  };
  const stage = async <T,>(name: string, run: () => Promise<T>): Promise<T> => {
    checkpoint(name, "started");
    const result = await run();
    checkpoint(name, "complete");
    return result;
  };
  report.setupLedger = setupLedger;
  const windows = report.windows as Window[];
  const errors = report.errors as string[];
  let active: Window | undefined;
  const subscriptions: (() => void)[] = [];
  const observers: PerformanceObserver[] = [];
  const observerErrors: string[] = [];
  const observerLossReporting: Record<string, string> = { longtask: "not_observed", event: "not_observed" };
  let screen: Awaited<ReturnType<typeof render>> | undefined;
  let environment: Disposable | undefined;
  let authHold: ReturnType<typeof deferNextFakeAuthSession> | undefined;
  let clock: Disposable | undefined;
  let input: HTMLInputElement | undefined;
  const oldDrafts = useComposerDraftStore.getState();
  const oldUi = useUiStateStore.getState();
  const oldFilters = registry.get(sidebarEnvironmentFiltersAtom);
  const markNames: string[] = [];
  const frameIds = new Set<number>();
  const frame = () => new Promise<number>((resolve) => {
    const id = requestAnimationFrame((at) => { frameIds.delete(id); resolve(at); });
    frameIds.add(id);
  });
  const add = (w: Window, entry: Entry) => {
    if (w.entries.length + w.sessionTransitions.length >= LIMIT) w.capped = true;
    else w.entries.push(entry);
  };
  const mark = (w: Window, phase: string) => {
    const name = `renderer-bounded:${w.name}:${phase}`;
    markNames.push(name);
    performance.mark(name);
    add(w, { kind: "mark", at: performance.now(), phase });
  };
  const require = (condition: unknown, detail: string) => {
    if (!condition) throw new Error(detail);
  };
  // Leave two seconds for synchronous evidence output and owned cleanup under the 60s case limit.
  const bounded = async <T,>(operation: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("58s diagnostic body deadline")),
            Math.max(0, 58_000 - (performance.now() - bodyStart)));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const until = async (predicate: () => boolean, label: string, budget = 8_000) => {
    const started = performance.now();
    while (!predicate()) {
      require(performance.now() - started < budget, `${label}: bounded observation unavailable`);
      await bounded(frame());
    }
  };
  const rows = () => [...screen!.container.querySelectorAll<HTMLElement>("[data-thread-item]")];
  const membership = () => {
    const dom = rows();
    const quiet = registry.get(quietAtom);
    const domKeys = dom.map((row) => row.dataset.threadItem!);
    const quietKeys = quiet.map(keyOf);
    return {
      dom, quiet, domKeys, quietKeys,
      domUnique: new Set(domKeys).size,
      quietUnique: new Set(quietKeys).size,
    };
  };
  const coverage = () => {
    const m = membership();
    require(m.dom.length === N && m.domUnique === N, "incomplete/duplicate actual data-thread-item coverage");
    require(m.quiet.length === N && m.quietUnique === N, "incomplete/duplicate quiet shell coverage");
    require([...m.domKeys].sort().join("\n") === [...m.quietKeys].sort().join("\n"),
      "DOM and quiet shell membership disagree");
    return m;
  };
  const publicState = () => {
    const shell = registry.get(shellAtom);
    require(shell.status === "live" && Option.isSome(shell.snapshot), "shell is not live with snapshot");
    return {
      status: shell.status,
      generation: shell.generation,
      sequence: Option.getOrThrow(shell.snapshot).snapshotSequence,
      shellWaiting: registry.get(environmentShell.stateAtom(ENVIRONMENT_ID)).waiting,
    };
  };
  const nativeInput = (event: Event) => {
    const w = active;
    if (!w || (event.target !== input && !(event.target instanceof Element &&
      event.target.closest('[data-testid="composer-editor"]')))) return;
    const at = performance.now();
    add(w, {
      kind: event.type, at, nativeTimestamp: event.timeStamp, trusted: event.isTrusted,
      key: event instanceof KeyboardEvent ? event.key : null,
      target: event.target === input ? "auth-probe" : "composer",
    });
    if (event.type === "input") {
      const id = requestAnimationFrame(() => {
        frameIds.delete(id);
        add(w, { kind: "input-frame", at: performance.now(), inputAt: at });
      });
      frameIds.add(id);
    }
  };
  const takeRecords = () => {
    for (const observer of observers) accept(observer.takeRecords());
  };
  const accept = (entries: PerformanceEntryList) => {
    for (const entry of entries) {
      const w = windows.findLast((candidate) =>
        entry.startTime + (entry.entryType === "longtask" ? entry.duration : 0) >= candidate.start &&
        (candidate.end === null || entry.startTime <= candidate.end));
      if (!w) continue;
      const e = entry as EventTiming;
      add(w, {
        kind: entry.entryType, at: entry.startTime, duration: entry.duration, name: entry.name,
        ...(entry.entryType === "event" ? {
          processingStart: e.processingStart, processingEnd: e.processingEnd,
          interactionId: e.interactionId ?? null,
        } : {}),
      });
    }
  };
  const observe = (type: "longtask" | "event") => {
    try {
      require(PerformanceObserver.supportedEntryTypes.includes(type), `${type} unsupported`);
      let previousDropped = 0;
      const options = { type, buffered: false, ...(type === "event" ? { durationThreshold: 16 } : {}) };
      const observer = new PerformanceObserver((list, _observer, ...optional: { droppedEntriesCount?: number }[]) => {
        accept(list.getEntries());
        const count = optional[0]?.droppedEntriesCount;
        if (count === undefined) {
          if (observerLossReporting[type] !== "unavailable") observerErrors.push(`${type}: native dropped-entry reporting unavailable`);
          observerLossReporting[type] = "unavailable";
        } else observerLossReporting[type] = "available";
        const dropped = Math.max(0, (count ?? previousDropped) - previousDropped);
        previousDropped = count ?? previousDropped;
        if (active) active.dropped += dropped;
        else if (dropped) observerErrors.push(`${type}: ${dropped} dropped entries outside active window`);
        // observe() requests a dropped-entry count for the next callback; the standard clears that request after delivery.
        observer.observe(options);
      });
      observer.observe(options);
      observers.push(observer);
    } catch (error) {
      observerErrors.push(`${type}: ${String(error)}`);
    }
  };
  const calibrate = async () => {
    const result = await bounded(commands.rendererBoundedProbe("clock"));
    require(result.kind === "clock", "runner clock receipt missing");
    require((result as Clock).browserOrigin === performance.timeOrigin, "runner calibrated a different renderer clock");
    return result as Clock;
  };
  const drag = async (key: string, allowed: boolean) => {
    const receipt = await bounded(commands.rendererBoundedProbe("drag", key));
    require(receipt.kind === "drag", "native drag receipt missing");
    const d = receipt as DragReceipt;
    require(d.cancelled && d.dragging === allowed, `real row drag ${allowed ? "restoration" : "denial"} unproved: ${JSON.stringify(d)}`);
    return d;
  };
  const measure = async (
    name: string,
    key: string,
    stimulus: (w: Window, typing: Promise<KeyReceipt>) => Promise<void>,
  ) => {
    // Identity maps and row coverage are intentionally outside the timed interval.
    const before = coverage();
    const identities = new Map(before.quiet.map((row) => [keyOf(row), row]));
    const sourceOrder = [...before.quietKeys];
    const shellBefore = publicState();
    await bounded(frame());
    takeRecords();
    const clockBefore = await calibrate();
    const w: Window = {
      name, start: performance.now(), end: null, entries: [], capped: false, dropped: 0,
      shellEmissions: 0, quietListEmissions: 0, sessionTransitions: [],
      result: { semantic: "not_observed", timing: { outcome: "not_observed" },
        clockBefore, shellBefore, nativeReceipt: "not_observed" },
    };
    windows.push(w);
    active = w;
    mark(w, "start");
    // The runner command starts before the stimulus is awaited. Neither dispatchEvent nor fill is used.
    const typing = bounded(commands.rendererBoundedProbe("key", key)).then((receipt) => {
      require(receipt.kind === "key", "native keyboard enqueue receipt missing");
      return receipt as KeyReceipt;
    });
    // Attach a rejection handler immediately, even if the stimulus fails first.
    void typing.catch(() => {});
    try {
      await bounded(stimulus(w, typing));
      // End is the first observed rendered semantic completion; never extend it to await input.
      w.end = performance.now();
      mark(w, "semantic-rendered");
      const receipt = await typing;
      w.result.nativeReceipt = receipt;
      await until(() => w.entries.some((entry) => entry.kind === "input-frame"), "native input/frame", 2_000);
      await bounded(frame());
      await bounded(frame());
      takeRecords();
      const clockAfter = await calibrate();
      const originsMatch = receipt.nodeOrigin === clockBefore.nodeOrigin &&
        receipt.nodeOrigin === clockAfter.nodeOrigin;
      const lower = Math.min(
        clockBefore.browserNow + receipt.enqueued - clockBefore.nodeAfter,
        clockAfter.browserNow + receipt.enqueued - clockAfter.nodeAfter,
      );
      const upper = Math.max(
        clockBefore.browserNow + receipt.enqueued - clockBefore.nodeBefore,
        clockAfter.browserNow + receipt.enqueued - clockAfter.nodeBefore,
      );
      // Calibrations bracket both clocks; disjoint offset intervals indicate drift/unknown mapping.
      const offsets = [clockBefore, clockAfter].map((c) => [c.nodeBefore - c.browserNow, c.nodeAfter - c.browserNow]);
      const clocksOverlap = Math.max(...offsets.map((o) => o[0]!)) <= Math.min(...offsets.map((o) => o[1]!));
      const comparable = originsMatch && clocksOverlap && Number.isFinite(lower) &&
        upper >= lower && upper - lower <= 20;
      const overlapping = comparable && lower >= w.start && upper <= w.end;
      const handlers = w.entries.filter((entry) => entry.kind === "keydown" && entry.key === key);
      const inputs = w.entries.filter((entry) => entry.kind === "input");
      const frames = w.entries.filter((entry) => entry.kind === "input-frame");
      const trusted = handlers.length === 1 && inputs.length === 1 &&
        handlers[0]!.trusted === true && inputs[0]!.trusted === true &&
        typeof handlers[0]!.nativeTimestamp === "number" &&
        handlers[0]!.nativeTimestamp >= lower - 1 && handlers[0]!.nativeTimestamp <= handlers[0]!.at;
      const handlerDelayUpper = trusted && comparable ? handlers[0]!.at - lower : null;
      const frameDelay = inputs.length === 1 && frames.length === 1 ? frames[0]!.at - inputs[0]!.at : null;
      const longTasks = w.entries.filter((entry) => entry.kind === "longtask" &&
        entry.at <= w.end! && entry.at + Number(entry.duration) >= w.start);
      const maxLongTask = longTasks.length ? Math.max(...longTasks.map((entry) => Number(entry.duration))) : null;
      w.result.timing = {
        clockBefore, clockAfter, enqueue: { lower, upper, uncertaintyMs: upper - lower, comparable },
        nativeEnqueueDefinition: "runner immediately before Playwright keyboard.type; calibrated to renderer performance.now; includes protocol transit",
        overlap: overlapping ? "observed" : "unproved",
        nativeHandlers: handlers.length, nativeInputs: inputs.length, trusted,
        enqueueHandlerUpperMs: handlerDelayUpper, inputFrameMs: frameDelay,
        longTasks: { status: longTasks.length ? "observed" : "not_observed", count: longTasks.length, maxMs: maxLongTask },
        eventTiming: { support: observerErrors.length ? "see observerErrors" : "available", entries: w.entries.filter((entry) => entry.kind === "event").length,
          zeroEntriesMeans: "not_observed at native minimum 16ms, not unsupported or a zero-duration claim" },
        observerErrors: [...observerErrors], dropped: w.dropped, capped: w.capped,
        outcome: overlapping && trusted && handlers[0]!.at >= upper && handlerDelayUpper !== null &&
          handlerDelayUpper <= GATES.enqueueHandlerMs && frameDelay !== null && frameDelay <= GATES.inputFrameMs &&
          (maxLongTask === null || maxLongTask <= GATES.longTaskMs) && !w.capped && w.dropped === 0 &&
          observerErrors.length === 0 ? "pass" : "failure_or_unavailable",
      };
      const after = coverage();
      const changed = after.quiet.filter((row) => identities.get(keyOf(row)) !== row);
      w.result.counts = {
        shellEmissions: w.shellEmissions, quietListEmissions: w.quietListEmissions,
        domRows: after.dom.length, domUnique: after.domUnique, quietRows: after.quiet.length,
        quietUnique: after.quietUnique, changedIdentities: changed.length, unchangedIdentities: N - changed.length,
        sourceOrderPreserved: after.quietKeys.join("\n") === sourceOrder.join("\n"),
      };
      w.result.shell = { before: shellBefore, after: publicState() };
      return { w, before, after, changed, shellBefore, shellAfter: publicState() };
    } catch (error) {
      w.result.failure = String(error);
      throw error;
    } finally {
      w.end ??= performance.now();
      active = undefined;
    }
  };
  try {
    // Only wall-clock Date is fixed. performance, native input, timers and animation frames stay real.
    checkpoint("fixture", "started");
    clock = fakeTimers({ toFake: ["Date"], now: new Date("2026-03-18T09:00:30.000Z") });
    const fixtures = Array.from({ length: N }, (_, i) => ({
      ...threadWithHistory(`bounded-${String(i).padStart(4, "0")}`, i < 2 ? 1 : 0),
      settledOverride: "active" as const,
    }));
    environment = installFakeEnvironment(fixtures, { sidebarOperations: true });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS, onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
      legacySidebarEnabled: false, threadActivityWindowEnabled: false, sidebarWorkingShelfEnabled: false,
    });
    useUiStateStore.setState({ sidebarProjectScopeKey: null });
    registry.set(sidebarEnvironmentFiltersAtom, DEFAULT_SIDEBAR_ENVIRONMENT_FILTERS);
    checkpoint("fixture", "complete");
    await stage("viewport", () => bounded(page.viewport(1400, 900)));
    const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${fixtures[0]!.id}`] }));
    await stage("router-load", () => bounded(router.load()));
    const container = document.createElement("div");
    container.style.cssText = "height:900px;width:1400px";
    screen = await stage("app-root-render", () => bounded(render(<AppRoot router={router} />, { container, router: false })));
    input = document.createElement("input");
    input.setAttribute("aria-label", "Bounded auth native input probe");
    input.style.cssText = "position:fixed;right:8px;top:8px;width:100px;z-index:99999";
    document.body.append(input);
    await stage("rows-auth-readiness", () => until(() => rows().length === N && registry.get(quietAtom).length === N &&
      registry.get(sessionAtom)._tag === "Success" && !registry.get(sessionAtom).waiting &&
      readEnvironmentScope(ENVIRONMENT_ID, "orchestration:operate"), "full app/auth/4000 rows"));
    checkpoint("coverage", "started");
    const initial = coverage();
    require(initial.quiet.every((row) => row.source.lineage.parentThreadId === null &&
      row.source.archivedAt === null && row.source.settledOverride === "active"), "fixture is not top-level/unarchived/unsettled");
    require(initial.dom.every((row) => row.querySelector('[data-testid="sidebar-row-card"]')), "current Sidebar cards not mounted");
    checkpoint("coverage", "complete");
    await stage("fonts", () => bounded(document.fonts.ready));
    const editor = page.getByTestId("composer-editor");
    await stage("composer-click", () => bounded(userEvent.click(editor)));
    await stage("composer-type", () => bounded(userEvent.type(editor, "bounded draft ")));
    await stage("draft-readback", () => until(() => !!document.querySelector('[data-testid="composer-editor"]')?.textContent?.includes("bounded draft"), "warm composer draft"));
    const firstKey = initial.domKeys[0]!;
    const firstRow = initial.dom[0]!;
    const targetId = initial.quiet.find((row) => keyOf(row) === firstKey)!.id;
    require(firstRow.querySelector('[aria-label="Snooze thread"]'), "real row snooze action absent with grants");
    const initialDrag = await stage("positive-native-drag", () => drag(firstKey, true));
    await stage("composer-refocus", () => bounded(userEvent.click(editor)));
    let idleShell = 0;
    let idleQuiet = 0;
    subscriptions.push(registry.subscribe(shellAtom, () => {
      if (active) { active.shellEmissions++; add(active, { kind: "shell-notification", at: performance.now() }); }
      else idleShell++;
    }));
    subscriptions.push(registry.subscribe(quietAtom, () => {
      if (active) { active.quietListEmissions++; add(active, { kind: "quiet-notification", at: performance.now() }); }
      else idleQuiet++;
    }));
    subscriptions.push(registry.subscribe(sessionAtom, () => {
      if (!active) return;
      const access = readEnvironmentScopeAccess(ENVIRONMENT_ID, "orchestration:operate");
      if (active.entries.length + active.sessionTransitions.length >= LIMIT) active.capped = true;
      else active.sessionTransitions.push({ at: performance.now(), status: access.status,
        allowed: readEnvironmentScope(ENVIRONMENT_ID, "orchestration:operate") });
    }));
    document.addEventListener("keydown", nativeInput, true);
    document.addEventListener("input", nativeInput, true);
    observe("longtask");
    observe("event");
    checkpoint("idle-frames", "started");
    const idleStart = performance.now();
    await bounded(frame());
    await bounded(frame());
    checkpoint("idle-frames", "complete");
    report.warmup = { elapsedMs: performance.now() - bodyStart, idleMs: performance.now() - idleStart,
      idleShellEmissions: idleShell, idleQuietListEmissions: idleQuiet, shell: publicState(),
      auth: { tag: registry.get(sessionAtom)._tag, waiting: registry.get(sessionAtom).waiting,
        access: readEnvironmentScopeAccess(ENVIRONMENT_ID, "orchestration:operate").status },
      coverage: { domRows: initial.dom.length, domUnique: initial.domUnique, quietRows: initial.quiet.length,
        quietUnique: initial.quietUnique }, initialDrag, draft: "bounded draft ",
      clock: "Date only frozen at 2026-03-18T09:00:30.000Z; performance/timers/rAF real",
      filters: { status: "all (production initial state)", activityWindow: false, project: null, environments: "all" } };
    require(idleShell === 0 && idleQuiet === 0, "warm app is not quiet before frozen windows");
    checkpoint("warmup-controls", "complete");
    report.setupOutcome = "pass";
    return; // Setup-only: never enter publication/auth measurement windows.

    const smallTitle = "bounded small renamed";
    const small = await measure("small-publication", "x", async () => {
      await publishFakeShellTitles("event", new Map([[targetId, smallTitle]]));
      await until(() => !!firstRow.textContent?.includes(smallTitle), "small title rendered");
    });
    require(small.after.quietKeys.join("\n") === small.before.quietKeys.join("\n"), "small source ordering changed");
    require(small.w.quietListEmissions === 1 && small.changed.length === 1 &&
      small.changed[0]!.id === targetId && small.changed[0]!.title === smallTitle,
      "small publication must emit one quiet list and replace exactly one correct quiet row");
    small.w.result.semantic = "pass";

    const titles = new Map(fixtures.map((fixture, i) => [fixture.id, `bounded bulk ${String(i).padStart(4, "0")}`]));
    const lastDom = rows().at(-1)!;
    const lastId = registry.get(quietAtom).find((row) => keyOf(row) === lastDom.dataset.threadItem)!.id;
    const bulk = await measure("bulk-publication", "y", async () => {
      await publishFakeShellTitles("snapshot", titles);
      await until(() => !!lastDom.textContent?.includes(titles.get(lastId)!), "bulk sentinel rendered");
    });
    const domByKey = new Map(bulk.after.dom.map((row) => [row.dataset.threadItem!, row]));
    require(bulk.w.quietListEmissions === 1 && bulk.changed.length === N, "bulk quiet count/identity mismatch");
    require(bulk.after.quietKeys.join("\n") === bulk.before.quietKeys.join("\n"), "bulk source ordering changed");
    require(bulk.after.quiet.every((row) => row.title === titles.get(row.id) &&
      domByKey.get(keyOf(row))?.textContent?.includes(titles.get(row.id)!)), "bulk titles missing from quiet shells or actual DOM");
    bulk.w.result.semantic = "pass";

    await bounded(userEvent.click(page.getByRole("textbox", { name: "Bounded auth native input probe" })));
    authHold = deferNextFakeAuthSession();
    const auth = await measure("auth-refresh", "z", async (w, typing) => {
      const refreshing = refreshEnvironmentSession(ENVIRONMENT_ID);
      void refreshing.catch(() => {});
      try {
        await until(() => authHold!.requests === 1 &&
          readEnvironmentScopeAccess(ENVIRONMENT_ID, "orchestration:operate").status === "checking" &&
          !readEnvironmentScope(ENVIRONMENT_ID, "orchestration:operate") &&
          !firstRow.querySelector('[aria-label="Snooze thread"]'), "checking/false rendered with row action denied");
        mark(w, "checking-rendered");
        w.result.rowActionWhileChecking = "Snooze thread absent on the real mounted row";
        await typing;
        w.result.deniedDrag = await drag(firstKey, false);
        authHold!.release();
        await refreshing;
        await until(() => registry.get(sessionAtom)._tag === "Success" && !registry.get(sessionAtom).waiting &&
          readEnvironmentScope(ENVIRONMENT_ID, "orchestration:operate") &&
          !!firstRow.querySelector('[aria-label="Snooze thread"]'), "equivalent grants/action rendered again");
      } finally { authHold!.release(); }
    });
    require(authHold.requests === 1, `auth must make exactly one HTTP session request; observed ${authHold.requests}`);
    const checkingIndex = auth.w.sessionTransitions.findIndex((entry) => entry.status === "checking" && !entry.allowed);
    const grantedIndex = auth.w.sessionTransitions.findIndex((entry, i) => i > checkingIndex && entry.status === "granted" && entry.allowed);
    require(checkingIndex >= 0 && grantedIndex > checkingIndex, "auth checking/false then granted/true not observed");
    require(auth.w.shellEmissions === 0 && auth.w.quietListEmissions === 0 && auth.changed.length === 0,
      "auth changed shell state, quiet list, or quiet shell identities");
    require(JSON.stringify(auth.shellBefore) === JSON.stringify(auth.shellAfter) &&
      auth.after.quietKeys.join("\n") === auth.before.quietKeys.join("\n"), "auth changed shell sequence/generation/order");
    auth.w.result.authRequests = authHold.requests;
    auth.w.result.rowActionAfterRefresh = "Snooze thread restored on the real mounted row";
    auth.w.result.restoredDrag = await drag(firstKey, true);
    auth.w.result.semantic = "pass";

    require(document.querySelector('[data-testid="composer-editor"]')?.textContent?.includes("bounded draft xy"), "composer draft lost during windows");
    await bounded(act(() => router.navigate({ to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: fixtures[1]!.id } })));
    await bounded(userEvent.click(editor));
    await bounded(userEvent.type(editor, "after navigation"));
    await until(() => !!document.querySelector('[data-testid="composer-editor"]')?.textContent?.includes("after navigation"), "real typing after navigation");
    await bounded(act(() => router.navigate({ to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: fixtures[0]!.id } })));
    await until(() => !!document.querySelector('[data-testid="composer-editor"]')?.textContent?.includes("bounded draft xy"), "original composer draft restored on navigation");
    await bounded(userEvent.click(editor));
    await bounded(userEvent.type(editor, " after"));
    await until(() => !!document.querySelector('[data-testid="composer-editor"]')?.textContent?.includes("bounded draft xy after"), "real typing after return");
    report.postNavigationTyping = "pass";
    report.semanticOutcome = "pass";
    report.timingOutcome = windows.every((w) => (w.result.timing as { outcome?: string } | undefined)?.outcome === "pass") ? "pass" : "failure_or_unavailable";
  } catch (error) {
    errors.push(String(error));
    report.failurePhase = setupStage;
    report.setupOutcome = "failure_or_unavailable";
    report.semanticOutcome = "failure_or_unavailable";
  } finally {
    active = undefined;
    const cleanup: Record<string, string> = {};
    const clean = (name: string, action: () => void) => {
      try { action(); cleanup[name] = "complete"; }
      catch (error) { cleanup[name] = "failed_or_unknown"; errors.push(`${name}: ${String(error)}`); }
    };
    clean("held-auth-release", () => authHold?.release());
    clean("observer-drain", takeRecords);
    observers.forEach((observer, i) => clean(`observer-${i}`, () => observer.disconnect()));
    subscriptions.reverse().forEach((unsubscribe, i) => clean(`subscription-${i}`, unsubscribe));
    clean("input-listeners", () => {
      document.removeEventListener("keydown", nativeInput, true);
      document.removeEventListener("input", nativeInput, true);
    });
    clean("marks", () => { for (const name of markNames) performance.clearMarks(name); });
    clean("frames", () => { for (const id of frameIds) cancelAnimationFrame(id); });
    clean("input-probe", () => input?.remove());
    try {
      if (screen && performance.now() - bodyStart >= 58_000) cleanup.app = "not_started_deadline_expired";
      else if (screen) { await bounded(screen[Symbol.asyncDispose]()); cleanup.app = "complete"; }
      else cleanup.app = "not_observed";
    }
    catch (error) { cleanup.app = "failed_or_unknown"; errors.push(`app cleanup: ${String(error)}`); }
    clean("auth-fixture", () => authHold?.[Symbol.dispose]());
    clean("environment-fixture", () => environment?.[Symbol.dispose]());
    clean("date-clock", () => clock?.[Symbol.dispose]());
    clean("draft-store", () => useComposerDraftStore.setState(oldDrafts));
    clean("ui-store", () => useUiStateStore.setState(oldUi));
    clean("environment-filters", () => registry.set(sidebarEnvironmentFiltersAtom, oldFilters));
    for (const w of windows) {
      const timing = w.result.timing as Record<string, unknown>;
      const tasks = w.entries.filter((entry) => entry.kind === "longtask" &&
        entry.at <= w.end! && entry.at + Number(entry.duration) >= w.start);
      const max = tasks.length ? Math.max(...tasks.map((entry) => Number(entry.duration))) : null;
      timing.longTasks = { status: tasks.length ? "observed" : "not_observed", count: tasks.length, maxMs: max };
      timing.capped = w.capped;
      timing.dropped = w.dropped;
      if (w.capped || w.dropped || observerErrors.length || (max !== null && max > GATES.longTaskMs))
        timing.outcome = "failure_or_unavailable";
    }
    report.cleanup = cleanup;
    report.timingOutcome = windows.length === 3 && windows.every((w) =>
      (w.result.timing as { outcome?: string }).outcome === "pass") ? "pass" : "failure_or_unavailable";
    report.observerErrors = observerErrors;
    report.observerLossReporting = observerLossReporting;
    report.notObservedWindows = ["small-publication", "bulk-publication", "auth-refresh"].filter((name) =>
      !windows.some((w) => w.name === name));
    report.elapsedMs = performance.now() - bodyStart;
    report.outcome = report.setupOutcome === "pass" &&
      errors.length === 0 && observerErrors.length === 0 ? "setup_pass_only" : "failure_or_unavailable";
    // Emit structured details before the final throw, including partial/not-observed windows.
    console.info(`JONES_RENDERER_BOUNDED_JSON ${JSON.stringify(report)}`);
    if (report.outcome !== "setup_pass_only") throw new Error("Bounded renderer setup failed/unavailable; see JONES_RENDERER_BOUNDED_JSON");
  }
}, 60_000);
