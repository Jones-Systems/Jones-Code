// TEMPORARY, UNRUN. Root 5af0f65c alone owns source application and runtime effects.
// Destination: apps/web/src/renderer-session-diagnostic-r3.tsx at aad1b44e292f97b01907d43b4fc90cd3928e8e6a.
// No DevTools/fiber/counter integration. Remove imports by exact reverse patch; retain files.
import { useLayoutEffect, useRef, type ProfilerOnRenderCallback } from "react";

type Any = any;
type Numbers = Record<string, number>;
export type RowClass = "Sortable" | "NonSortable" | "Leaf";
type Class = RowClass | "Sidebar";
type Instance = object;
type FixtureRow = { environmentId: string; id: string; projectId: string; title: string };
export type SidebarClock = { nowMinute: string; snoozeWakeAt: string; inboxReturnsVersion: number };
export type SidebarConfiguration = {
  filter: string; projectScope: string; searching: boolean;
  working: -1 | 0 | 1; snoozed: -1 | 0 | 1; settled: -1 | 0 | 1;
  workingShelfEnabled: boolean; excludedEnvironmentKey: string;
  dragActive: boolean; sweepActive: boolean; renaming: boolean; optimisticDrop: boolean;
};
export type ReadyInput = {
  sourceHead: "aad1b44e292f97b01907d43b4fc90cd3928e8e6a";
  environmentId: string;
  // Root verifies the ORIGINAL independently retained expectation file before injection.
  fixtureSha256: "dee3f583300cfcc91abeb8970522bd3f64837eb7e7fa2728f175b3b622e67a71";
  expectedRows: readonly FixtureRow[];
  expectedConfiguration: SidebarConfiguration & { familyMounts: number };
  // Upper admission bounds, never an assumed V. Actual V comes ONLY from registrations.
  censusBounds: Record<Class, number>;
  sessionResourceUrl: string;
};
type Registration = { environmentId: string; id: string; variant: string; number: number };
type Recorder = {
  register: (kind: Class, instance: Instance, environmentId: string, id: string, variant: string) => () => void;
  mark: (kind: Class, instance: Instance) => void;
  configuration: (config: SidebarConfiguration) => void;
  clock: (clock: SidebarClock) => void;
  commit: ProfilerOnRenderCallback;
};
const HEAD = "aad1b44e292f97b01907d43b4fc90cd3928e8e6a";
const FIXTURE = "dee3f583300cfcc91abeb8970522bd3f64837eb7e7fa2728f175b3b622e67a71";
const KEY = "__jonesRendererSessionDiagnosticR3";
const CLASSES: readonly Class[] = ["Sortable", "NonSortable", "Leaf", "Sidebar"];
const FILTERS = ["all", "working", "input", "done", "hide-working"];
const ACCESS = ["granted", "checking", "check_failed", "signed_out", "scope_missing"];
let recorder: Recorder | undefined;
let installed: Any;

// All hooks are unconditional. Re-registration on identity/variant change is invalid after ready.
// No-dependency marks execute only after THIS component commits, including Sidebar itself.
// Effects do not read atoms, touch DOM, log, serialize row props, or set React state.
function useInstance(kind: Class, environmentId: string, id: string, variant: string) {
  const ref = useRef<Instance | null>(null);
  if (ref.current === null) ref.current = {};
  const instance = ref.current;
  useLayoutEffect(() => recorder?.register(kind, instance, environmentId, id, variant),
    [kind, instance, environmentId, id, variant]);
  return instance;
}
export function useDiagnosticRow(kind: RowClass, environmentId: string, id: string, variant: string) {
  const instance = useInstance(kind, environmentId, id, variant);
  useLayoutEffect(() => { recorder?.mark(kind, instance); });
}
export function useDiagnosticSidebar(config: SidebarConfiguration) {
  const instance = useInstance("Sidebar", "", "", "");
  useLayoutEffect(() => {
    recorder?.configuration(config);
    recorder?.mark("Sidebar", instance);
  });
}
// Separate publication only: this hook contributes no component marks or state updates.
export function useDiagnosticSidebarClock(nowMinute: string, snoozeWakeAt: string, inboxReturnsVersion: number) {
  useLayoutEffect(() => { recorder?.clock({ nowMinute, snoozeWakeAt, inboxReturnsVersion }); });
}
// Stable public React callback; no chained/replaced global hook or component-name inference.
export const stableRecorder: ProfilerOnRenderCallback = (...args) => recorder?.commit(...args);

function sameDescriptor(a: PropertyDescriptor | undefined, b: PropertyDescriptor | undefined) {
  if (!a || !b) return a === b;
  return a.value === b.value && a.get === b.get && a.set === b.set &&
    a.writable === b.writable && a.enumerable === b.enumerable && a.configurable === b.configurable;
}
function descriptorSnapshot(object: object) {
  return Reflect.ownKeys(object).map((key) => ({ key, descriptor: Object.getOwnPropertyDescriptor(object, key) }));
}
function descriptorsMatch(object: object, snapshot: ReturnType<typeof descriptorSnapshot>) {
  return Reflect.ownKeys(object).length === snapshot.length &&
    snapshot.every(({ key, descriptor }) => sameDescriptor(Object.getOwnPropertyDescriptor(object, key), descriptor));
}

