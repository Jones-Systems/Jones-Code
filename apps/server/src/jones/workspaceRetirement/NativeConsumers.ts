// oxlint-disable effecttsgo/node-builtin-import -- Target-local read-only service manager metadata; raw argv/definitions are transient and never logged or persisted.
import * as NodeChildProcess from "node:child_process";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { dependsOnCheckout, inside, nativePlatform, subprocessTimeout } from "./Filesystem.ts";
import type { Probe } from "./ConsumerProbe.ts";

export interface ServiceIO {
  // Epoch milliseconds; defaults to the server clock.
  now?: () => number;
  uid: () => number | undefined;
  command: (file: string, args: string[], remainingMs: number) => Promise<string>;
}
const LAUNCHD_SERVICE_NOT_FOUND = 113;
const nativeIO: ServiceIO = {
  // Native service domains belong to the real server UID, never an injected client platform.
  uid: () => process.getuid?.(),
  command: (file, args, remainingMs) =>
    new Promise((resolve, reject) =>
      NodeChildProcess.execFile(
        file,
        args,
        {
          timeout: subprocessTimeout(remainingMs, 1500),
          maxBuffer: 2 * 1024 * 1024,
          encoding: "utf8",
        },
        (error, out) => {
          if (!error) {
            resolve(out);
            return;
          }
          reject(
            Object.assign(new Error("native_service_manager_readback_unavailable"), {
              code: error.code,
              killed: error.killed,
              signal: error.signal,
            }),
          );
        },
      ),
    ),
};
function uses(text: string, target: string) {
  return text.split(/[\s\0"'{};=]+/).some((p) => inside(p, target));
}
function launchdReadFailure(cause: unknown) {
  const error = cause as NodeChildProcess.ExecFileException | undefined;
  if (error?.killed || error?.signal) return new Error("launchd_readback_terminated");
  return new Error(
    typeof error?.code === "number"
      ? `launchd_readback_exit_${error.code}`
      : "native_service_manager_readback_unavailable",
  );
}
function launchdServices(text: string) {
  const start = text.indexOf("services = {");
  if (start < 0) throw new Error("launchd_loaded_services_projection_missing");
  const end = text.indexOf("\n\t}", start);
  if (end < 0) throw new Error("launchd_loaded_services_projection_incomplete");
  return text
    .slice(start + "services = {".length, end)
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const fields = line.trim().split(/\s+/),
        label = fields.at(-1)!;
      if (fields.length < 3 || !/^[A-Za-z0-9_.-]+$/.test(label))
        throw new Error("launchd_loaded_services_projection_malformed");
      return label;
    });
}
function launchdPaths(text: string) {
  const selected: string[] = [];
  let argumentsBlock = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (/^arguments = \{$/.test(trimmed)) {
      argumentsBlock = true;
      continue;
    }
    if (argumentsBlock) {
      if (trimmed === "}") argumentsBlock = false;
      else selected.push(trimmed);
      continue;
    }
    if (/^(program|working directory|path) = /.test(trimmed))
      selected.push(trimmed.slice(trimmed.indexOf(" = ") + 3));
  }
  // Environment blocks are deliberately excluded. No raw definition survives this call.
  if (argumentsBlock) throw new Error("launchd_service_projection_incomplete");
  return selected.join("\n");
}
const SYSTEMD_BATCH_SIZE = 50;
const definitionFields = ["WorkingDirectory", "RootDirectory", "ExecStart", "FragmentPath"];
const systemdFields = ["Id", "LoadState", ...definitionFields];
function isLoadedSystemdService(projection: string, unit: string, loadState: string | undefined) {
  const fields = new Map<string, string>();
  for (const line of projection.split("\n")) {
    const separator = line.indexOf("=");
    const key = line.slice(0, separator);
    if (separator < 1 || !systemdFields.includes(key) || fields.has(key))
      throw new Error("native_service_projection_malformed");
    fields.set(key, line.slice(separator + 1));
  }
  if (fields.get("Id") !== unit || !fields.has("LoadState"))
    throw new Error("native_service_projection_malformed");
  if (fields.get("LoadState") !== loadState) throw new Error("native_service_load_state_changed");
  // systemd omits ExecStart entirely for a missing unit with no command.
  if (loadState === "not-found" && !fields.has("ExecStart")) fields.set("ExecStart", "");
  if (fields.size !== systemdFields.length) throw new Error("native_service_projection_malformed");
  if (loadState === "not-found" && definitionFields.every((key) => fields.get(key) === ""))
    return false;
  if (loadState !== "loaded") throw new Error("native_service_load_state_unavailable");
  return true;
}
type ServiceCapture = {
  observedAt: number;
  // Bounded projections only: argv, program, working directory and unit paths, never environment.
  projections: readonly string[];
} & ({ ok: true } | { ok: false; count: number; reason: string });
async function captureServices(
  platform: NodeJS.Platform,
  io: ServiceIO,
  observedAt: number,
): Promise<ServiceCapture> {
  const started = performance.now(),
    projections: string[] = [];
  let count = 0;
  let launchdPhase: string | undefined;
  const remainingBudget = () => {
    const remaining = 5000 - (performance.now() - started);
    if (remaining <= 0) throw new Error("native_service_probe_budget_exceeded");
    return remaining;
  };
  const run = (file: string, args: string[]) => io.command(file, args, remainingBudget());
  try {
    if (platform === "linux") {
      const units = (
        await run("systemctl", [
          "--user",
          "list-units",
          "--all",
          "--type=service",
          "--plain",
          "--no-legend",
          "--no-pager",
        ])
      )
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [unit, loadState] = line.trim().split(/\s+/);
          return { unit: unit!, loadState };
        });
      if (
        units.length > 2000 ||
        units.some(({ unit }) => !unit.endsWith(".service") || !/^[A-Za-z0-9_.@\\:-]+$/.test(unit))
      )
        throw new Error("native_service_unit_bound_or_identity");
      for (let start = 0; start < units.length; start += SYSTEMD_BATCH_SIZE) {
        const batch = units.slice(start, start + SYSTEMD_BATCH_SIZE);
        // No Environment or arbitrary unit content is requested.
        const output = await run("systemctl", [
          "--user",
          "show",
          "--no-pager",
          "--property=" + systemdFields.join(","),
          "--",
          ...batch.map(({ unit }) => unit),
        ]);
        if (!output.endsWith("\n")) throw new Error("native_service_projection_malformed");
        const blocks = output.slice(0, -1).split("\n\n");
        for (const [index, { unit, loadState }] of batch.entries()) {
          const projection = blocks[index];
          if (projection === undefined) throw new Error("native_service_projection_malformed");
          if (isLoadedSystemdService(projection, unit, loadState)) projections.push(projection);
          count++;
        }
        if (blocks.length !== batch.length) throw new Error("native_service_projection_malformed");
      }
    } else if (platform === "darwin") {
      const uid = io.uid();
      if (uid === undefined) throw new Error("native_service_uid_unavailable");
      const readLaunchd = async (target: string, remaining: number) =>
        io.command("/bin/launchctl", ["print", target], remaining);
      let listed = 0;
      for (const kind of ["user", "gui"]) {
        const domain = `${kind}/${uid}`;
        let previous: Map<string, string> | undefined;
        for (let refreshes = 0; refreshes <= 2; refreshes++) {
          launchdPhase = `launchd_${kind}_${previous ? "refresh_listing" : "initial_listing"}`;
          const labels = launchdServices(
            await readLaunchd(domain, remainingBudget()).catch((cause: unknown) => {
              throw launchdReadFailure(cause);
            }),
          );
          remainingBudget();
          if (new Set(labels).size !== labels.length)
            throw new Error("launchd_loaded_services_projection_malformed");
          if (previous) {
            // Only successful reads from the immediately preceding pass can prove survival.
            for (const label of labels) {
              if (!previous.has(label)) throw new Error("launchd_service_inventory_changed");
            }
          } else {
            listed += labels.length;
            if (listed > 2000) throw new Error("native_service_unit_bound_exceeded");
          }
          launchdPhase = `launchd_${kind}_${previous ? "survivor_read" : "service_read"}`;
          const inspected = new Map<string, string>();
          let missing = false;
          let changed = false;
          for (const label of labels) {
            const remaining = remainingBudget();
            let output: string;
            try {
              output = await readLaunchd(`${domain}/${label}`, remaining);
            } catch (cause) {
              const error = cause as NodeChildProcess.ExecFileException | undefined;
              if (error?.code !== LAUNCHD_SERVICE_NOT_FOUND || error.killed || error.signal)
                throw launchdReadFailure(cause);
              missing = true;
              continue;
            }
            const projection = launchdPaths(output);
            if (!previous || projection !== previous.get(label)) {
              // Retain evidence from vanished services and from a changed definition.
              projections.push(projection);
              if (previous) changed = true;
            }
            inspected.set(label, projection);
            count++;
          }
          remainingBudget();
          if (changed) throw new Error("launchd_service_definition_changed");
          if (!missing) break;
          if (refreshes === 2) throw new Error("launchd_service_refresh_limit");
          previous = inspected;
        }
      }
    } else throw new Error("native_service_manager_unsupported");
    return { ok: true, observedAt, projections };
  } catch (cause) {
    const reason =
      cause instanceof Error ? cause.message : "native_service_manager_observation_unavailable";
    return {
      ok: false,
      observedAt,
      projections,
      count,
      reason: launchdPhase ? `${launchdPhase}: ${reason}` : reason,
    };
  }
}
function projectServices(target: string, capture: ServiceCapture): Probe {
  const paths = capture.projections.some((projection) => uses(projection, target)) ? [target] : [];
  if (capture.ok)
    return {
      observedAt: capture.observedAt,
      status: "complete",
      paths,
      limits: [
        "same-user loaded service domains only; other-user/root and remote services excluded",
      ],
    };
  return {
    observedAt: capture.observedAt,
    status: capture.count ? "partial" : "unavailable",
    paths,
    limits: [
      capture.reason,
      "Re-observe this target's same-user loaded service definitions through its owning service manager; do not stop or rewrite services.",
    ],
  };
}

