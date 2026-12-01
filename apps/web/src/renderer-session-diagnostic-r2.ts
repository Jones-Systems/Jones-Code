// Scratch only. Root 5af0f65c owns application, transfer, execution and removal.
// Target: apps/web/src/renderer-session-diagnostic-r2.ts at aad1b44e292f97b01907d43b4fc90cd3928e8e6a.
// No static imports: the foreign-hook check must precede the counter and React.
type Any = any;
type Numbers = Record<string, number>;
type Fiber = { tag: number; type: Any; child: Fiber | null; sibling: Fiber | null;
  memoizedProps: Any; alternate: Fiber | null; flags: number };
type FixtureRow = { environmentId: string; id: string; projectId: string; title: string };
export type ReadyInput = {
  sourceHead: "aad1b44e292f97b01907d43b4fc90cd3928e8e6a";
  environmentId: string;
  // Independently retained synthetic expectation, never copied from this page's current QL.
  expectedRows: readonly FixtureRow[];
  expectedConfiguration: {
    filter: string; projectScope: string;
    // -1 means the corresponding shelf header is absent from the mounted tree.
    working: -1 | 0 | 1; snoozed: -1 | 0 | 1; settled: -1 | 0 | 1;
    familyMounts: number;
  };
  // Exact synthetic session endpoint, without query, fragment or user information.
  sessionResourceUrl: string;
};
const KEY = "__jonesRendererSessionDiagnosticR2";
const SYMBOL = Symbol.for("t3code.renderCounter");
const HEAD = "aad1b44e292f97b01907d43b4fc90cd3928e8e6a";
const TAGS = new Set([0, 1, 11, 14, 15]);
const NAMES = ["Sidebar", "SortableThreadRow", "NonSortableThreadRow", "SidebarThreadRow",
  "DndContext", "SortableContext", "SortableSidebarMarker", "Accessibility", "RestoreFocus",
  "DragOverlay", "NullifiedContextProvider", "AnimationManager"];
const FILTERS = ["all", "working", "input", "done", "hide-working"];
const ACCESS = ["granted", "checking", "check_failed", "signed_out", "scope_missing"];
// Flags are sticky; none is converted into a successful negative result.
// 1 prerequisite, 2 overflow, 3 hook/sentinel, 4 descriptor, 5 node hook,
// 6 node validity, 7 config/input/HMR, 8 late trigger, 9 coverage,
// 10 fixture/final identity check, 11 observer unavailable, 12 callback failure,
// 13 external counter control, 14 unknown component naming, 15 cleanup failure.
let installed: Any;

