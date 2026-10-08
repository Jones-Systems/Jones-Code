// Diagnostic derivative only: fixed tokens survive late stream attachment.
// This task-owned journal is capped and contains no arguments, values, or errors.
import * as NodeFS from "node:fs";
import * as NodeTimers from "node:timers";

const path = "/artifacts/native-boundary-markers.txt";
let enabled = false;
let count = 1;
try {
  NodeFS.writeFileSync(path, "INSTALLED\n", { flag: "wx", mode: 0o600 });
  enabled = true;
} catch {
  // An absent INSTALLED marker invalidates this diagnostic; application behavior continues.
}

export const mark = (token: string): void => {
  if (!enabled || count >= 64 || token.length > 60) return;
  count += 1;
  try {
    NodeFS.appendFileSync(path, `${token}\n`);
  } catch {
    enabled = false;
  }
};

export const observe = <T>(
  name: "METRICS" | "IDLE_TIME" | "IDLE_STATE" | "BATTERY",
  call: () => T,
): T => {
  mark(`${name}_ENTER`);
  try {
    const result = call();
    mark(`${name}_RETURN`);
    return result;
  } catch (error) {
    mark(`${name}_THROW`);
    throw error;
  }
};

export const bindBackendChild = (pid: number, httpBaseUrl: string): void => {
  try {
    if (!Number.isSafeInteger(pid) || pid <= 0) return;
    const url = new URL(httpBaseUrl);
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    )
      return;
    const port = Number(url.port);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return;
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    if (stat.length > 4096) return;
    const fields = stat
      .slice(stat.lastIndexOf(")") + 2)
      .trim()
      .split(/\s+/);
    const ppid = Number(fields[1]);
    const startTicks = fields[19];
    if (ppid !== process.pid || !/^\d+$/.test(startTicks ?? "")) return;
    NodeFS.writeFileSync(
      "/artifacts/backend-child-identity.json",
      JSON.stringify({ schema: "jcue-owned-backend/v1", pid, ppid, startTicks, port }) + "\n",
      { flag: "wx", mode: 0o600 },
    );
  } catch {
    // Missing identity invalidates the child probe; no raw diagnostic error is retained.
  }
};

export const armRawNodeTimer = (): void => {
  NodeTimers.setTimeout(() => mark("RAW_NODE_TIMER_FIRED"), 5000).unref();
  mark("RAW_NODE_TIMER_ARMED");
};
