import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeWorkerThreads from "node:worker_threads";

// The local server and every SSH server run separate hubs. Only the pose and
// gesture lock belong to the Mac user and simulator, never PID or token records.
export const simulatorDirectory = NodePath.join(NodeOS.homedir(), ".t3", "device", "simulators");

// SQLite's per-file writer lock is released by the OS even on a hub crash. No
// rows are written. Wait briefly for another tap, without stalling video or
// queueing input indefinitely behind a long drag in another viewer.
async function tryGesture(file) {
  const lock = new NodeSqlite.DatabaseSync(file);
  for (let attempt = 0; ; attempt++) {
    try {
      lock.exec("BEGIN IMMEDIATE");
      return lock;
    } catch (error) {
      if (error.errcode !== 5 || attempt >= 20) {
        lock.close();
        if (error.errcode === 5) return null;
        throw error;
      }
      await NodeTimersPromises.setTimeout(10);
    }
  }
}

function guardTouches(session, id) {
  const file = NodePath.join(simulatorDirectory, id + ".lock");
  let active;
  function release() {
    active?.lock.close();
    active = undefined;
  }
  // serve-sim drains input in order and synthesizes end on socket detach.
  // Reject the entire competing gesture, including its moves and synthetic end.
  session.jonesTouch = async (socket, method, phase, ...args) => {
    if (phase === "begin") {
      if (active) return;
      const lock = await tryGesture(file);
      if (!lock) return;
      if (
        session.phase !== "running" ||
        session.detachedHidSockets.has(socket) ||
        session.overloadedHidSockets.has(socket)
      ) {
        lock.close();
        return;
      }
      active = { lock, socket, method };
    }
    if (!active || active.socket !== socket || active.method !== method) return;
    try {
      await session.hid[method](phase, ...args);
    } catch (error) {
      release();
      throw error;
    } finally {
      if (phase === "end") release();
    }
  };
  return release;
}

function rememberSize(session, id) {
  const file = NodePath.join(process.env.SERVE_SIM_STATE_DIR, "size-" + id);
  try {
    const size = NodeFS.readFileSync(file, "utf8");
    if (size === "1280" || size === "0") session.encoderSettings.maxDimension = Number(size);
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("Could not read simulator video size.");
  }
  const update = session.updateStreamSettings.bind(session);
  session.updateStreamSettings = async (patch) => {
    const result = await update(patch);
    if (patch.maxDimension === 0 || patch.maxDimension === 1280) {
      try {
        NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true, mode: 0o700 });
        NodeFS.writeFileSync(file, String(result.maxDimension), { mode: 0o600 });
      } catch {
        console.warn("Could not save simulator video size.");
      }
    }
    return result;
  };
}

function followPose(session, id) {
  const file = NodePath.join(simulatorDirectory, "hinge-" + id + ".json");
  const refresh = () => {
    if (!session.supportsHingeAngle || session.phase !== "running") return;
    // Use serve-sim's own serialized native read and validation. It only
    // accepts a saved pose whose angle still matches CoreSimulator.
    session.hingeControlled = false;
    session.hingeRotated = false;
    void session.hydrateHingeState().catch(() => {});
  };
  // serve-sim asks for hinge state only on foldable devices.
  const hydrate = session.hydrateHingeState.bind(session);
  session.hydrateHingeState = (...args) => {
    session.hydrateHingeState = hydrate;
    NodeFS.watchFile(file, { persistent: false, interval: 500 }, refresh);
    return hydrate(...args);
  };
  return () => NodeFS.unwatchFile(file, refresh);
}

export function install(session) {
  const id = session.udid.toUpperCase();
  if (!/^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(id)) {
    session.jonesTouch = (_socket, method, ...args) => session.hid[method](...args);
    return;
  }
  NodeFS.mkdirSync(simulatorDirectory, { recursive: true, mode: 0o700 });
  rememberSize(session, id);
  const release = guardTouches(session, id);
  const stopFollowing = followPose(session, id);
  const close = session.close.bind(session);
  session.close = () => {
    stopFollowing();
    return close().finally(release);
  };
}

// expo-device-hub 0.26.1 bundles serve-sim without a session extension API.
// Pin the integration to its constructor, hinge path and ordered touch calls
// (J is the input socket, including in detach cleanup). Never edit an install.
function adapt(url, result) {
  if (!url.endsWith("/expo-device-hub/vendor/serve-sim/dist/middleware.js")) return result;
  let source = Buffer.from(result.source).toString();
  function replace(marker, replacement) {
    if (source.split(marker).length !== 2) throw Error("Unsupported serve-sim session layout");
    source = source.replaceAll(marker, () => replacement);
  }
  replace(
    "this.capture=new y5($,this.encoderSettings)",
    "jonesInstall(this),this.capture=new y5($,this.encoderSettings)",
  );
  replace("Oq(B$(),`hinge-", "Oq(jonesSimulatorDirectory,`hinge-");
  for (const [method, active] of [
    ["touch", "activeTouches"],
    ["multiTouch", "activeMultiTouches"],
  ]) {
    replace(`this.hid.${method}(K.type,`, `this.jonesTouch(J,"${method}",K.type,`);
    replace(
      `this.${active}.set(J,()=>this.hid.${method}("end",`,
      `this.${active}.set(J,()=>this.jonesTouch(J,"${method}","end",`,
    );
  }
  const bindings = `import { install as jonesInstall, simulatorDirectory as jonesSimulatorDirectory } from ${JSON.stringify(import.meta.url)};`;
  return { ...result, source: bindings + source };
}

// Node 22.12 through 22.14 have only the asynchronous loader API.
export async function load(url, context, next) {
  return adapt(url, await next(url, context));
}
if (NodeWorkerThreads.isMainThread) {
  if (NodeModule.registerHooks)
    NodeModule.registerHooks({ load: (url, context, next) => adapt(url, next(url, context)) });
  else NodeModule.register(import.meta.url);
}
