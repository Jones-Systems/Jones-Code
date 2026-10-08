// Diagnostic derivative only: fixed tokens survive late stream attachment.
// This task-owned journal is capped and contains no arguments, values, or errors.
import * as NodeFS from "node:fs";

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