export async function install() {
  const g = globalThis as Any;
  if (installed || recorder || KEY in g) throw new Error("R3 already installed/property occupied");
  let phase = 0; // warming=0, ready=1, measuring=2, finished=3, disposed=4
  let modulesDone = 0, warmCallbacks = 0, warmLast = performance.now(), membershipEpoch = 0;
  let preparedAt = 0, readyEpoch = 0, readyWarmCallbacks = 0;
  let attempted = false, triggered = false, terminalQueued = false, terminalComplete = false;
  let started = 0, deadline = 0, triggerAt = 0, stopRequested = 0, ended = 0, cleanupEnded = 0;
  let lastSession = 0, lastIdentity = 0, lastWork = 0, postSession = 0, postSettled = 0;
  let nextInstance = 1, nextIdentity = 1, batch = 0, unpairedQueued = false;
  let postIdentityChanges = 0;
  let callbackCost = 0, callbackMax = 0, inventoryCost = 0, inventoryMax = 0;
  let registry: Any, threads: Any, shell: Any, session: Any, scope: Any;
  let sessionAtom: Any, shellAtom: Any, familyAtom: Any, rawThreadsAtom: Any, mountsAtom: Any, ql: Any;
  let input: ReadyInput, expectedRows: readonly FixtureRow[] = [];
  let config: SidebarConfiguration | undefined, frozenConfig: SidebarConfiguration | undefined;
  let clock: SidebarClock | undefined, frozenClock: SidebarClock | undefined;
  let clockPublications = 0, nowMinuteToken = 0, snoozeWakeAtToken = 0;
  let readyClock: Numbers | undefined;
  let baseline: Any, previousIdentity: Any, readyIdentity: Any, originalSession: Any;
  let hook: Any, hookProperty: PropertyDescriptor | undefined;
  let hookDescriptors: ReturnType<typeof descriptorSnapshot> = [];
  let registryAddDescriptor: PropertyDescriptor | undefined, registryRemoveDescriptor: PropertyDescriptor | undefined;
  let inventory: Map<Any, Any> | undefined, nodesMap: Any;
  let facade: Any, cleanupReceipt: Any;
  let heartbeat = 0, raf = 0, observerSupport = 0, listenerCleanup = 0, descriptorCleanup = 0;
  const sentinel = Object.freeze({});
  const origin = performance.timeOrigin;
  const flags: Record<string, number> = {}, overflow: Numbers = {}, totals: Numbers = {};
  const records: Record<string, Numbers[]> = {};
  const identityTokens = new WeakMap<object, number>();
  const mounted = Object.fromEntries(CLASSES.map((kind) => [kind, new Map<Instance, Registration>()])) as Record<Class, Map<Instance, Registration>>;
  const pending = Object.fromEntries(CLASSES.map((kind) => [kind, new Set<Instance>()])) as Record<Class, Set<Instance>>;
  const uniqueControl = Object.fromEntries(CLASSES.map((kind) => [kind, new Set<Instance>()])) as Record<Class, Set<Instance>>;
  const uniquePost = Object.fromEntries(CLASSES.map((kind) => [kind, new Set<Instance>()])) as Record<Class, Set<Instance>>;
  const V = Object.fromEntries(CLASSES.map((kind) => [kind, 0])) as Record<Class, number>;
  const saved: { atom: Any; before: PropertyDescriptor; during: PropertyDescriptor }[] = [];
  const memberBaselines: { atom: Any; node: Any; value: Any; kind: string }[] = [];
  const unsubscribers: (() => void)[] = [], eventRemovers: (() => void)[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const observers: { observer: PerformanceObserver; consume: (entries: PerformanceEntry[]) => void }[] = [];
  const token = (value: Any) => {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return 0;
    let found = identityTokens.get(value);
    if (found === undefined) { found = nextIdentity++; identityTokens.set(value, found); }
    return found;
  };
  const flag = (reason: string) => { flags[reason] = 1; };
  function requireThat(condition: Any, reason = "prerequisite"): asserts condition {
    if (!condition) { flag(reason); throw new Error("R3 refused: " + reason); }
  }
  const add = (kind: string, row: Numbers) => {
    const list = records[kind] ??= [];
    if (list.length < 128) list.push(row);
    else { overflow[kind] = 1; flag("overflow"); }
  };
  const later = (fn: () => void, delay: number) => {
    const timer = setTimeout(() => { timers.delete(timer); fn(); }, delay);
    timers.add(timer);
    return timer;
  };
  const emptyPending = () => CLASSES.every((kind) => pending[kind].size === 0);
  const invalidate = (reason: string) => {
    flag(reason);
    if (phase === 2) requestFinish(false);
  };
  const register: Recorder["register"] = (kind, instance, environmentId, id, variant) => {
    if (phase >= 3) return () => {};
    if (phase >= 1) {
      membershipEpoch++;
      invalidate("mount_after_ready");
      return () => { if (phase < 3) invalidate("reconnection_after_ready"); };
    }
    membershipEpoch++; warmLast = performance.now();
    const table = mounted[kind];
    if (table.has(instance)) invalidate("duplicate_registration");
    else if (table.size >= (kind === "Sidebar" ? 1 : 4001)) invalidate("instance_overflow");
    else table.set(instance, { environmentId, id, variant, number: nextInstance++ });
    return () => {
      if (phase >= 3) return;
      if (phase >= 1) invalidate("unmount_or_reconnection_after_ready");
      membershipEpoch++; warmLast = performance.now();
      if (!table.delete(instance)) invalidate("missing_registration");
    };
  };
  const mark: Recorder["mark"] = (kind, instance) => {
    if (phase >= 3) return;
    if (phase < 2) {
      warmLast = performance.now();
      if (phase === 1) invalidate("component_commit_after_ready_before_arm");
      return;
    }
    // Numeric counts + bounded opaque-instance sets only; no node/atom/props reads.
    if (!mounted[kind].has(instance)) { invalidate("unregistered_mark"); return; }
    if (pending[kind].has(instance)) { invalidate("duplicate_mark"); return; }
    if (pending[kind].size >= V[kind]) { invalidate("mark_overflow"); return; }
    pending[kind].add(instance);
    (triggered ? uniquePost : uniqueControl)[kind].add(instance);
    totals[kind + "Marks"] = (totals[kind + "Marks"] ?? 0) + 1;
    if (!unpairedQueued) {
      unpairedQueued = true;
      queueMicrotask(() => {
        unpairedQueued = false;
        if (phase === 2 && !emptyPending()) invalidate("unpaired_mark");
      });
    }
  };
  const configuration: Recorder["configuration"] = (next) => {
    if (phase >= 3) return;
    // Only existing Sidebar scalar locals; no payload serialization or additional reads.
    config = next;
    if (phase >= 1 && !sameConfig(next, frozenConfig!)) invalidate("configuration_drift");
  };
  function sameClock(a: SidebarClock, b: SidebarClock) {
    return a.nowMinute === b.nowMinute && a.snoozeWakeAt === b.snoozeWakeAt &&
      a.inboxReturnsVersion === b.inboxReturnsVersion;
  }
  const clockStable = () => clock !== undefined && frozenClock !== undefined && sameClock(clock, frozenClock);
  const clockNumbers = () => ({ nowMinute: nowMinuteToken, snoozeWakeAt: snoozeWakeAtToken,
    inboxReturnsVersion: clock?.inboxReturnsVersion ?? -1 });
  const publishClock: Recorder["clock"] = (next) => {
    if (phase >= 3) return;
    if (clock?.nowMinute !== next.nowMinute) nowMinuteToken++;
    if (clock?.snoozeWakeAt !== next.snoozeWakeAt) snoozeWakeAtToken++;
    clock = { ...next }; clockPublications++;
    if (phase >= 1 && !clockStable()) {
      add("sidebarClock", { t: performance.now(), ...clockNumbers(), afterTrigger: Number(triggered) });
      invalidate("sidebar_clock_expiry_or_return_transition");
    }
  };
  function sameConfig(a: SidebarConfiguration, b: SidebarConfiguration) {
    return a.filter === b.filter && a.projectScope === b.projectScope && a.searching === b.searching &&
      a.working === b.working && a.snoozed === b.snoozed && a.settled === b.settled &&
      a.workingShelfEnabled === b.workingShelfEnabled && a.excludedEnvironmentKey === b.excludedEnvironmentKey &&
      a.dragActive === b.dragActive && a.sweepActive === b.sweepActive &&
      a.renaming === b.renaming && a.optimisticDrop === b.optimisticDrop;
  }
  const nodeFor = (atom: Any, listened = false): Any => {
    const node = registry.getNodes().get(atom);
    requireThat(node && node.atom === atom && node.currentState() === "valid" &&
      (listened ? node.listeners.size > 0 : node.listeners.size + node.children.size > 0), "node_invalid");
    return node;
  };
  const value = (atom: Any, listened = false) => nodeFor(atom, listened).value();
  const findLabel = (label: string) => {
    const matches = [...registry.getNodes().values()].filter((n: Any) => n.atom.label?.[0] === label) as Any[];
    requireThat(matches.length === 1, "node_label_ambiguous");
    return matches[0].atom;
  };
  // Registry inventory checks read identities only; no node creation, build or value() call.
  // No registry hook/callback descriptor is changed. Transient changes BETWEEN samples remain unknown.
  const checkInventory = () => {
    const begin = performance.now();
    const current = registry.getNodes();
    requireThat(current === nodesMap && current.size === inventory!.size, "registry_inventory_changed");
    for (const [key, node] of inventory!) requireThat(current.get(key) === node, "registry_inventory_changed");
    const cost = performance.now() - begin;
    inventoryCost += cost; inventoryMax = Math.max(inventoryMax, cost);
    return cost;
  };
  const descriptorsIntact = () => {
    requireThat(sameDescriptor(Object.getOwnPropertyDescriptor(g, "__REACT_DEVTOOLS_GLOBAL_HOOK__"), hookProperty) &&
      g.__REACT_DEVTOOLS_GLOBAL_HOOK__ === hook && descriptorsMatch(hook, hookDescriptors), "devtools_descriptor_drift");
    requireThat(sameDescriptor(Object.getOwnPropertyDescriptor(registry, "onNodeAdded"), registryAddDescriptor) &&
      sameDescriptor(Object.getOwnPropertyDescriptor(registry, "onNodeRemoved"), registryRemoveDescriptor), "registry_hook_drift");
    for (const item of saved) requireThat(sameDescriptor(Object.getOwnPropertyDescriptor(item.atom, "read"), item.during), "atom_descriptor_drift");
  };
  const intact = () => {
    requireThat(g[KEY] === facade && facade.sentinel === sentinel && recorder === localRecorder, "sentinel_or_hmr_loss");
    requireThat(membershipEpoch === readyEpoch && config && sameConfig(config, frozenConfig!), "membership_or_config_drift");
    requireThat(clockStable(), "sidebar_clock_expiry_or_return_transition");
    descriptorsIntact();
  };
  const identities = () => {
    const result = value(shellAtom);
    // Corrected continuation: an ongoing Effect Stream publishes Success with waiting=true.
    // Freshness comes from the domain marker-driven status, not from that lifecycle bit.
    if (phase === 0) add("shellReadiness", {
      t: performance.now(), identity: token(result),
      tag: ["Initial", "Success", "Failure"].indexOf(result?._tag),
      waiting: result?.waiting === true ? 1 : result?.waiting === false ? 0 : -1,
      status: ["empty", "cached", "synchronizing", "live"].indexOf(result?.value?.status),
      snapshotSome: Number(result?.value?.snapshot?._tag === "Some"),
      errorNone: Number(result?.value?.error?._tag === "None"),
      generation: typeof result?.value?.generation === "number" ? result.value.generation : -1,
    });
    requireThat(result?._tag === "Success" && result.waiting === true &&
      result.value.status === "live" && result.value.snapshot?._tag === "Some" &&
      result.value.error?._tag === "None" && Number.isSafeInteger(result.value.generation) &&
      result.value.generation > 0, "shell_not_live");
    const s = result.value, snap = s.snapshot.value, family = value(familyAtom);
    const raw = value(rawThreadsAtom), quiet = value(ql, true), mounts = value(mountsAtom);
    requireThat(mounts instanceof Map && Array.isArray(raw) && Array.isArray(quiet), "graph_shape");
    return { shellResult: token(result), shell: token(s), snapshot: token(snap), threads: token(snap.threads),
      family: token(family), familyThreads: token(family?.threads), rawThreads: token(raw), ql: token(quiet),
      mounts: token(mounts), mountsN: mounts.size, generation: s.generation,
      snapshotN: snap.threads.length, familyN: family?.threads?.length ?? 0, rawN: raw.length, qlN: quiet.length };
  };
  const changed = (a: Any, b: Any) => Object.keys(a).some((key) => a[key] !== b[key]);
  const captureIdentity = (kind: string) => {
    const next = identities(), now = performance.now();
    if (changed(previousIdentity, next)) { lastIdentity = now; flag("shell_ql_family_or_member_transition"); }
    previousIdentity = next; add(kind, { t: now, ...next });
  };
  const fixture = (rows: Any[]) => {
    requireThat(rows.length === 4001 && expectedRows.length === 4001, "fixture_count");
    const actual = new Map<string, Any>(), seen = new Set<string>();
    for (const row of rows) {
      requireThat(row.environmentId === input.environmentId && !actual.has(row.id), "fixture_membership");
      actual.set(row.id, row);
    }
    for (const expected of expectedRows) {
      requireThat(!seen.has(expected.id), "fixture_duplicate");
      seen.add(expected.id);
      const row = actual.get(expected.id);
      requireThat(row && row.environmentId === expected.environmentId &&
        row.projectId === expected.projectId && row.title === expected.title, "fixture_content");
    }
    return 4001;
  };
  const sessionRecord = (result: Any, initial = false) => {
    requireThat(value(sessionAtom, true) === result, "session_publication_mismatch");
    // Same production helper as R2, guarded valid node: no forced evaluation/build.
    const access = session.readEnvironmentScopeAccess(input.environmentId, scope);
    const code = ACCESS.indexOf(access.status), now = performance.now();
    requireThat(code >= 0, "access_unknown");
    const settled = result._tag !== "Initial" && !result.waiting;
    add("session", { t: now, identity: token(result),
      tag: ["Initial", "Success", "Failure"].indexOf(result._tag), waiting: Number(!!result.waiting),
      access: code, granted: Number(access.status === "granted"), initial: Number(initial),
      ...identities() });
    if (!initial) {
      lastSession = now;
      if (triggered && now >= triggerAt) {
        postSession++;
        if (result !== originalSession) postIdentityChanges++;
        if (settled) postSettled++;
      } else invalidate("competing_session_publication_in_control");
    }
  };
  const guarded = (fn: () => void) => {
    if (phase !== 1 && phase !== 2) return;
    try {
      if (phase === 1) { invalidate("publication_after_ready_before_arm"); return; }
      fn(); intact(); checkInventory();
    } catch { invalidate("subscription_failure"); }
  };
  const classify = (atom: Any): string | null => {
    if (atom === ql) return "qlBuilds";
    if (atom === sessionAtom) return "sessionBuilds";
    const label = atom.label?.[0] ?? "";
    if (label.startsWith("environment-thread-shell:")) return "rawMemberBuilds";
    if (label.startsWith("environment-quiet-thread-shell:")) return "quietMemberBuilds";
    if (label.startsWith("environment-snapshot-with-families:")) return "familyBuilds";
    if (label.startsWith("environment-threads:")) return "rawThreadsBuilds";
    if (label.startsWith("environment-thread-index:")) return "indexBuilds";
    if (label.startsWith("environment-child-thread-inputs:")) return "childInputsBuilds";
    if (label.startsWith("environment-thread-family-mounts:")) return "familyMountBuilds";
    if (["environment-thread-shell-list", "environment-navigation-thread-shells", "environment-thread-refs",
      "environment-delegated-under-parent"].includes(label)) return label + "Builds";
    return null;
  };
  const patchRead = (atom: Any) => {
    const kind = classify(atom);
    if (!kind) return;
    requireThat(saved.length < 20000, "atom_census_overflow");
    const before = Object.getOwnPropertyDescriptor(atom, "read");
    requireThat(before && "value" in before && typeof before.value === "function" &&
      (before.writable || before.configurable), "atom_descriptor_unavailable");
    const original = before.value;
    const during = { ...before, value: function(this: Any, ...args: Any[]) {
      if (phase === 2) totals[kind] = (totals[kind] ?? 0) + 1;
      return Reflect.apply(original, this, args);
    } };
    Object.defineProperty(atom, "read", during);
    saved.push({ atom, before, during });
  };
  const commit: ProfilerOnRenderCallback = (id, commitPhase, actualDuration, baseDuration, startTime, commitTime) => {
    if (phase >= 3) return;
    warmCallbacks++; warmLast = performance.now();
    if (phase < 2) {
      if (phase === 1) invalidate("profiler_commit_after_ready_before_arm");
      return;
    }
    const begin = performance.now();
    try {
      requireThat(id === "session-fanout-sidebar" && commitPhase !== "mount", "profiler_mount_or_wrong_id");
      intact();
      const inventoryMs = checkInventory();
      const row: Numbers = { t: begin, phase: commitPhase === "update" ? 1 : 2,
        commitTime, startTime, actualDuration, baseDuration, inventoryMs, afterTrigger: Number(triggered) };
      let touched = 0;
      for (let index = 0; index < CLASSES.length; index++) {
        const kind = CLASSES[index]!, R = pending[kind].size;
        row["R" + index] = R; row["V" + index] = V[kind];
        add(kind, { commitTime, R, V: V[kind], afterTrigger: Number(triggered),
          broad: V[kind] === 0 ? -1 : Number(R / V[kind] >= 0.8) });
        touched += R; pending[kind].clear();
      }
      batch++;
      // Descendant-only commits still reset subtree quiet time, with zero row marks.
      lastWork = performance.now();
      row.callbackEnd = performance.now(); row.callbackMs = row.callbackEnd - begin;
      callbackCost += row.callbackMs; callbackMax = Math.max(callbackMax, row.callbackMs);
      add("commits", row);
      if (Object.keys(flags).length) requestFinish(false);
    } catch { invalidate("profiler_callback_failure"); }
  };
  const localRecorder: Recorder = { register, mark, configuration, clock: publishClock, commit };
  recorder = localRecorder;

  const onEvent = (type: string, listener: EventListener) => {
    window.addEventListener(type, listener, true);
    eventRemovers.push(() => window.removeEventListener(type, listener, true));
  };
  const competingEvent = () => invalidate("captured_input_navigation_resize_or_reload");
  const prepareObservers = () => {
    const types = ["longtask", "long-animation-frame", "resource"];
    for (let i = 0; i < types.length; i++) {
      const type = types[i]!;
      if (!PerformanceObserver.supportedEntryTypes.includes(type)) { flag("observer_unavailable"); continue; }
      observerSupport |= 1 << i;
      const consume = (entries: PerformanceEntry[]) => {
        for (const entry of entries as Any[]) {
          if (entry.startTime < started || (ended && entry.startTime >= ended)) continue;
          if (type === "resource") {
            let url: URL;
            try { url = new URL(entry.name); } catch { continue; }
            if (url.href !== input.sessionResourceUrl) continue;
            add("sessionRequests", { start: entry.startTime, duration: entry.duration,
              responseStart: entry.responseStart, responseEnd: entry.responseEnd,
              status: Number(entry.responseStatus ?? 0), transferSize: Number(entry.transferSize ?? 0) });
          } else {
            add(type, { start: entry.startTime, duration: entry.duration,
              renderStart: Number(entry.renderStart ?? 0), styleStart: Number(entry.styleAndLayoutStart ?? 0) });
            if (type === "long-animation-frame") for (const script of entry.scripts ?? []) add("loafScripts", {
              frameStart: entry.startTime, start: script.startTime, duration: script.duration,
              forcedLayout: Number(script.forcedStyleAndLayoutDuration ?? 0),
              scheduler: Number(script.sourceFunctionName === "performWorkUntilDeadline") });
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
  function restore() {
    for (const timer of timers) clearTimeout(timer);
    timers.clear(); cancelAnimationFrame(raf);
    for (const remove of eventRemovers.splice(0)) try { remove(); } catch { flag("cleanup_event_failure"); }
    for (const unsubscribe of unsubscribers.splice(0)) {
      try { unsubscribe(); listenerCleanup++; } catch { flag("cleanup_listener_failure"); }
    }
    for (const item of saved) {
      if (sameDescriptor(Object.getOwnPropertyDescriptor(item.atom, "read"), item.during)) {
        try { Object.defineProperty(item.atom, "read", item.before); descriptorCleanup++; }
        catch { flag("cleanup_descriptor_failure"); }
      } else flag("cleanup_descriptor_ownership_lost");
    }
    // Never restore or modify a foreign/global hook: R3 never owned one.
    if (hook) {
      if (!sameDescriptor(Object.getOwnPropertyDescriptor(g, "__REACT_DEVTOOLS_GLOBAL_HOOK__"), hookProperty) ||
        !descriptorsMatch(hook, hookDescriptors)) flag("cleanup_devtools_drift");
    }
    if (registry && (!sameDescriptor(Object.getOwnPropertyDescriptor(registry, "onNodeAdded"), registryAddDescriptor) ||
      !sameDescriptor(Object.getOwnPropertyDescriptor(registry, "onNodeRemoved"), registryRemoveDescriptor)))
      flag("cleanup_registry_hook_drift");
    cleanupEnded = performance.now();
  }
  function finish(complete: boolean) {
    if (phase !== 2) return;
    ended = performance.now();
    if (ended > deadline) complete = false;
    try {
      intact(); checkInventory(); captureIdentity("finalIdentity");
      requireThat(emptyPending(), "unpaired_mark_at_finish");
      const result = value(sessionAtom, true);
      requireThat(result._tag !== "Initial" && !result.waiting && triggered && postSettled > 0 && postIdentityChanges > 0 &&
        ended - Math.max(triggerAt, lastSession, lastIdentity, lastWork) >= 2000, "incomplete_coverage");
    } catch { complete = false; }
    // Actual measured stop includes the final ownership/coverage guards above.
    ended = performance.now();
    if (ended > deadline) complete = false;
    terminalComplete = complete;
    if (!complete) flag("incomplete_coverage");
    phase = 3; // stop marks/build counting BEFORE final O(N) fixture/member comparison
    for (const { observer, consume } of observers.splice(0)) {
      try { consume(observer.takeRecords()); observer.disconnect(); } catch { flag("cleanup_observer_failure"); }
    }
    try {
      const rows = value(ql, true);
      fixture(rows);
      const membersSame = rows.length === baseline.rows.length && rows.every((row: Any, index: number) => row === baseline.rows[index]);
      add("finalFixture", { t: performance.now(), N: 4001, membersSame: Number(membersSame),
        qlSame: Number(rows === baseline.ql), configurationSame: Number(sameConfig(config!, frozenConfig!)) });
      requireThat(membersSame && rows === baseline.ql, "final_member_identity_drift");
      for (const member of memberBaselines) requireThat(
        nodeFor(member.atom).value() === member.value, "final_member_node_identity_drift");
      // Bounded timing contamination flags do not measure all instrumentation overhead.
      const commits = records.commits ?? [];
      for (const row of commits) {
        const { callbackMs, t, callbackEnd } = row;
        if (typeof callbackMs !== "number" || typeof t !== "number" || typeof callbackEnd !== "number") {
          flag("timing_record_incomplete"); continue;
        }
        if (callbackMs >= 50) flag("callback_timing_contamination");
        for (const task of records.longtask ?? []) {
          const { start, duration } = task;
          if (typeof start !== "number" || typeof duration !== "number") {
            flag("timing_record_incomplete"); continue;
          }
          if (t < start + duration && callbackEnd > start &&
            callbackMs > duration * 0.1) flag("callback_timing_contamination");
        }
      }
    } catch { flag("final_fixture_or_member_check"); }
    restore();
    expectedRows = []; baseline = undefined;
  }
  function requestFinish(complete: boolean) {
    if (phase !== 2 || terminalQueued) return;
    terminalQueued = true; stopRequested = performance.now();
    later(() => finish(complete), 0);
  }
  const checkEnd = () => {
    if (phase !== 2 || terminalQueued) return;
    const now = performance.now();
    if (now >= deadline) { requestFinish(false); return; }
    try {
      intact(); checkInventory();
      const result = value(sessionAtom, true);
      if (triggered && postSettled > 0 && postIdentityChanges > 0 && result._tag !== "Initial" && !result.waiting &&
        now - Math.max(triggerAt, lastSession, lastIdentity, lastWork) >= 2000) {
        requestFinish(true); return;
      }
      if (Object.keys(flags).length) { requestFinish(false); return; }
    } catch { requestFinish(false); return; }
    later(checkEnd, 100);
  };

  function ready(candidate: ReadyInput) {
    requireThat(phase === 0 && modulesDone > 0 && !attempted, "ready_once");
    try {
      requireThat(Object.keys(flags).length === 0, "warming_invalidated");
      requireThat(candidate.sourceHead === HEAD && candidate.fixtureSha256 === FIXTURE &&
        typeof candidate.environmentId === "string" && candidate.environmentId.length > 0 &&
        Array.isArray(candidate.expectedRows) && candidate.expectedRows.length === 4001, "input_binding");
      requireThat(warmCallbacks >= 2 && performance.now() - Math.max(modulesDone, warmLast) >= 2000, "strictmode_not_settled");
      input = candidate;
      expectedRows = candidate.expectedRows.map(({ environmentId, id, projectId, title }) => {
        requireThat(environmentId === candidate.environmentId && typeof id === "string" &&
          typeof projectId === "string" && typeof title === "string", "fixture_shape");
        return { environmentId, id, projectId, title };
      });
      input = { ...candidate, expectedRows: [] };
      const endpoint = new URL(candidate.sessionResourceUrl);
      requireThat(endpoint.pathname.endsWith("/api/auth/session") && !endpoint.username &&
        !endpoint.password && !endpoint.search && !endpoint.hash &&
        endpoint.href === candidate.sessionResourceUrl, "session_endpoint");
      requireThat(config && FILTERS.includes(config.filter) && sameConfig(config, candidate.expectedConfiguration) &&
        !config.searching && !config.dragActive && !config.sweepActive && !config.renaming &&
        !config.optimisticDrop && candidate.expectedConfiguration.familyMounts >= 0, "configuration_not_ready");
      frozenConfig = { ...config };
      requireThat(clock && clockPublications > 0, "sidebar_clock_not_published");
      frozenClock = { ...clock }; readyClock = clockNumbers();
      add("sidebarClockReady", { t: performance.now(), ...readyClock });
      // Baseline AFTER normal renderer injection; hook callbacks/descriptors remain entirely untouched.
      hookProperty = Object.getOwnPropertyDescriptor(g, "__REACT_DEVTOOLS_GLOBAL_HOOK__");
      hook = g.__REACT_DEVTOOLS_GLOBAL_HOOK__;
      requireThat(hook && hook.renderers?.size > 0, "normal_renderer_injection_missing");
      hookDescriptors = descriptorSnapshot(hook);
      registryAddDescriptor = Object.getOwnPropertyDescriptor(registry, "onNodeAdded");
      registryRemoveDescriptor = Object.getOwnPropertyDescriptor(registry, "onNodeRemoved");
      ql = threads.environmentThreadShells.quietThreadShellsAtom;
      sessionAtom = session.environmentSession.sessionStateAtom(candidate.environmentId);
      shellAtom = shell.environmentShell.stateAtom(candidate.environmentId);
      familyAtom = threads.threadFamilies.snapshotAtom(candidate.environmentId);
      rawThreadsAtom = threads.environmentThreadShells.environmentThreadsAtom(candidate.environmentId);
      mountsAtom = findLabel("environment-thread-family-mounts:" + candidate.environmentId);
      const result = value(sessionAtom, true);
      requireThat(result._tag === "Success" && !result.waiting, "session_not_settled");
      const rows = value(ql, true); fixture(rows);
      baseline = { rows: rows.slice(), ql: rows };
      previousIdentity = readyIdentity = identities();
      requireThat(readyIdentity.mountsN === candidate.expectedConfiguration.familyMounts, "family_mounts");
      const expectedIds = new Set(expectedRows.map((row) => row.id));
      const wrapperIds = new Set<string>(), leafIds = new Set<string>();
      for (const kind of CLASSES) {
        const limit = candidate.censusBounds[kind];
        requireThat(Number.isInteger(limit) && limit >= 0 && limit <= (kind === "Sidebar" ? 1 : 4001) &&
          mounted[kind].size <= limit, "census_admission");
        V[kind] = mounted[kind].size;
        const seen = new Set<string>();
        for (const row of mounted[kind].values()) {
          if (kind === "Sidebar") continue;
          requireThat(row.environmentId === candidate.environmentId && expectedIds.has(row.id) &&
            !seen.has(row.id) && (row.variant === "slim" || row.variant === "card"), "mounted_fixture_membership");
          seen.add(row.id);
          const layer = kind === "Leaf" ? leafIds : wrapperIds;
          requireThat(!layer.has(row.id), "duplicate_mounted_layer");
          layer.add(row.id);
        }
      }
      requireThat(V.Sidebar === 1 && V.Leaf > 0 && V.Sortable + V.NonSortable === V.Leaf &&
        wrapperIds.size === leafIds.size && [...wrapperIds].every((id) => leafIds.has(id)), "mounted_layer_coverage");
      nodesMap = registry.getNodes();
      requireThat(nodesMap.size <= 20000, "registry_census_overflow");
      inventory = new Map(nodesMap);
      const atoms = new Set<Any>();
      for (const node of inventory.values()) {
        if (!atoms.has(node.atom)) { atoms.add(node.atom); patchRead(node.atom); }
      }
      const subscribeExisting = (atom: Any, fn: (result: Any) => void, listened = false) => {
        const node = nodeFor(atom, listened);
        unsubscribers.push(node.subscribe(() => guarded(() => {
          requireThat(registry.getNodes().get(atom) === node && node.currentState() === "valid", "subscription_node_invalid");
          fn(node.value());
        })));
      };
      subscribeExisting(sessionAtom, (result) => sessionRecord(result), true);
      subscribeExisting(shellAtom, () => { totals.shellPublications = (totals.shellPublications ?? 0) + 1; captureIdentity("shell"); });
      subscribeExisting(ql, () => { totals.qlPublications = (totals.qlPublications ?? 0) + 1; captureIdentity("ql"); }, true);
      subscribeExisting(familyAtom, () => captureIdentity("family"));
      subscribeExisting(rawThreadsAtom, () => captureIdentity("rawThreads"));
      subscribeExisting(mountsAtom, () => invalidate("family_mount_publication"));
      // Observe only ALREADY valid/observed member nodes; never ensure or build a node.
      // Keep each intermediate publication as opaque numeric identities, without row payloads.
      const memberIds = { raw: new Set<string>(), quiet: new Set<string>() };
      for (const node of inventory.values()) {
        const buildKind = classify(node.atom);
        if (buildKind !== "rawMemberBuilds" && buildKind !== "quietMemberBuilds") continue;
        if (node.currentState() !== "valid" || node.listeners.size + node.children.size === 0) continue;
        const current = node.value();
        if (!current || current.environmentId !== candidate.environmentId) continue;
        const kind = buildKind === "rawMemberBuilds" ? "raw" : "quiet";
        requireThat(expectedIds.has(current.id) && !memberIds[kind].has(current.id), "member_node_membership");
        memberIds[kind].add(current.id);
        requireThat(memberBaselines.length < 8002, "member_census_overflow");
        memberBaselines.push({ atom: node.atom, node, value: current, kind });
        const nodeIdentity = token(node), initialIdentity = token(current);
        subscribeExisting(node.atom, (next) => {
          add(kind + "MemberPublications", { t: performance.now(), node: nodeIdentity,
            before: initialIdentity, identity: token(next), same: Number(next === current) });
          if (next !== current) { lastIdentity = performance.now(); invalidate("member_identity_transition"); }
        });
      }
      requireThat(memberIds.raw.size === 4001 && memberIds.quiet.size === 4001, "member_node_coverage");
      for (const type of ["pointerdown", "keydown", "input", "change", "submit", "popstate", "hashchange",
        "resize", "pagehide", "beforeunload", "visibilitychange"]) onEvent(type, competingEvent);
      if (import.meta.hot) {
        import.meta.hot.on("vite:beforeUpdate", competingEvent);
        import.meta.hot.on("vite:beforeFullReload", competingEvent);
        eventRemovers.push(() => {
          import.meta.hot?.off("vite:beforeUpdate", competingEvent);
          import.meta.hot?.off("vite:beforeFullReload", competingEvent);
        });
      }
      readyEpoch = membershipEpoch; readyWarmCallbacks = warmCallbacks; preparedAt = performance.now();
      phase = 1;
      intact(); checkInventory();
      return { ready: 1, N: 4001, V: { ...V }, warmCallbacks, warmLast, modulesDone,
        preparedAt, origin, identity: { ...readyIdentity }, patchedAtoms: saved.length, nodes: inventory.size,
        // Only synthetic scalars already supplied by root, no row titles/IDs in receipts.
        configuration: { ...frozenConfig, familyMounts: readyIdentity.mountsN },
        sidebarClock: { ...readyClock }, clockPublications };
    } catch (error) {
      phase = 3; restore(); expectedRows = []; baseline = undefined;
      throw error;
    }
  }
  function arm() {
    requireThat(phase === 1 && !attempted && Object.keys(flags).length === 0, "arm_once");
    attempted = true;
    try {
      intact(); checkInventory();
      requireThat(emptyPending() && warmCallbacks === readyWarmCallbacks, "readiness_changed");
      const current = identities();
      requireThat(!changed(readyIdentity, current), "identity_changed_before_arm");
      originalSession = value(sessionAtom, true);
      requireThat(originalSession._tag === "Success" && !originalSession.waiting, "session_not_ready_at_arm");
      started = performance.now(); deadline = started + 25000;
      lastSession = lastIdentity = lastWork = heartbeat = started;
      phase = 2;
      sessionRecord(originalSession, true); add("initialIdentity", { t: started, ...current });
      prepareObservers();
      if (flags.observer_unavailable) { requestFinish(false); return { armed: 1, start: started, deadline, origin }; }
      raf = requestAnimationFrame(beat);
      later(() => {
        if (phase !== 2 || terminalQueued) return;
        try {
          const now = performance.now();
          requireThat(now - (started + 2000) <= 1000 && deadline - now >= 20000, "late_trigger");
          requireThat(Object.keys(flags).length === 0 && emptyPending(), "control_invalidated");
          intact(); checkInventory();
          requireThat(!changed(current, identities()), "control_identity_drift");
          requireThat(value(sessionAtom, true) === originalSession && originalSession._tag === "Success" &&
            !originalSession.waiting, "control_session_drift");
          triggerAt = performance.now();
          requireThat(triggerAt - (started + 2000) <= 1000 && deadline - triggerAt >= 20000, "late_trigger");
          triggered = true;
          add("controlCounts", { t: triggerAt, ...totals });
          add("trigger", { t: triggerAt });
          registry.refresh(sessionAtom); // THE ONLY refresh. No network/provider invocation by this module.
        } catch { requestFinish(false); }
      }, 2000);
      later(() => requestFinish(false), 25000);
      later(checkEnd, 100);
    } catch {
      if (phase === 2) { flag("arm_failure"); requestFinish(false); }
      else { phase = 3; restore(); }
      throw new Error("R3 arm failed; no retry");
    }
    return { armed: 1, start: started, deadline, origin };
  }
  function read() {
    return { revision: 4, phase, origin, start: started, trigger: triggerAt, deadline,
      stopRequested, end: ended, cleanupEnded, overrun: ended ? Math.max(0, ended - deadline) : 0,
      triggerCount: Number(triggered), postSessionPublications: postSession, postSettledPublications: postSettled,
      postIdentityChanges,
      terminalComplete: Number(terminalComplete), valid: Number(phase === 3 && terminalComplete && Object.keys(flags).length === 0),
      flags: { ...flags }, overflow: { ...overflow }, totals: { ...totals }, V: { ...V },
      uniqueControl: Object.fromEntries(CLASSES.map((kind) => [kind, uniqueControl[kind].size])),
      uniquePost: Object.fromEntries(CLASSES.map((kind) => [kind, uniquePost[kind].size])),
      warmCallbacks, warmLast, modulesDone, preparedAt, readinessWarmCallbacks: readyWarmCallbacks,
      membershipEpoch, readyEpoch, observerSupport, callbackCost, callbackMax, inventoryCost, inventoryMax,
      sidebarClock: { publications: clockPublications, ready: { ...readyClock }, current: clockNumbers() },
      nodes: inventory?.size ?? 0, patchedAtoms: saved.length,
      memberNodes: memberBaselines.length,
      hookPresent: Number(!!hook && g.__REACT_DEVTOOLS_GLOBAL_HOOK__ === hook),
      sentinelPresent: Number(g[KEY] === facade),
      cleanup: { listeners: listenerCleanup, descriptors: descriptorCleanup, devtoolsWrites: 0, registryHookWrites: 0,
        timersRemaining: timers.size, observersRemaining: observers.length },
      records: Object.fromEntries(Object.entries(records).map(([key, list]) => [key, list.map((row) => ({ ...row }))])) };
  }
  function cleanup() {
    if (cleanupReceipt) return cleanupReceipt;
    if (phase === 2) finish(false);
    else if (phase < 3) { phase = 3; restore(); }
    const receipt = read();
    if (g[KEY] === facade) {
      // Retain the facade under the no-deletion hold, inert and callable for receipt readback.
      phase = 4;
      if (recorder === localRecorder) recorder = undefined;
      else flag("recorder_ownership_lost");
    } else flag("facade_ownership_lost");
    expectedRows = []; baseline = undefined;
    cleanupReceipt = { ...receipt, phase, flags: { ...flags },
      valid: Number(receipt.valid && Object.keys(flags).length === 0), facadeRetained: 1, recorderDetached: Number(recorder === undefined) };
    return cleanupReceipt;
  }
  facade = Object.freeze({ sentinel, ready, readyJson: (json: string) => ready(JSON.parse(json) as ReadyInput), arm, read, cleanup });
  Object.defineProperty(g, KEY, { value: facade, writable: false, enumerable: false, configurable: false });
  installed = facade;
  try {
    const [r, t, s, a, c] = await Promise.all([
      import("./rpc/atomRegistry"), import("./state/threads"), import("./state/shell"),
      import("./state/session"), import("@t3tools/contracts"),
    ]);
    registry = r.appAtomRegistry; threads = t; shell = s; session = a;
    scope = c.AuthOrchestrationOperateScope; modulesDone = performance.now();
    return facade;
  } catch (error) { cleanup(); throw error; }
}

