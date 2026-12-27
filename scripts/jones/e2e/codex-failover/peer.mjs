#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";

const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "app-server") continue;
  if (
    arg === "-c" &&
    ["thread_unload_delay_secs=0", 'experimental_thread_store={type="local"}'].includes(args[i + 1])
  ) {
    i++;
    continue;
  }
  if (
    [
      "--hold",
      "--goal",
      "--goal-unread",
      "--version",
      "--defer-close",
      "--shared-producer",
      "--reject-first-unsubscribe",
      "--archive",
    ].includes(arg)
  )
    options[arg] = true;
  else if (
    [
      "--state-dir",
      "--account",
      "--mode",
      "--outcome",
      "--hold-marker",
      "--steer",
      "--limit",
      "--goal-change",
      "--goal-limit",
      "--goal-reply",
    ].includes(arg) &&
    args[i + 1]
  )
    options[arg] = args[++i];
  else throw new Error("Unsupported synthetic CLI argument");
}
const sparseInterrupt = options["--steer"]?.startsWith("sparse-");
const version =
  sparseInterrupt || options["--steer"]?.startsWith("timeout-") ? "0.166.0" : "0.162.0";
if (options["--version"]) {
  process.stdout.write(`codex-cli ${version}\n`);
  process.exit(0);
}
const instance = options["--account"];
let rejectUnsubscribe = options["--reject-first-unsubscribe"] === true;
const mode = options["--mode"] ?? "chain";
if (options["--outcome"] !== undefined && options["--outcome"] !== "success")
  throw new Error("Unsupported synthetic outcome");
const requestedRoot = options["--state-dir"];
if (
  !/[ABCDE]/.test(instance ?? "") ||
  instance.length !== 1 ||
  ![
    "chain",
    "all-unavailable",
    "auto-limit",
    "auto-overload",
    "auto-mismatch",
    "auto-post",
    "auto-stop",
    "auto-both",
    "auto-ensure",
    "auto-native",
    "auto-exit",
    "auto-pin",
    "auto-lost",
    "auto-pending",
    "auto-ensure-mismatch",
    "auto-stale",
    "auto-followup",
    "auto-early-limit",
    "auto-config-exit",
    "auto-prepared",
    "auto-split",
    "auto-pending-after",
    "auto-unbound-after",
    "auto-managed",
    "auto-keyed",
  ].includes(mode) ||
  !requestedRoot ||
  !NodePath.isAbsolute(requestedRoot)
)
  throw new Error("Require explicit absolute --state-dir and --account A/B/C/D/E");
if (!NodeFS.lstatSync(requestedRoot).isDirectory())
  throw new Error("State root must be a directory");