function nameOf(fiber: Fiber): string | null {
  const type = fiber.type;
  if (!type || (typeof type !== "object" && typeof type !== "function")) return null;
  const inner = type.type ?? type.render ?? type;
  return (type.displayName || inner.displayName || inner.name || "")
    .replace(/^(Forget\(|Memo\()+|\)+$/g, "") || "Anonymous";
}
function sameDescriptor(a: PropertyDescriptor | undefined, b: PropertyDescriptor | undefined) {
  return !!a && !!b && a.value === b.value && a.get === b.get && a.set === b.set &&
    a.writable === b.writable && a.enumerable === b.enumerable && a.configurable === b.configurable;
}

export async function install() {
  const g = globalThis as Any;
  if (installed || KEY in g || "__REACT_DEVTOOLS_GLOBAL_HOOK__" in g || SYMBOL in g)
    throw new Error("diagnostic refused existing hook/state/property");
  const counter = await import("../test/renderCounter");
  const hook = g.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  const state = g[SYMBOL];
  if (!hook || !state || state.on || state.everCommitted !== 0)
    throw new Error("diagnostic counter did not precede React");
  const callbackDescriptor = Object.getOwnPropertyDescriptor(hook, "onCommitFiberRoot")!;
  const original = callbackDescriptor.value;
  if (typeof original !== "function" || !callbackDescriptor.writable)
    throw new Error("diagnostic counter callback unavailable");
  let registry: Any, threads: Any, shell: Any, session: Any, scope: Any;
  let modulesDone = 0, warmLast = performance.now(), root: Any;
  const roots = new Set<Any>();
  let phase = 0; // 0 warming, 1 ready, 2 measuring, 3 finished, 4 explicitly disposed
  let attempted = false, triggered = false, terminalQueued = false, terminalComplete = false;
  let started = 0, triggerAt = 0, deadline = 0, ended = 0, stopRequested = 0;
  let lastSession = 0, lastIdentity = 0, lastWork = 0, postSession = 0, finalReport: Any;
  let readyInput: ReadyInput, expectedRows: readonly FixtureRow[] = [], counterMap: Any;
  let baseline: Any, mounted: Any, configPaths: { name: string; path: number[]; marker?: string }[] = [];
  let configBaseline: number[] = [], preparedAt = 0, stoppedCounting = false;
  let readyWarmCommits = 0, initialPatchedAtoms = 0, readyNodeCount = 0;
  let nextToken = 1;
  const tokens = new WeakMap<object, number>();
  const flags: Numbers = {}, overflow: Numbers = {}, totals: Numbers = {};
  const records: Record<string, Numbers[]> = {};
  const saved: { atom: Any; before: PropertyDescriptor; during: PropertyDescriptor }[] = [];
  const patched = new Set<Any>(), unsubscribers: (() => void)[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const observers: { observer: PerformanceObserver; consume: (entries: PerformanceEntry[]) => void }[] = [];
  const eventRemovers: (() => void)[] = [];
  let nodeHookBefore: PropertyDescriptor | undefined, ownsNodeHook = false;
  let listenerCleanup = 0, descriptorCleanup = 0, hookCleanup = 0, nodeHookCleanup = 0;
  let heartbeat = 0, raf = 0, walkTotal = 0, walkMax = 0, observerSupport = 0;
  const origin = performance.timeOrigin;
  const sentinel = Object.freeze({});
  let facade: Any, cleanupReceipt: Any;
  const token = (value: Any) => {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return 0;
    let found = tokens.get(value);
    if (found === undefined) { found = nextToken++; tokens.set(value, found); }
    return found;
  };
  const flag = (code: number) => { flags[code] = 1; };
  const add = (kind: string, row: Numbers) => {
    const list = records[kind] ??= [];
    if (list.length < 128) list.push(row);
    else { overflow[kind] = 1; flag(2); }
  };
  const later = (fn: () => void, delay: number) => {
    const timer = setTimeout(() => { timers.delete(timer); fn(); }, delay);
    timers.add(timer); return timer;
  };
  function requireThat(condition: Any, code = 1): asserts condition {
    if (!condition) { flag(code); throw new Error(`diagnostic prerequisite ${code}`); }
  }
  const nodeFor = (atom: Any, listened = false): Any => {
    const node = registry.getNodes().get(atom);
    requireThat(node && node.atom === atom && node.currentState() === "valid" &&
      (listened ? node.listeners.size > 0 : node.listeners.size + node.children.size > 0), 6);
    return node;
  };
  const value = (atom: Any, listened = false) => nodeFor(atom, listened).value();
  const findLabel = (label: string) => {
    const matches = [...registry.getNodes().values()].filter((n: Any) => n.atom.label?.[0] === label) as Any[];
    requireThat(matches.length === 1, 6); return matches[0].atom;
  };
  let ql: Any, sessionAtom: Any, shellAtom: Any, familyAtom: Any, rawThreadsAtom: Any, mountsAtom: Any;
  const shellValue = (result: Any) => {
    requireThat(result?._tag === "Success" && !result.waiting, 6);
    requireThat(result.value.status === "live" && result.value.snapshot?._tag === "Some", 6);
    return result.value;
  };
  const identities = () => {
    const s = shellValue(value(shellAtom));
    const snap = s.snapshot.value;
    const family = value(familyAtom);
    const raw = value(rawThreadsAtom), quiet = value(ql, true);
    return { shell: token(s), snapshot: token(snap), threads: token(snap.threads),
      family: token(family), familyThreads: token(family?.threads),
      rawThreads: token(raw), ql: token(quiet), snapshotN: snap.threads.length,
      familyN: family?.threads?.length ?? 0, rawN: raw.length, qlN: quiet.length,
      mounts: token(value(mountsAtom)), generation: s.generation };
  };
  const fixture = (rows: Any[]) => {
    requireThat(rows.length === 4001 && expectedRows.length === 4001, 10);
    const actual = new Map<string, Any>();
    for (const row of rows) {
      requireThat(row.environmentId === readyInput.environmentId && !actual.has(row.id), 10);
      actual.set(row.id, row);
    }
    const seen = new Set<string>();
    for (const e of expectedRows) {
      requireThat(!seen.has(e.id), 10); seen.add(e.id);
      const a = actual.get(e.id);
      requireThat(a && a.environmentId === e.environmentId && a.projectId === e.projectId && a.title === e.title, 10);
    }
    return 4001;
  };
  const resolvePath = (path: number[]) => {
    let f: Fiber | null = root.current;
    for (const index of path) {
      f = f?.child ?? null;
      for (let i = 0; i < index && f; i++) f = f.sibling;
    }
    return f;
  };
  // Fixed paths captured by the one readiness walk. No later tree scan or atom build.
  const configuration = () => {
    const out = [-1, -1, -1, -1, -1, -1, -1];
    for (const entry of configPaths) {
      const f = resolvePath(entry.path);
      requireThat(f && nameOf(f) === entry.name, 7);
      const p = f.memoizedProps;
      if (entry.name === "SidebarChromeHeader") out[0] = FILTERS.indexOf(p.statusFilter);
      if (entry.name === "SidebarThreadHeader") {
        requireThat(!p.isSearching && p.searchQuery === "", 7);
        const selected = p.projectScope?.props?.value?.value;
        requireThat(typeof selected === "string", 7);
        out[1] = selected === readyInput.expectedConfiguration.projectScope ? 1 : 0;
        out[2] = Number(p.isSearching);
      }
      if (entry.name === "SidebarSectionHeader") {
        requireThat(p.marker === entry.marker && typeof p.toggle?.expanded === "boolean", 7);
        const index = ["working-header", "snoozed-header", "settled-header"].indexOf(p.marker);
        out[3 + index] = Number(p.toggle.expanded);
      }
    }
    const mounts = value(mountsAtom);
    requireThat(mounts instanceof Map, 6);
    out[6] = mounts.size;
    return out;
  };
  const configEqual = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  const fixedCounts = () => Object.fromEntries(NAMES.map((n) => [n, state.counts.get(n) ?? 0])) as Numbers;
  const intact = () => g[KEY] === facade && facade.sentinel === sentinel &&
    g.__REACT_DEVTOOLS_GLOBAL_HOOK__ === hook && g[SYMBOL] === state &&
    sameDescriptor(Object.getOwnPropertyDescriptor(hook, "onCommitFiberRoot"), wrappedCallbackDescriptor) &&
    roots.size === 1 && root === [...roots][0] && registry.onNodeAdded === added;
  const changed = (a: Any, b: Any) => ["snapshot", "threads", "family", "familyThreads", "rawThreads", "ql"]
    .some((key) => a[key] !== b[key]);
  let previousIdentity: Any;
  const captureIdentity = (kind: string) => {
    const next = identities();
    if (changed(previousIdentity, next)) lastIdentity = performance.now();
    previousIdentity = next;
    add(kind, { t: performance.now(), ...next });
  };
  const sessionRecord = (result: Any, initial = false) => {
    // Node subscriptions deliver the same current result the production helper reads.
    requireThat(value(sessionAtom, true) === result, 6);
    const access = session.readEnvironmentScopeAccess(readyInput.environmentId, scope);
    const accessCode = ACCESS.indexOf(access.status);
    requireThat(accessCode >= 0, 6);
    const t = performance.now();
    add("session", { t, identity: token(result), tag: ["Initial", "Success", "Failure"].indexOf(result._tag),
      waiting: Number(!!result.waiting), access: accessCode, granted: Number(access.status === "granted"),
      initial: Number(initial), ...identities() });
    if (!initial) {
      lastSession = t;
      if (triggered && t >= triggerAt) postSession++;
    }
  };
  const guarded = (fn: () => void) => {
    if (phase !== 2) return;
    try { fn(); } catch { flag(12); requestFinish(false); }
  };
  const classify = (atom: Any): string | null => {
    if (atom === ql) return "ql";
    if (atom === sessionAtom) return "sessionBuilds";
    const label = atom.label?.[0] ?? "";
    if (label.startsWith("environment-thread-shell:")) return "rawMember";
    if (label.startsWith("environment-quiet-thread-shell:")) return "quietMember";
    if (label.startsWith("environment-snapshot-with-families:")) return "family";
    if (label.startsWith("environment-threads:")) return "rawThreads";
    if (label.startsWith("environment-thread-index:")) return "index";
    if (label.startsWith("environment-child-thread-inputs:")) return "childInputs";
    if (label.startsWith("environment-thread-family-mounts:")) return "familyMounts";
    if (["environment-thread-shell-list", "environment-navigation-thread-shells", "environment-thread-refs",
      "environment-delegated-under-parent"].includes(label)) return label;
    return null;
  };
  const patch = (atom: Any) => {
    const kind = classify(atom);
    if (!kind || patched.has(atom)) return;
    requireThat(saved.length < 20000, 2);
    const before = Object.getOwnPropertyDescriptor(atom, "read");
    requireThat(before && "value" in before && typeof before.value === "function" &&
      (before.writable || before.configurable), 4);
    const originalRead = before.value;
    const wrapped = function(this: Any, ...args: Any[]) {
      if (phase === 2) totals[kind] = (totals[kind] ?? 0) + 1;
      return Reflect.apply(originalRead, this, args);
    };
    const during = { ...before, value: wrapped };
    Object.defineProperty(atom, "read", during);
    saved.push({ atom, before, during }); patched.add(atom);
  };
  const added = (node: Any) => {
    if (phase !== 1 && phase !== 2) return;
    try { patch(node.atom); } catch { flag(4); if (phase === 2) requestFinish(false); }
  };
  const wrapped = function(this: Any, ...args: Any[]) {
    const start = performance.now(), measuring = phase === 2;
    if (roots.size < 2) roots.add(args[1]);
    root = args[1];
    const before = measuring ? fixedCounts() : undefined;
    const priorCommits = state.commits;
    const walkStart = performance.now();
    let result: Any;
    try { result = Reflect.apply(original, this, args); }
    catch (error) { if (measuring) { flag(12); requestFinish(false); } throw error; }
    finally {
      const end = performance.now(); warmLast = end;
      if (measuring) {
        try {
          requireThat(state.on && !stoppedCounting && state.counts === counterMap && state.commits >= priorCommits, 13);
          const elapsed = end - walkStart;
          walkTotal += elapsed; walkMax = Math.max(walkMax, elapsed);
          const after = fixedCounts();
          const row: Numbers = { start, walkStart, end, walkMs: elapsed, committed: state.commits - priorCommits,
            commits: state.commits, callbacks: state.everCommitted };
          NAMES.forEach((name, i) => { row[`c${i}`] = after[name]; row[`d${i}`] = after[name] - before![name]; });
          if (row.committed > 0) lastWork = end;
          requireThat(intact(), 3);
          requireThat(configEqual(configuration(), configBaseline), 7);
          row.wrapperEnd = performance.now();
          add("commits", row);
        } catch { flag(12); requestFinish(false); }
      }
    }
    return result;
  };
  const wrappedCallbackDescriptor = { ...callbackDescriptor, value: wrapped };
  Object.defineProperty(hook, "onCommitFiberRoot", wrappedCallbackDescriptor);

  function restore() {
    for (const timer of timers) clearTimeout(timer); timers.clear();
    cancelAnimationFrame(raf);
    for (const remove of eventRemovers.splice(0)) { try { remove(); } catch { flag(15); } }
    for (const unsubscribe of unsubscribers.splice(0)) {
      try { unsubscribe(); listenerCleanup++; } catch { flag(15); }
    }
    if (ownsNodeHook) {
      const during = { ...(nodeHookBefore ?? { configurable: true, enumerable: true, writable: true }), value: added };
      if (sameDescriptor(Object.getOwnPropertyDescriptor(registry, "onNodeAdded"), during)) {
        if (nodeHookBefore) Object.defineProperty(registry, "onNodeAdded", nodeHookBefore);
        else delete registry.onNodeAdded;
        nodeHookCleanup = 1;
      } else flag(5);
      ownsNodeHook = false;
    }
    for (const item of saved) {
      if (sameDescriptor(Object.getOwnPropertyDescriptor(item.atom, "read"), item.during)) {
        try { Object.defineProperty(item.atom, "read", item.before); descriptorCleanup++; }
        catch { flag(15); }
      } else flag(4);
    }
    saved.length = 0;
    patched.clear();
    if (sameDescriptor(Object.getOwnPropertyDescriptor(hook, "onCommitFiberRoot"), wrappedCallbackDescriptor)) {
      Object.defineProperty(hook, "onCommitFiberRoot", callbackDescriptor); hookCleanup = 1;
    } else flag(3);
  }
  function finish(complete: boolean) {
    if (phase !== 2) return;
    ended = performance.now();
    if (ended > deadline) complete = false;
    try {
      requireThat(intact(), 3);
      requireThat(state.on && state.counts === counterMap, 13);
      captureIdentity("finalIdentity");
      requireThat(configEqual(configuration(), configBaseline), 7);
      const result = value(sessionAtom, true);
      requireThat(result._tag !== "Initial" && !result.waiting &&
        ended - Math.max(triggerAt, lastSession, lastIdentity, lastWork) >= 2000, 9);
    } catch { complete = false; }
    if (!postSession || !triggered) complete = false;
    terminalComplete = complete;
    if (!complete) flag(9);
    requireCounterStop();
    phase = 3;
    for (const { observer, consume } of observers.splice(0)) {
      try { consume(observer.takeRecords()); observer.disconnect(); } catch { flag(15); }
    }
    // Final O(N) comparisons happen after the measured stop clock and counting stop.
    try {
      const rows = value(ql, true);
      const fixtureN = fixture(rows);
      const membersSame = rows.length === baseline.rows.length && rows.every((r: Any, i: number) => r === baseline.rows[i]);
      add("finalFixture", { t: performance.now(), fixtureN, rowMembersSame: Number(membersSame),
        qlSame: Number(rows === baseline.ql), configurationSame: Number(configEqual(configuration(), configBaseline)) });
    } catch { flag(10); }
    restore();
    expectedRows = []; baseline = undefined;
  }
  function requireCounterStop() {
    if (!stoppedCounting) {
      if (!state.on) flag(13);
      finalReport = counter.stopCounting(); stoppedCounting = true;
    }
  }
  function requestFinish(complete: boolean) {
    if (phase !== 2 || terminalQueued) return;
    terminalQueued = true; stopRequested = performance.now();
    // A separate timer task lets already-enqueued observer delivery run first.
    later(() => finish(complete), 0);
  }
  const onEvent = (type: string, listener: EventListener) => {
    window.addEventListener(type, listener, true);
    eventRemovers.push(() => window.removeEventListener(type, listener, true));
  };
  const invalidate = () => { flag(7); if (phase === 2) requestFinish(false); };
  const prepareObservers = () => {
    const types = ["longtask", "long-animation-frame", "resource"];
    for (let i = 0; i < types.length; i++) {
      const type = types[i]!;
      if (!PerformanceObserver.supportedEntryTypes.includes(type)) { flag(11); continue; }
      observerSupport |= 1 << i;
      const consume = (entries: PerformanceEntry[]) => {
        for (const entry of entries as Any[]) {
          if (entry.startTime < started || (ended && entry.startTime >= ended)) continue;
          if (type === "resource") {
            // Inspect only URL identity locally. No URL/header/body is retained or emitted.
            let url: URL;
            try { url = new URL(entry.name); } catch { continue; }
            if (url.href !== readyInput.sessionResourceUrl) continue;
            add("sessionRequests", { start: entry.startTime, duration: entry.duration,
              responseStart: entry.responseStart, responseEnd: entry.responseEnd,
              status: Number(entry.responseStatus ?? 0), transferSize: Number(entry.transferSize ?? 0) });
          } else {
            add(type, { start: entry.startTime, duration: entry.duration,
              renderStart: Number(entry.renderStart ?? 0), styleStart: Number(entry.styleAndLayoutStart ?? 0) });
            if (type === "long-animation-frame") {
              for (const script of entry.scripts ?? []) add("loafScripts", {
                frameStart: entry.startTime, start: script.startTime, duration: script.duration,
                forcedLayout: Number(script.forcedStyleAndLayoutDuration ?? 0),
                scheduler: Number(script.sourceFunctionName === "performWorkUntilDeadline") });
            }
          }
        }
      };
      const observer = new PerformanceObserver((list) => consume(list.getEntries()));
      observer.observe({ type }); observers.push({ observer, consume });
    }
  };
  const beat = (now: number) => {
    if (phase !== 2) return;
    if (now - heartbeat > 50) add("heartbeat", { start: heartbeat, duration: now - heartbeat });
    heartbeat = now; raf = requestAnimationFrame(beat);
  };
  const checkEnd = () => {
    if (phase !== 2 || terminalQueued) return;
    const now = performance.now();
    if (now >= deadline) { requestFinish(false); return; }
    try {
      requireThat(intact(), 3);
      const s = value(sessionAtom, true);
      const settled = s._tag !== "Initial" && !s.waiting;
      if (triggered && postSession > 0 && settled &&
        now - Math.max(triggerAt, lastSession, lastIdentity, lastWork) >= 2000) {
        requestFinish(true); return;
      }
    } catch { requestFinish(false); return; }
    later(checkEnd, 100);
  };

  async function ready(input: ReadyInput) {
    requireThat(phase === 0 && modulesDone > 0 && !attempted);
    try {
      requireThat(input.sourceHead === HEAD && input.expectedRows.length === 4001);
      requireThat(roots.size === 1 && root?.current && state.everCommitted >= 2 && !state.on);
      requireThat(performance.now() - Math.max(modulesDone, warmLast) >= 2000);
      readyInput = input;
      // Retain only the four synthetic comparison fields, outside the receipt.
      expectedRows = input.expectedRows.map(({ environmentId, id, projectId, title }) => ({ environmentId, id, projectId, title }));
      readyInput = { ...input, expectedRows: [] };
      const endpoint = new URL(input.sessionResourceUrl);
      requireThat(endpoint.pathname.endsWith("/api/auth/session") && !endpoint.username &&
        !endpoint.password && !endpoint.search && !endpoint.hash && endpoint.href === input.sessionResourceUrl);
      requireThat(registry.getNodes().size <= 20000 && registry.onNodeAdded === undefined, 5);
      ql = threads.environmentThreadShells.quietThreadShellsAtom;
      sessionAtom = session.environmentSession.sessionStateAtom(input.environmentId);
      shellAtom = shell.environmentShell.stateAtom(input.environmentId);
      familyAtom = threads.threadFamilies.snapshotAtom(input.environmentId);
      rawThreadsAtom = threads.environmentThreadShells.environmentThreadsAtom(input.environmentId);
      mountsAtom = findLabel(`environment-thread-family-mounts:${input.environmentId}`);
      const s = value(sessionAtom, true);
      requireThat(s._tag === "Success" && !s.waiting, 6);
      const rows = value(ql, true); fixture(rows);
      baseline = { rows: rows.slice(), ql: rows };
      // Keep the original array reference for identity; the copied vector is for member comparison.
      previousIdentity = identities();
      mounted = { Sidebar: 0, SortableThreadRow: 0, NonSortableThreadRow: 0, SidebarThreadRow: 0,
        visited: 0, duplicateRows: 0, slim: 0, card: 0, otherVariant: 0 };
      const seenRows = new Map<string, Set<string>>();
      const configNames = new Set(["SidebarChromeHeader", "SidebarThreadHeader", "SidebarSectionHeader"]);
      const stack: { fiber: Fiber; path: number[] }[] = [{ fiber: root.current, path: [] }];
      while (stack.length) {
        const { fiber: f, path } = stack.pop()!;
        requireThat(++mounted.visited <= 2_000_000 && path.length <= 128);
        const name = TAGS.has(f.tag) ? nameOf(f) : null;
        if (name && Object.prototype.hasOwnProperty.call(mounted, name)) {
          mounted[name]++;
          if (name !== "Sidebar") {
            const row = f.memoizedProps?.thread;
            requireThat(row?.environmentId === input.environmentId && typeof row.id === "string", 14);
            const seen = seenRows.get(name) ?? new Set<string>(); seenRows.set(name, seen);
            if (seen.has(row.id)) mounted.duplicateRows++;
            seen.add(row.id);
            if (name === "SidebarThreadRow") {
              const v = f.memoizedProps.variant;
              mounted[v === "slim" ? "slim" : v === "card" ? "card" : "otherVariant"]++;
            }
          }
        }
        if (name && configNames.has(name)) {
          const marker = f.memoizedProps?.marker;
          if (name !== "SidebarSectionHeader" || ["working-header", "snoozed-header", "settled-header"].includes(marker))
            configPaths.push({ name, path, marker });
        }
        const children: Fiber[] = [];
        for (let child = f.child; child; child = child.sibling) {
          requireThat(children.length < 20000); children.push(child);
        }
        for (let i = children.length - 1; i >= 0; i--) stack.push({ fiber: children[i]!, path: [...path, i] });
      }
      requireThat(mounted.Sidebar === 1 && mounted.SidebarThreadRow > 0 &&
        mounted.SortableThreadRow + mounted.NonSortableThreadRow > 0 && !mounted.duplicateRows, 14);
      requireThat(configPaths.filter((p) => p.name === "SidebarChromeHeader").length === 1 &&
        configPaths.filter((p) => p.name === "SidebarThreadHeader").length === 1 && configPaths.length <= 5, 14);
      configBaseline = configuration();
      const e = input.expectedConfiguration;
      requireThat(FILTERS.includes(e.filter) && configEqual(configBaseline,
        [FILTERS.indexOf(e.filter), 1, 0, e.working, e.snoozed, e.settled, e.familyMounts]), 7);
      nodeHookBefore = Object.getOwnPropertyDescriptor(registry, "onNodeAdded");
      requireThat(!nodeHookBefore || ("value" in nodeHookBefore && nodeHookBefore.value === undefined &&
        (nodeHookBefore.writable || nodeHookBefore.configurable)), 5);
      for (const node of registry.getNodes().values()) patch(node.atom);
      Object.defineProperty(registry, "onNodeAdded", {
        ...(nodeHookBefore ?? { writable: true, enumerable: true, configurable: true }), value: added,
      }); ownsNodeHook = true;
      phase = 1;
      const subscribeExisting = (atom: Any, fn: (result: Any) => void, listened = false) => {
        const node = nodeFor(atom, listened);
        // Node.subscribe adds a listener only; unlike registry.subscribe it cannot ensure/build a node.
        unsubscribers.push(node.subscribe(() => guarded(() => {
          requireThat(node.currentState() === "valid" && registry.getNodes().get(atom) === node, 6);
          fn(node.value());
        })));
      };
      subscribeExisting(sessionAtom, (result) => sessionRecord(result), true);
      subscribeExisting(shellAtom, () => { totals.shellPublications = (totals.shellPublications ?? 0) + 1; captureIdentity("shell"); });
      subscribeExisting(ql, () => { totals.qlEmissions = (totals.qlEmissions ?? 0) + 1; captureIdentity("ql"); }, true);
      subscribeExisting(familyAtom, () => captureIdentity("family"));
      subscribeExisting(rawThreadsAtom, () => captureIdentity("rawThreads"));
      subscribeExisting(mountsAtom, () => { flag(7); requestFinish(false); });
      for (const type of ["pointerdown", "keydown", "popstate", "hashchange", "resize", "pagehide", "beforeunload"])
        onEvent(type, invalidate);
      if (import.meta.hot) {
        import.meta.hot.on("vite:beforeUpdate", invalidate);
        import.meta.hot.on("vite:beforeFullReload", invalidate);
        eventRemovers.push(() => {
          import.meta.hot?.off("vite:beforeUpdate", invalidate);
          import.meta.hot?.off("vite:beforeFullReload", invalidate);
        });
      }
      preparedAt = performance.now();
      readyWarmCommits = state.everCommitted; initialPatchedAtoms = saved.length;
      readyNodeCount = registry.getNodes().size;
      return { ready: 1, N: 4001, warmCommits: state.everCommitted, mounted: { ...mounted },
        configuration: [...configBaseline], identity: { ...previousIdentity }, patchedAtoms: saved.length,
        importsDone: modulesDone, preparedAt, origin };
    } catch (error) {
      phase = 3; restore(); expectedRows = []; baseline = undefined; throw error;
    }
  }
  function arm() {
    requireThat(phase === 1 && !attempted && Object.keys(flags).length === 0);
    attempted = true;
    requireThat(intact(), 3);
    requireThat(configEqual(configuration(), configBaseline), 7);
    const current = identities();
    requireThat(!changed(previousIdentity, current) && current.mounts === previousIdentity.mounts &&
      current.generation === previousIdentity.generation, 7);
    const s = value(sessionAtom, true);
    requireThat(s._tag === "Success" && !s.waiting, 6);
    started = performance.now(); deadline = started + 25000;
    lastSession = lastIdentity = lastWork = heartbeat = started;
    counter.startCounting(); counterMap = state.counts; phase = 2;
    try {
      sessionRecord(s, true); add("initialIdentity", { t: started, ...current });
      prepareObservers();
      // Unsupported observation invalidates attribution rather than introducing another seam.
      if (flags[11]) { requestFinish(false); return { armed: 1, origin, start: started, deadline }; }
      raf = requestAnimationFrame(beat);
      later(() => {
        if (phase !== 2 || terminalQueued) return;
        try {
          const now = performance.now();
          requireThat(now - (started + 2000) <= 1000 && deadline - now >= 20000, 8);
          requireThat(Object.keys(flags).length === 0 && intact(), 3);
          requireThat(configEqual(configuration(), configBaseline), 7);
          const ids = identities();
          requireThat(!changed(current, ids) && ids.mounts === current.mounts && ids.generation === current.generation, 7);
          const result = value(sessionAtom, true);
          requireThat(result === s && result._tag === "Success" && !result.waiting, 6);
          for (const item of saved) requireThat(sameDescriptor(Object.getOwnPropertyDescriptor(item.atom, "read"), item.during), 4);
          // Timestamp immediately before the sole production refresh, after readiness work.
          triggerAt = performance.now();
          requireThat(triggerAt - (started + 2000) <= 1000 && deadline - triggerAt >= 20000, 8);
          triggered = true; add("controlCounts", { t: triggerAt, ...totals }); add("trigger", { t: triggerAt });
          registry.refresh(sessionAtom);
        } catch { requestFinish(false); }
      }, 2000);
      later(() => requestFinish(false), 25000);
      later(checkEnd, 100);
    } catch { flag(12); requestFinish(false); }
    // Deliberately not async: native evaluate returns before the control/refresh tasks.
    return { armed: 1, origin, start: started, deadline };
  }
  function read() {
    const components = finalReport?.components ?? {};
    // The existing counter's full final name report is returned, without re-sorting per commit.
    // This is one aggregate map, not an unbounded event stream.
    return { revision: 2, phase, origin, start: started, trigger: triggerAt, deadline,
      stopRequested, end: ended, overrun: ended ? Math.max(0, ended - deadline) : 0,
      triggerCount: Number(triggered), postSessionPublications: postSession,
      terminalComplete: Number(terminalComplete), valid: Number(phase === 3 && terminalComplete && !Object.keys(flags).length),
      flags: { ...flags }, overflow: { ...overflow }, totals: { ...totals },
      walkTotal, walkMax, observerSupport, mounted: mounted ? { ...mounted } : {},
      readiness: { warmCommits: readyWarmCommits, importsDone: modulesDone, preparedAt,
        nodes: readyNodeCount, patchedAtoms: initialPatchedAtoms, N: readyWarmCommits ? 4001 : 0 },
      configuration: [...configBaseline],
      hookPresent: Number(g.__REACT_DEVTOOLS_GLOBAL_HOOK__ === hook), sentinelPresent: Number(g[KEY]?.sentinel === sentinel),
      cleanup: { listeners: listenerCleanup, descriptors: descriptorCleanup, callback: hookCleanup,
        nodeHook: nodeHookCleanup, timersRemaining: timers.size, observersRemaining: observers.length },
      renderReport: { commits: finalReport?.commits ?? 0, renders: finalReport?.renders ?? 0, components: { ...components } },
      records: Object.fromEntries(Object.entries(records).map(([key, list]) => [key, list.map((item) => ({ ...item }))])) };
  }
  function cleanup() {
    if (cleanupReceipt) return cleanupReceipt;
    if (phase === 2) finish(false);
    else if (phase < 3) { phase = 3; restore(); }
    const receipt = read();
    if (g[KEY] === facade) { delete g[KEY]; phase = 4; }
    else flag(3);
    expectedRows = []; baseline = undefined; configPaths = [];
    root = undefined; roots.clear(); counterMap = undefined;
    cleanupReceipt = { ...receipt, flags: { ...flags },
      valid: Number(receipt.valid && !Object.keys(flags).length), propertyRemoved: Number(!(KEY in g)) };
    return cleanupReceipt;
  }
  facade = Object.freeze({ sentinel, ready, arm, read, cleanup });
  Object.defineProperty(g, KEY, { value: facade, writable: false, enumerable: false, configurable: true });
  installed = facade;
  try {
    // Literal imports resolve to the same source URLs as the application's own imports.
    const [r, t, s, a, c] = await Promise.all([
      import("./rpc/atomRegistry"), import("./state/threads"), import("./state/shell"),
      import("./state/session"), import("@t3tools/contracts"),
    ]);
    registry = r.appAtomRegistry; threads = t; shell = s; session = a;
    scope = c.AuthOrchestrationOperateScope;
    modulesDone = performance.now();
    return facade;
  } catch (error) { cleanup(); throw error; }
}

export const ready = (input: ReadyInput) => installed.ready(input);
export const arm = () => installed.arm();
export const read = () => installed.read();
export const cleanup = () => installed.cleanup();