// The serialized argv[] field has no reliable argument boundaries. A space
// can separate words in a symlink name or start the next option. Check every
// plausible absolute path up to each boundary, or hold on excessive ambiguity.
function appendCommandPaths(line: string, paths: string[]) {
  if (line.length > 65536) throw new Error("bound_exceeded");
  let remaining = 512;
  // Even " ; " can be literal filename text. Enumerate across possible field
  // separators as well as up to them, retaining the original spelling.
  for (const start of line.matchAll(/(?:^|[\s\0"'{};=:])\//gu)) {
    const tail = line.slice(start.index + start[0].length - 1);
    for (const end of tail.matchAll(/[\s\0"'{};=:]|$/gu)) {
      if (--remaining < 0) throw new Error("bound_exceeded");
      paths.push(tail.slice(0, end.index));
    }
  }
}

// Keep the ordinary cached projection textual. Exact retirement checks the
// current dependencies of the same projected fields, including links which
// traverse a deletion root and resolve back outside it.
async function exactServices(
  target: string,
  admin: string,
  platform: NodeJS.Platform,
  capture: ServiceCapture,
) {
  const probe = projectServices(target, capture);
  if (probe.paths.length || !capture.ok) return probe;
  const seen = new Set<string>();
  const deadline = performance.now() + 5000;
  try {
    for (const projection of capture.projections) {
      if (!projection.trim() || projection.includes("\ufffd"))
        throw new Error("incomplete_projection");
      for (const line of projection.split("\n")) {
        // Directory and unit paths (and launchd's individual arguments)
        // can contain spaces. ExecStart also carries serialized argv entries.
        const field =
          platform === "linux"
            ? /^(WorkingDirectory|RootDirectory|FragmentPath)=(.*)$/u.exec(line)
            : null;
        const value = field ? field[2]! : line;
        if (field && value && !value.startsWith("/")) throw new Error("unresolved_path");
        const paths = field ? [value] : [value, ...value.split(/[\s\0"'{};=]+/u)];
        if (platform === "linux" && line.startsWith("ExecStart=")) {
          appendCommandPaths(line, paths);
          // Also check the trimmed program spelling and reject relative programs.
          for (const match of line.matchAll(/(?:^|[\s{;])path=([^;{}]*)/gu)) {
            const program = match[1]!.trim();
            if (!program.startsWith("/")) throw new Error("unresolved_path");
            paths.push(program);
          }
        } else if (platform === "darwin" && value.includes("=/")) {
          paths.push(value.slice(value.indexOf("=/") + 1));
        }
        for (const path of paths) {
          if (!path.startsWith("/") || seen.has(path)) continue;
          if (seen.size >= 10000 || performance.now() > deadline || path.includes("\\"))
            throw new Error("unresolved_path");
          seen.add(path);
          if (await dependsOnCheckout(path, [target, admin])) return { ...probe, paths: [target] };
        }
      }
    }
    if (performance.now() > deadline) throw new Error("bound_exceeded");
    return probe;
  } catch {
    return {
      ...probe,
      status: "partial" as const,
      limits: [...probe.limits, "service_path_unresolved"],
    };
  }
}

const epochNow = () => DateTime.toEpochMillis(DateTime.nowUnsafe());
export async function nativeServices(
  target: string,
  platform: NodeJS.Platform = nativePlatform,
  io: ServiceIO = nativeIO,
  admin?: string,
): Promise<Probe> {
  const capture = await captureServices(platform, io, (io.now ?? epochNow)());
  return admin === undefined
    ? projectServices(target, capture)
    : exactServices(target, admin, platform, capture);
}
export const SERVICE_PROJECTION_REUSE_MS = 30000;
// One service-manager capture serves every target for a bounded window. observedAt stays the
// capture time, so the consumer decision's staleness rule still judges the reused evidence.
// Failed captures are never reused.
export function cachedNativeServices(
  platform: NodeJS.Platform = nativePlatform,
  io: ServiceIO = nativeIO,
) {
  const now = io.now ?? epochNow;
  let cached: Promise<ServiceCapture> | undefined;
  let capturedAt = Number.NaN;
  return async (target: string): Promise<Probe> => {
    const at = now(),
      age = at - capturedAt;
    if (cached === undefined || !(age >= 0 && age < SERVICE_PROJECTION_REUSE_MS)) {
      const capture = captureServices(platform, io, at);
      cached = capture;
      capturedAt = at;
      void capture.then((result) => {
        if (!result.ok && cached === capture) cached = undefined;
      });
    }
    return projectServices(target, await cached);
  };
}
export const sharedNativeServices = cachedNativeServices();

export const nativeWorkloads = Effect.fn("WorkspaceRetirement.nativeWorkloads")(function* (
  sql: SqlClient.SqlClient,
  worktree: string,
  admin?: string,
) {
  const roots = admin === undefined ? [worktree] : [worktree, admin];
  // Read identifiers/status/bindings only: no prompts, transcript or task payload is loaded.
  // Bound the number of distinct bindings to resolve. A truncated inventory
  // or an unreadable alias cannot establish that the checkout is unused.
  const runs = yield* sql<{ path: string | null }>`
    SELECT DISTINCT json_extract(t.payload_json,'$.worktreePath') AS path
    FROM orchestration_v2_projection_runs r JOIN orchestration_v2_projection_threads t ON t.thread_id=r.thread_id
    WHERE r.status NOT IN ('completed','failed','interrupted','cancelled','rolled_back') LIMIT 201`;
  const tasks = yield* sql<{ path: string | null; thread_path: string | null }>`
    SELECT DISTINCT json_extract(s.workspace_strategy_json,'$.worktreePath') AS path,
      json_extract(t.payload_json,'$.worktreePath') AS thread_path
    FROM scheduled_tasks s LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id=s.thread_id
    WHERE s.enabled=1 OR s.last_run_status='running'
      OR EXISTS (SELECT 1 FROM jones_scheduled_webhook_pending_runs p WHERE p.task_id=s.task_id)
    LIMIT 201`;
  // A queued delivery retains its own binding after the schedule changes.
  const pending = yield* sql<{ path: string | null; thread_path: string | null }>`
    SELECT DISTINCT json_extract(p.task_json,'$.workspaceStrategy.worktreePath') AS path,
      json_extract(t.payload_json,'$.worktreePath') AS thread_path
    FROM scheduled_task_webhook_pending p LEFT JOIN orchestration_v2_projection_threads t
      ON t.thread_id=json_extract(p.task_json,'$.threadId')
    WHERE p.state IN ('pending','dispatching','running') LIMIT 201`;
  const paths = new Set([
    ...runs.map((row) => row.path),
    ...tasks.flatMap((task) => [task.path, task.thread_path]),
    ...pending.flatMap((task) => [task.path, task.thread_path]),
  ]);
  let used = false;
  let partial = runs.length > 200 || tasks.length > 200 || pending.length > 200;
  for (const path of paths) {
    if (path === null) continue;
    if (typeof path !== "string") {
      partial = true;
      continue;
    }
    const depends = yield* Effect.promise(() => dependsOnCheckout(path, roots).catch(() => null));
    if (depends === null) partial = true;
    if (depends) {
      used = true;
      break;
    }
  }
  return {
    observedAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
    status: partial ? ("partial" as const) : ("complete" as const),
    paths: used ? [worktree] : [],
    limits: [
      "Jones-owned bound runs, queued turns, schedules and pending webhook deliveries; native processes and services are observed separately",
    ],
  } satisfies Probe;
});