const root = NodeFS.realpathSync(requestedRoot);
if (root === NodePath.parse(root).root) throw new Error("State root must be isolated");
const processId = NodeCrypto.randomUUID();
const model = "synthetic-codex-model";
const safeToken = (value) => typeof value === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(value);
const currentInputMarker = (text) => {
  if (typeof text !== "string" || Buffer.byteLength(text) > 65536) return null;
  // Distinguish a combined offer and an accidental replay without logging prompt text.
  if (text.includes("SYNTHETIC_READ_A") && text.includes("SYNTHETIC_READ_B"))
    return "SYNTHETIC_READ_BATCH";
  if (text.includes("SYNTHETIC_ONE") && text.includes("SYNTHETIC_TWO"))
    return text.includes("SYNTHETIC_RESTART") ? "SYNTHETIC_DUPLICATE_BOTH" : "SYNTHETIC_BOTH";
  if (text.includes("SYNTHETIC_ONE") && text.includes("SYNTHETIC_RESTART"))
    return "SYNTHETIC_DUPLICATE_ONE";
  const directMarker = (value) =>
    /^SYNTHETIC_[A-Z0-9_]{1,80}$/.test(value)
      ? value
      : value === "Continue where you left off."
        ? "SYNTHETIC_CONTINUATION"
        : value.includes("Delegated task finished.")
          ? "SYNTHETIC_DELEGATED_RESULT"
          : null;
  if (mode === "auto-keyed") {
    const prefix =
      "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n";
    return text.startsWith(prefix) ? directMarker(text.slice(prefix.length)) : null;
  }
  const direct = directMarker(text);
  if (direct !== null) return direct;
  // Unsupported history injection falls back to one text containing context and the current input.
  const separator = "\n\nUser message:\n";
  const boundary = text.lastIndexOf(separator);
  return text.startsWith("Context handoff (") && boundary > 0
    ? directMarker(text.slice(boundary + separator.length))
    : null;
};
const output = (name) => {
  if (!safeToken(name.replaceAll(".", "_"))) throw new Error("Invalid synthetic filename");
  const target = NodePath.resolve(root, name);
  if (NodePath.dirname(target) !== root) throw new Error("Output escaped state root");
  return target;
};
const read = (name) => {
  const fd = NodeFS.openSync(output(name), NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    if (!NodeFS.fstatSync(fd).isFile() || NodeFS.fstatSync(fd).size > 262144)
      throw new Error("Invalid synthetic state file");
    return NodeFS.readFileSync(fd, "utf8");
  } finally {
    NodeFS.closeSync(fd);
  }
};
const save = (name, value) => {
  const temporary = output(`tmp-${NodeCrypto.randomUUID()}.json`);
  try {
    NodeFS.writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    NodeFS.renameSync(temporary, output(name));
  } finally {
    NodeFS.rmSync(temporary, { force: true });
  }
};
const traceName = `trace-${processId}.ndjson`;
NodeFS.writeFileSync(output(traceName), "", { flag: "wx", mode: 0o600 });
let sequence = 0;
let thread;
let active;
let delayedSteer;
let delayedRead;
let timer;
let closing;
let closeTimer;
const ownedLocks = new Set();
const lockName = (id) => {
  if (!safeToken(id)) throw new Error("Invalid synthetic lock identity");
  return `lock-${id}`;
};
const takeWriter = (id) => {
  const name = lockName(id);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      NodeFS.writeFileSync(output(name), JSON.stringify({ pid: process.pid, processId }), {
        flag: "wx",
        mode: 0o600,
      });
      ownedLocks.add(id);
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const holder = JSON.parse(read(name));
      if (
        !Number.isSafeInteger(holder.pid) ||
        holder.pid <= 0 ||
        typeof holder.processId !== "string"
      )
        throw new Error("Invalid synthetic writer holder", { cause: error });
      if (holder.pid === process.pid && holder.processId === processId) return true;
      try {
        process.kill(holder.pid, 0);
        return false;
      } catch (probe) {
        if (probe.code !== "ESRCH") return false;
      }
      // Only a verified dead holder in this isolated fixture can be reclaimed.
      if (read(name) === JSON.stringify(holder)) NodeFS.unlinkSync(output(name));
    }
  }
  return false;
};
const releaseWriter = (id) => {
  if (!ownedLocks.has(id)) return;
  const holder = JSON.parse(read(lockName(id)));
  if (holder.pid !== process.pid || holder.processId !== processId)
    throw new Error("Synthetic writer ownership changed");
  NodeFS.unlinkSync(output(lockName(id)));
  ownedLocks.delete(id);
};
const trace = (method, extra = {}) => {
  if (++sequence > 512) throw new Error("Synthetic trace limit reached");
  const fd = NodeFS.openSync(
    output(traceName),
    NodeFS.constants.O_APPEND | NodeFS.constants.O_WRONLY | NodeFS.constants.O_NOFOLLOW,
  );
  try {
    NodeFS.writeSync(
      fd,
      JSON.stringify({
        synthetic: true,
        processId,
        instance,
        sequence,
        method,
        nativeThreadId: thread?.id ?? null,
        nativeTurnId: active?.id ?? null,
        ...extra,
      }) + "\n",
    );
  } finally {
    NodeFS.closeSync(fd);
  }
};
const write = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const notify = (method, params) => write({ method, params });
const persist = () => save(`thread-${thread.id}.json`, thread);
const load = (id) => {
  if (!safeToken(id)) throw new Error("Invalid synthetic thread ID");
  const value = JSON.parse(read(`thread-${id}.json`));
  if (value.synthetic !== true || value.id !== id || !Array.isArray(value.turns))
    throw new Error("Invalid synthetic thread state");
  return value;
};
const threadResult = () => ({
  thread,
  model,
  modelProvider: "openai",
  serviceTier: null,
  cwd: thread.cwd,
  runtimeWorkspaceRoots: [thread.cwd],
  instructionSources: [],
  disabledPluginIds: [],
  approvalPolicy: "never",
  approvalsReviewer: "user",
  sandbox: { type: "dangerFullAccess" },
  reasoningEffort: "medium",
  activePermissionProfile: null,
  multiAgentMode: "explicitRequestOnly",
});
// Codex 0.180 goal rules: a failed turn stops an active goal, as usageLimited at the account
// limit and as blocked otherwise. Only an active goal starts another turn, and an ordinary turn
// never reactivates a stopped one.
const setGoal = (status, changes) => {
  thread.syntheticGoal = {
    threadId: thread.id,
    objective: "SYNTHETIC_GOAL",
    tokensUsed: 0,
    tokenBudget: null,
    timeUsedSeconds: 0,
    createdAt: 1,
    ...thread.syntheticGoal,
    status,
    updatedAt: (thread.syntheticGoal?.updatedAt ?? 0) + 1,
    ...changes,
  };
  persist();
  trace("synthetic/goal", { status });
};
// With --goal-unread, Codex does not report the goal or answer a read of it until the file exists.
const goalUnread = () =>
  options["--goal-unread"] && !NodeFS.existsSync(NodePath.join(root, "release-goal"));
