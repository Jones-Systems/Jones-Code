// @effect-diagnostics nodeBuiltinImport:off -- Target-local read-only service manager metadata; raw argv/definitions are transient and never logged or persisted.
import * as NodeChildProcess from "node:child_process";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { inside, nativePlatform, subprocessTimeout } from "./Filesystem.ts";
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
          let reason = "native_service_manager_readback_unavailable";
          if (file === "/bin/launchctl") {
            if (error.killed || error.signal) reason = "launchd_readback_terminated";
            else if (typeof error.code === "number") reason = `launchd_readback_exit_${error.code}`;
          }
          reject(
            Object.assign(new Error(reason), {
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
      for (const { unit, loadState } of units) {
        // No Environment or arbitrary unit content is requested.
        const projection = await run("systemctl", [
          "--user",
          "show",
          unit,
          "--no-pager",
          "--property=Id,LoadState,WorkingDirectory,RootDirectory,ExecStart,FragmentPath",
        ]);
        const fields = new Map<string, string>();
        for (const line of projection.replace(/\n$/, "").split("\n")) {
          const separator = line.indexOf("=");
          const key = line.slice(0, separator);
          if (separator < 1 || fields.has(key))
            throw new Error("native_service_projection_malformed");
          fields.set(key, line.slice(separator + 1));
        }
        const definitionFields = ["WorkingDirectory", "RootDirectory", "ExecStart", "FragmentPath"];
        if (
          fields.size !== definitionFields.length + 2 ||
          fields.get("Id") !== unit ||
          definitionFields.some((key) => !fields.has(key))
        )
          throw new Error("native_service_projection_malformed");
        if (fields.get("LoadState") !== loadState)
          throw new Error("native_service_load_state_changed");
        if (loadState === "not-found" && definitionFields.every((key) => fields.get(key) === "")) {
          count++;
          continue;
        }
        if (loadState !== "loaded") throw new Error("native_service_load_state_unavailable");
        projections.push(projection);
        count++;
      }
    } else if (platform === "darwin") {
      const uid = io.uid();
      if (uid === undefined) throw new Error("native_service_uid_unavailable");
      for (const domain of [`user/${uid}`, `gui/${uid}`]) {
        const readLabels = async () =>
          launchdServices(await run("/bin/launchctl", ["print", domain]));
        const readService = (label: string) =>
          run("/bin/launchctl", ["print", `${domain}/${label}`]);
        const labels = await readLabels();
        if (count + labels.length > 2000) throw new Error("native_service_unit_bound_exceeded");
        const inspected = new Map<string, string>();
        let missing = false;
        for (const label of labels) {
          let output: string;
          try {
            output = await readService(label);
          } catch (cause) {
            const error = cause as NodeChildProcess.ExecFileException | undefined;
            if (error?.code !== LAUNCHD_SERVICE_NOT_FOUND || error.killed || error.signal)
              throw cause;
            missing = true;
            continue;
          }
          const projection = launchdPaths(output);
          projections.push(projection);
          inspected.set(label, projection);
          count++;
        }
        if (missing) {
          const refreshed = await readLabels();
          if (refreshed.some((label) => !inspected.has(label)))
            throw new Error("launchd_service_inventory_changed");
          // An idle service can be replaced under the same label between listings.
          for (const label of refreshed) {
            const previous = inspected.get(label);
            const current = launchdPaths(await readService(label));
            if (!previous || current !== previous) {
              projections.push(current);
              throw new Error("launchd_service_definition_changed");
            }
          }
          remainingBudget();
        }
      }
    } else throw new Error("native_service_manager_unsupported");
    return { ok: true, observedAt, projections };
  } catch (cause) {
    return {
      ok: false,
      observedAt,
      projections,
      count,
      reason:
        cause instanceof Error ? cause.message : "native_service_manager_observation_unavailable",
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
const epochNow = () => DateTime.toEpochMillis(DateTime.nowUnsafe());
export async function nativeServices(
  target: string,
  platform: NodeJS.Platform = nativePlatform,
  io: ServiceIO = nativeIO,
): Promise<Probe> {
  return projectServices(target, await captureServices(platform, io, (io.now ?? epochNow)()));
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
) {
  // Read identifiers/status/bindings only: no prompts, transcript or task payload is loaded.
  const runs = yield* sql<{
    run_id: string;
  }>`SELECT r.run_id FROM orchestration_v2_projection_runs r JOIN orchestration_v2_projection_threads t ON t.thread_id=r.thread_id WHERE json_extract(t.payload_json,'$.worktreePath')=${worktree} AND r.status NOT IN ('completed','failed','interrupted','cancelled','rolled_back') LIMIT 201`;
  const tasks = yield* sql<{
    task_id: string;
  }>`SELECT s.task_id FROM scheduled_tasks s LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id=s.thread_id WHERE (s.enabled=1 OR s.last_run_status='running' OR EXISTS (SELECT 1 FROM jones_scheduled_webhook_pending_runs p WHERE p.task_id=s.task_id)) AND (json_extract(s.workspace_strategy_json,'$.worktreePath')=${worktree} OR json_extract(t.payload_json,'$.worktreePath')=${worktree}) LIMIT 201`;
  const pending = yield* sql<{
    delivery_id: string;
  }>`SELECT delivery_id FROM scheduled_task_webhook_pending WHERE state IN ('pending','dispatching','running') AND json_extract(task_json,'$.workspaceStrategy.type')='existing_worktree' AND json_extract(task_json,'$.workspaceStrategy.worktreePath')=${worktree} LIMIT 201`;
  return {
    observedAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
    status:
      runs.length > 200 || tasks.length > 200 || pending.length > 200
        ? ("partial" as const)
        : ("complete" as const),
    paths: runs.length || tasks.length || pending.length ? [worktree] : [],
    limits: [
      "Jones-owned bound runs, queued turns, schedules and pending webhook deliveries; native processes and services are observed separately",
    ],
  } satisfies Probe;
});