const reportGoal = () =>
  thread?.syntheticGoal &&
  !goalUnread() &&
  notify("thread/goal/updated", { threadId: thread.id, turnId: null, goal: thread.syntheticGoal });
const continueGoal = () => {
  if (active || thread?.syntheticGoal?.status !== "active") return;
  active = {
    id: NodeCrypto.randomUUID(),
    items: [],
    status: "inProgress",
    error: null,
    startedAt: Math.floor(Date.now() / 1000),
    completedAt: null,
    durationMs: null,
  };
  thread.turns.push(active);
  thread.status = { type: "active", activeFlags: [] };
  persist();
  trace("synthetic/goal-turn");
  notify("turn/started", { threadId: thread.id, turn: active });
  timer = setTimeout(() => {
    setGoal("complete");
    reportGoal();
    finish("completed");
  }, 20);
};
// With --limit, the account is out of usage for that many seconds from its first failed turn.
const limitPath = NodePath.join(root, `limit-${instance}`);
const limitedUntil = () =>
  NodeFS.existsSync(limitPath) ? Number(NodeFS.readFileSync(limitPath, "utf8")) : 0;
const outOfUsage = () => {
  if (!options["--limit"]) return true;
  if (limitedUntil() === 0)
    NodeFS.writeFileSync(
      limitPath,
      String(Math.floor(Date.now() / 1000) + Number(options["--limit"])),
    );
  return limitedUntil() > Date.now() / 1000;
};
const finish = (status) => {
  if (!active) return;
  clearTimeout(timer);
  let error = null;
  if (status !== "interrupted") {
    // With --goal-reply after-limit, this account runs out as soon as the goal is active.
    const usageLimited = instance === "A" || options["--goal-reply"] === "after-limit";
    if (options["--outcome"] !== "success" && usageLimited && outOfUsage())
      error = {
        message: "SYNTHETIC_A_USAGE_LIMIT",
        codexErrorInfo: "usageLimitExceeded",
        additionalDetails: null,
      };
    else if (options["--outcome"] !== "success" && (instance === "B" || mode === "all-unavailable"))
      error = {
        message: `SYNTHETIC_${instance}_UNAVAILABLE`,
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
        additionalDetails: null,
      };
    if (error) {
      status = "failed";
      if (thread.syntheticGoal?.status === "active") {
        setGoal(error.codexErrorInfo === "usageLimitExceeded" ? "usageLimited" : "blocked");
        if (!options["--goal-limit"]) reportGoal();
      }
      notify("error", { threadId: thread.id, turnId: active.id, error, willRetry: false });
    } else {
      const item = {
        type: "agentMessage",
        id: NodeCrypto.randomUUID(),
        text: `SYNTHETIC_${instance}_COMPLETED`,
        phase: "final_answer",
        memoryCitation: null,
        delivery: null,
        questions: null,
      };
      notify("item/started", {
        startedAtMs: Date.now(),
        threadId: thread.id,
        turnId: active.id,
        item: { ...item, text: "" },
      });
      notify("item/agentMessage/delta", {
        threadId: thread.id,
        turnId: active.id,
        itemId: item.id,
        delta: item.text,
      });
      active.items.push(item);
      notify("item/completed", {
        completedAtMs: Date.now(),
        threadId: thread.id,
        turnId: active.id,
        item,
      });
    }
  }
  Object.assign(active, {
    status,
    error,
    completedAt: Math.floor(Date.now() / 1000),
    durationMs: 1,
  });
  thread.status = { type: "idle" };
  persist();
  trace("synthetic/terminal", {
    status,
    marker:
      error?.message ??
      (status === "interrupted" ? "SYNTHETIC_INTERRUPTED" : `SYNTHETIC_${instance}_COMPLETED`),
  });
  notify("turn/completed", { threadId: thread.id, turn: active });
  // With --goal-limit, the limit's own goal update follows the failed turn, or never arrives.
  if (options["--goal-limit"] === "late" && status === "failed") reportGoal();
  active = undefined;
  if (status === "completed") setTimeout(continueGoal, 5);
};
const release = () => {
  if (!active) return;
  try {
    if (read(`release-${active.id}`) === "SYNTHETIC_RELEASE\n") finish("completed");
  } catch (error) {
    if (error.code !== "ENOENT") fail();
  }
};
const closeThread = () => {
  if (!closing) return;
  if (options["--defer-close"]) {
    try {
      if (read(`close-${closing}`) !== "SYNTHETIC_CLOSE\n") return;
    } catch (error) {
      if (error.code === "ENOENT") return;
      return fail();
    }
  }
  clearTimeout(closeTimer);
  const id = closing;
  closing = undefined;
  releaseWriter(id);
  trace("synthetic/closed", { nativeThreadId: id });
  notify("thread/closed", { threadId: id });
};
// Directory change events can precede a complete marker write on macOS.
const markerTimer = setInterval(() => {
  try {
    release();
    closeThread();
    if (delayedSteer) {
      try {
        if (read("release-steer") === "SYNTHETIC_RELEASE\n") {
          write(delayedSteer);
          delayedSteer = undefined;
          if (options["--steer"] === "timeout-before") {
            delayedRead();
            delayedRead = undefined;
          }
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  } catch {
    fail();
  }
}, 50);
const fail = () => {
  clearTimeout(timer);
  clearTimeout(closeTimer);
  process.stderr.write("Synthetic peer state or protocol failure\n");
  process.exitCode = 1;
  lines.close();
  process.stdin.destroy();
};
const handle = ({ id, method, params = {} }) => {
  const respond = (result) => write({ id, result });
  if (method === "initialized") return;
  if (id === undefined || typeof method !== "string") throw new Error("Invalid request");
  if (method === "initialize")
    return respond({
      userAgent: `synthetic-codex/${version}`,
      codexHome: root,
      platformFamily: "unix",
      platformOs: "linux",
    });
  const auto = mode.startsWith("auto-");
  if (
    thread &&
    instance === "A" &&
    (mode === "auto-pin" || mode === "auto-config-exit") &&
    method === "config/read"
  )
    process.exit(1);
  if (auto && method === "config/read") return respond({ config: {}, origins: {} });
  if (method === "account/read")
    return respond({
      account: {
        type: "chatgpt",
        email: `synthetic-${instance.toLowerCase()}@example.invalid`,
        planType: "plus",
      },
      requiresOpenaiAuth: auto,
    });
  if (auto && method === "account/rateLimits/read") {
    const first = instance === "A";
    if (first && thread && mode === "auto-exit") process.exit(1);
    if (first && (mode === "auto-ensure" || (mode === "auto-overload" && thread)))
      return write({ id, error: { code: -32001, message: "synthetic-private-overload" } });
    const exhausted =
      (first && mode === "auto-early-limit") ||
      (!!thread &&
        (mode === "auto-both" ||
          (mode === "auto-followup" && thread.turns.length > 0) ||
          (first &&
            [
              "auto-limit",
              "auto-stop",
              "auto-pending",
              "auto-stale",
              "auto-prepared",
              "auto-split",
              "auto-pending-after",
              "auto-unbound-after",
              "auto-managed",
              "auto-keyed",
            ].includes(mode))));
    return respond({
      accountId:
        first && (mode === "auto-ensure-mismatch" || (thread && mode === "auto-mismatch"))
          ? "synthetic-private-mismatch"
          : `${mode}-${instance}`,
      ordinaryUsageAllowed: !exhausted,
      rateLimits: {
        limitId: "codex",
        ...(exhausted
          ? {
              primary: {
                usedPercent: 100,
                windowDurationMins: 300,
                resetsAt: Math.floor(Date.now() / 1000) + 3600,
              },
            }
          : {}),
      },
    });
  }
  if (method === "account/rateLimits/read" && options["--limit"])
    return respond({
      rateLimits: {
        limitId: "codex",
        primary: {
          usedPercent: limitedUntil() > Date.now() / 1000 ? 100 : 0,
          windowDurationMins: 300,
          resetsAt: limitedUntil() || Math.floor(Date.now() / 1000) + 18_000,
        },
      },
    });
  if (method === "account/rateLimits/read")
    return write({ id, error: { code: -32000, message: "Synthetic usage unavailable" } });
  if (method === "skills/list") return respond({ data: [] });
  if (method === "thread/goal/get") {
    trace("synthetic/goal-read", { status: goalUnread() ? "unavailable" : "answered" });
    if (goalUnread())
      return write({ id, error: { code: -32000, message: "Synthetic goal unavailable" } });
    const goal = thread?.syntheticGoal ?? null;
    // Someone else changes the goal while Codex answers this read.
    if (goal && options["--goal-change"] === "during-read") {
      setGoal("usageLimited");
      reportGoal();
    }
    return respond({ goal });
  }
  if (method === "thread/goal/set" && thread?.syntheticGoal) {
    setGoal(params.status);
    if (options["--goal-reply"] === "after-limit") {
      const goal = { ...thread.syntheticGoal };
      reportGoal();
      finish("completed");
      setTimeout(() => respond({ goal }), 250);
      return;
    }
    respond({ goal: thread.syntheticGoal });
    reportGoal();
    setTimeout(continueGoal, 5);
    return;
  }
  if (method === "model/list")
    return respond({
      data: [
        {
          id: model,
          model,
          displayName: "Synthetic Codex",
          description: "No inference",
          hidden: false,
          isDefault: true,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: ["low", "medium", "high"].map((reasoningEffort) => ({
            reasoningEffort,
            description: "Synthetic",
          })),
          serviceTiers: [
            { id: "priority", name: "Synthetic priority", description: "No inference" },
          ],
        },
      ],
      nextCursor: null,
    });
  if (method === "thread/start") {
    if (active) throw new Error("Turn already active");
    thread = {
      synthetic: true,
      id: NodeCrypto.randomUUID(),
      sessionId: null,
      createdAt: 1,
      updatedAt: 1,
      cwd: typeof params.cwd === "string" && NodePath.isAbsolute(params.cwd) ? params.cwd : root,
      cliVersion: version,
      source: "cli",
      modelProvider: "openai",
      preview: "",
      ephemeral: false,
      projectId: null,
      status: { type: "idle" },
      turns: [],
    };
    if (!takeWriter(thread.id)) throw new Error("New synthetic conversation already owned");
    thread.sessionId = thread.id;
    persist();
    trace(method);
    return respond(threadResult());
  }
  if (method === "thread/read") {
    const snapshot = load(params.threadId);
    trace(method, { nativeThreadId: snapshot.id });
    return respond({ thread: { ...snapshot, historyMode: "paginated" } });
  }
  if (method === "thread/turns/list") {
    const snapshot = load(params.threadId);
    return respond({ data: snapshot.turns.toReversed().slice(0, params.limit), nextCursor: null });
  }
  if (method === "thread/revert") {
    if (active || thread?.id !== params.threadId) throw new Error("Invalid synthetic revert");
    const index = thread.turns.findIndex(({ id }) => id === params.beforeTurnId);
    if (index < 0) throw new Error("Unknown synthetic revert target");
    thread.turns.splice(index);
    persist();
    return respond({ thread });
  }
  if (method === "thread/resume") {
    trace("synthetic/resume-request", {
      nativeThreadId: params.threadId,
      historyOverride: params.history != null,
    });
    if (active) throw new Error("Turn already active");
    const resumed = load(params.threadId);
    if (resumed.syntheticArchived) {
      return write({ id, error: { code: -32600, message: `session ${resumed.id} is archived` } });
    }
    if (!takeWriter(resumed.id)) {
      trace("synthetic/writer-refused", { nativeThreadId: resumed.id });
      return write({
        id,
        error: {
          code: -32600,
          message: "Thread already has an active writer in another Codex process",
        },
      });
    }
    thread = resumed;
    trace(method);
    respond(threadResult());
    reportGoal();
    return;
  }
  if (method === "turn/start") {
    if (!thread || params.threadId !== thread.id || active || thread.turns.length >= 64)
      throw new Error("Invalid synthetic turn state");
    const input = params.input;
    if (
      !Array.isArray(input) ||
      input.length !== 1 ||
      input[0]?.type !== "text" ||
      currentInputMarker(input[0].text) === null
    )
      throw new Error("Require synthetic input marker");
    const selection = (value) => (safeToken(value) ? value : null);
    active = {
      id: NodeCrypto.randomUUID(),
      items: [
        {
          type: "userMessage",
          id: NodeCrypto.randomUUID(),
          content: [{ type: "text", text: input[0].text, text_elements: [] }],
        },
      ],
      status: "inProgress",
      error: null,
      startedAt: Math.floor(Date.now() / 1000),
      completedAt: null,
      durationMs: null,
    };
    thread.turns.push(active);
    thread.status = { type: "active", activeFlags: [] };
    persist();
    trace(method, {
      model: selection(params.model),
      effort: selection(params.effort),
      serviceTier: selection(params.serviceTier),
      inputMarker: currentInputMarker(input[0].text),
      recoveredContext: input[0].text.startsWith("Context handoff ("),
      textLength: input[0].text.length,
    });
    // The agent took on a goal in its first turn.
    if (options["--goal"] && !thread.syntheticGoal) {
      setGoal("active");
      reportGoal();
    }
    if (mode === "auto-lost") process.exit(1);
    if (mode === "auto-post")
      return write({ id, error: { code: -32001, message: "synthetic-private-post-send" } });
    // Someone else changes the stopped goal just as the continued turn starts, and Codex has not
    // reported it yet.
    const change = options["--goal-change"];
    if (change && change !== "during-read" && thread.syntheticGoal) {
      if (change === "replaced")
        setGoal("usageLimited", { createdAt: 2, objective: "SYNTHETIC_OTHER_GOAL" });
      else if (change === "edited") setGoal("usageLimited");
      else setGoal(change);
    }
    respond({ turn: active });
    notify("turn/started", { threadId: thread.id, turn: active });
    if (delayedRead) {
      trace("synthetic/late-read");
      delayedRead();
      delayedRead = undefined;
    }
    // Like a real model request, a goal thread's turn outlasts the recording of its start.
    const turnMs = thread.syntheticGoal ? 500 : 0;
    if (options["--hold"] || currentInputMarker(input[0].text) === options["--hold-marker"]) {
      trace("synthetic/held");
      timer = setTimeout(fail, options["--steer"]?.startsWith("timeout-") ? 60000 : 30000);
      release();
    } else
      timer = setTimeout(() => {
        try {
          finish("completed");
        } catch {
          fail();
        }
      }, turnMs);
    return;
  }
  if (method === "thread/loaded/list")
    return respond({
      data: [...ownedLocks, ...(options["--shared-producer"] ? ["synthetic-sibling"] : [])],
      nextCursor: null,
    });
  if (method === "thread/backgroundTerminals/list") return respond({ data: [], nextCursor: null });
  if (method === "thread/archive" && options["--archive"]) {
    if (!ownedLocks.has(params.threadId)) throw new Error("Unknown synthetic thread");
    const archived = load(params.threadId);
    save(`thread-${archived.id}.json`, { ...archived, syntheticArchived: true });
    releaseWriter(params.threadId);
    trace("synthetic/archived", { nativeThreadId: params.threadId });
    respond({});
    notify("thread/archived", { threadId: params.threadId });
    return;
  }
  if (method === "thread/unarchive") {
    const archived = load(params.threadId);
    if (archived.syntheticArchived) {
      const unarchived = { ...archived, syntheticArchived: false };
      save(`thread-${archived.id}.json`, unarchived);
      trace("synthetic/unarchived", { nativeThreadId: archived.id });
      return respond({ thread: unarchived });
    }
  }
  if (method === "thread/unsubscribe") {
    trace(method, { nativeThreadId: params.threadId });
    if (rejectUnsubscribe) {
      rejectUnsubscribe = false;
      return write({ id, error: { code: -32600, message: "Synthetic pre-application rejection" } });
    }
    if (!ownedLocks.has(params.threadId)) return respond({ status: "notLoaded" });
    trace("synthetic/unsubscribe", { nativeThreadId: params.threadId });
    respond({ status: "unsubscribed" });
    closing = params.threadId;
    if (options["--defer-close"]) closeTimer = setTimeout(fail, 60000);
    closeThread();
    return;
  }
  if (method === "turn/steer") {
    trace(method, { inputMarker: currentInputMarker(params.input?.[0]?.text) });
    // Codex's own refusal when the turn is already over.
    const refusal = { id, error: { code: -32600, message: "no active turn to steer" } };
    const refuse = () => write(refusal);
    if (!active || params.threadId !== thread.id) return refuse();
    if (options["--steer"] === "refuse") return refuse();
    // Codex records a message it reads as an item of the running turn, with the sender's id.
    const record = () => {
      const item = {
        type: "userMessage",
        id: NodeCrypto.randomUUID(),
        clientId: params.clientUserMessageId,
        content: params.input,
      };
      active.items.push(item);
      persist();
      trace("synthetic/steer-read", { inputMarker: currentInputMarker(params.input?.[0]?.text) });
      const scope = { threadId: thread.id, turnId: active.id, item };
      return () => {
        notify("item/started", { startedAtMs: Date.now(), ...scope });
        notify("item/completed", { completedAtMs: Date.now(), ...scope });
      };
    };
    const read = () => record()();
    if (options["--steer"] === "mixed") {
      if (currentInputMarker(params.input[0].text) === "SYNTHETIC_READ_BATCH") read();
      return respond({ turnId: active.id });
    }
    if (sparseInterrupt) {
      if (options["--steer"] !== "sparse-unreported") {
        // The interrupt omits the read. Its item arrives separately.
        delayedRead = record();
        active.items.pop();
      }
      if (options["--steer"] === "sparse-refuse") return refuse();
      if (options["--steer"] === "sparse-late-refuse") {
        delayedSteer = refusal;
        return;
      }
      return respond({ turnId: active.id });
    }
    if (options["--steer"]?.startsWith("timeout-")) {
      delayedSteer = { id, result: { turnId: active.id } };
      if (options["--steer"] === "timeout-unreported") return;
      const report = record();
      if (options["--steer"] === "timeout-before") delayedRead = report;
      if (options["--steer"] === "timeout-late" || options["--steer"] === "timeout-after") {
        // The interrupted terminal is sparse. Send the original item once the replacement starts.
        active.items.pop();
        delayedRead = report;
      }
      return;
    }
    // The turn's closing items are the first report of the read; its own item follows the end.
    if (options["--steer"] === "record-refuse-end" || options["--steer"] === "record-end-refuse") {
      const reportLate = record();
      if (options["--steer"] === "record-refuse-end") refuse();
      finish("completed");
      if (options["--steer"] === "record-end-refuse") refuse();
      return reportLate();
    }
    // Codex dies having read the steer, before anything says so.
    if (options["--steer"] === "record-refuse-exit") {
      record();
      refuse();
      return fail();
    }
    if (options["--steer"] === "record-refuse") {
      record();
      return refuse();
    }
    // An error that does not say whether Codex took the message.
    if (options["--steer"] === "end-then-error") {
      finish("completed");
      delayedSteer = { id, error: { code: -32000, message: "Synthetic lost response" } };
      return;
    }
    if (options["--steer"] === "error" || options["--steer"] === "error-then-read") {
      write({ id, error: { code: -32000, message: "Synthetic server error" } });
      return options["--steer"] === "error" ? undefined : read();
    }
    if (options["--steer"] === "read-then-refuse") {
      read();
      return refuse();
    }
    if (options["--steer"] === "refuse-then-read") {
      refuse();
      return read();
    }
    if (options["--steer"] === "refuse-then-end") {
      refuse();
      return finish("completed");
    }
    if (options["--steer"] === "end-then-refuse") {
      finish("completed");
      return refuse();
    }
    if (options["--steer"]) throw new Error("Unsupported synthetic steer answer");
    // Accepted, and never read before the turn ends.
    return respond({ turnId: active.id });
  }
  if (method === "turn/interrupt") {
    if (!active || params.threadId !== thread.id || params.turnId !== active.id)
      throw new Error("No matching synthetic active turn");
    trace(method);
    respond({});
    finish("interrupted");
    if (options["--steer"] === "sparse-before-start" && delayedRead) {
      trace("synthetic/late-read");
      delayedRead();
      delayedRead = undefined;
    }
    if (options["--steer"] === "timeout-after" && delayedSteer) {
      trace("synthetic/late-ack");
      write(delayedSteer);
      delayedSteer = undefined;
    }
    return;
  }
  write({ id, error: { code: -32601, message: "Unsupported synthetic method" } });
};
const lines = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    write({ id: null, error: { code: -32700, message: "Invalid JSON" } });
    return;
  }
  try {
    handle(message);
  } catch (error) {
    trace("synthetic/request-rejected", {
      requestMethod: typeof message?.method === "string" ? message.method.slice(0, 80) : null,
      rejectionReason: error instanceof Error ? error.message.slice(0, 200) : "Unknown rejection",
      inputCount: Array.isArray(message?.params?.input) ? message.params.input.length : null,
      textLength:
        typeof message?.params?.input?.[0]?.text === "string"
          ? message.params.input[0].text.length
          : null,
    });
    write({
      id: message?.id ?? null,
      error: { code: -32602, message: "Invalid synthetic request or state" },
    });
  }
});
let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  clearTimeout(timer);
  clearTimeout(closeTimer);
  clearInterval(markerTimer);
  for (const id of ownedLocks) releaseWriter(id);
  trace("synthetic/exit");
};
lines.on("close", () => {
  cleanup();
  process.stdin.destroy();
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(0);
});
process.on("SIGINT", () => {
  cleanup();
  process.exit(0);
});
