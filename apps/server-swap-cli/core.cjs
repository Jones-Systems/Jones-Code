"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const F = require("./files.cjs");
const Native = require("./native.cjs");
const { quote } = require("./transport.cjs");

const RESOLVED = ["committed", "rolled-back"];

function privateDirectory(directory, uid) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(directory);
  F.insist(
    st.isDirectory() &&
      fs.realpathSync(directory) === directory &&
      st.uid === uid &&
      (st.mode & 0o077) === 0,
    "Control directory must be canonical, private, and owned by the operator",
  );
}
function lockPaths(p, lockDirectory = path.join(os.userInfo().homedir, ".server-swap-locks")) {
  const serviceKey = F.sha256(
    `${p.uid}:${p.service.manager}:${p.service.domain || ""}:${p.service.name}`,
  );
  return [
    path.join(p.home, ".server-swap-lock.sqlite"),
    path.join(lockDirectory, `${serviceKey}.sqlite`),
  ].sort();
}
const ownershipPaths = (p) => lockPaths(p).map((file) => `${file}.owner.json`);
function acquireLocks(p, lockDirectory = path.join(os.userInfo().homedir, ".server-swap-locks")) {
  const { DatabaseSync } = require("node:sqlite");
  const databases = [];
  try {
    privateDirectory(lockDirectory, p.uid);
    for (const file of lockPaths(p, lockDirectory)) {
      try {
        const fd = fs.openSync(file, "wx", 0o600);
        fs.closeSync(fd);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      const st = F.regular(file);
      F.insist(
        st.uid === p.uid && (st.mode & 0o077) === 0,
        "Swap lock ownership or permissions differ",
      );
      const db = new DatabaseSync(file);
      databases.push(db);
      db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE;");
    }
  } catch (error) {
    for (const db of databases.reverse()) db.close();
    throw new Error("Exclusive service/state ownership unavailable; no stale locks are removed", {
      cause: error,
    });
  }
  return () => {
    for (const db of databases.reverse()) db.close();
  };
}
const journalPath = (p) => path.join(p.transactionDir, "journal.json");
function journal(p) {
  if (!fs.existsSync(journalPath(p))) return null;
  const state = F.readJson(journalPath(p));
  F.insist(
    state.schema === "server-swap-journal/1" && state.planDigest === p.digest && state.id === p.id,
    "Journal belongs to another exact plan",
  );
  return state;
}
function save(p, state, patch) {
  Object.assign(state, patch, { updatedAt: new Date().toISOString() });
  F.writeJson(journalPath(p), state);
}
function configDigest(p) {
  F.regular(p.service.configPath);
  return F.sha256(fs.readFileSync(p.service.configPath));
}
const runtimeStatePath = (p) => path.join(p.home, "runtime/service-state.json");
const holdsTargetRuntimeState = (p) =>
  Boolean(p.runtimeState) && F.hashFile(runtimeStatePath(p)) === p.runtimeState.target.sha256;
// Any write, replacement or permission change alters this. The device number is left out because it
// can change across a reboot.
const fileIdentities = (files) =>
  files.map((file) => ({
    name: file.name,
    identity: file.absent ? null : file.identity.slice(file.identity.indexOf(":") + 1),
  }));
const backupPath = (p) => path.join(p.transactionDir, "backup");
// The receipt is written last, so a backup without one is incomplete.
const hasBackupReceipt = (p) => fs.existsSync(path.join(backupPath(p), "receipt.json"));
function setAsideIncompleteBackup(p) {
  if (!fs.existsSync(backupPath(p)) || hasBackupReceipt(p)) return;
  fs.renameSync(backupPath(p), `${backupPath(p)}.incomplete-${Date.now()}`);
  F.syncDirectory(p.transactionDir);
}
function nextStep(p, state) {
  if (!state || RESOLVED.includes(state.status)) return undefined;
  const command = (name) => `server-swap ${name} ${quote(p.planPath)}`;
  if (["rollback", "start-source"].includes(state.pending))
    return `Finish bringing the previous server back: ${command("rollback")}`;
  if (state.phase === "committed") return `Check the new server: ${command("reconcile")}`;
  if (state.pending === "start" || state.phase === "target-started")
    return `Check the new server: ${command("reconcile")}. If it is stopped and never changed the data, bring the previous server back: ${command("rollback")}`;
  if (state.phase === "prepared" && !state.pending)
    return `The previous server was not stopped. Retry: ${command("resume")}. Or close this plan: ${command("rollback")}`;
  return `Bring the previous server back: ${command("rollback")}. To continue the swap instead: ${command("reconcile")}, then ${command("resume")}`;
}
function backup(p, files) {
  const directory = backupPath(p);
  fs.mkdirSync(directory, { mode: 0o700 });
  const records = [];
  for (const file of files) {
    if (file.absent) {
      records.push({ name: file.name, absent: true });
      continue;
    }
    const destination = path.join(directory, file.name);
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    fs.copyFileSync(file.path, destination, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(destination, 0o600);
    const fd = fs.openSync(destination, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    F.syncDirectory(path.dirname(destination));
    records.push({ name: file.name, sha256: F.hashFile(destination), mode: file.mode });
  }
  const serviceConfig = F.checked(p.source.config);
  F.atomic(path.join(directory, "original-service-config"), serviceConfig);
  const receipt = {
    schema: "server-swap-backup/1",
    planDigest: p.digest,
    source: p.source,
    configSha256: p.source.config.sha256,
    records,
  };
  F.writeJson(path.join(directory, "receipt.json"), receipt);
  return receipt;
}
function verifyBackup(p, compareCurrent = false, targetRuntimeState = false) {
  const directory = backupPath(p);
  const receipt = F.readJson(path.join(directory, "receipt.json"));
  F.insist(
    receipt.schema === "server-swap-backup/1" &&
      receipt.planDigest === p.digest &&
      receipt.configSha256 === p.source.config.sha256 &&
      F.canonical(receipt.records.map((f) => f.name)) === F.canonical(p.stateFiles),
    "Backup receipt identity mismatch",
  );
  F.checked({
    path: path.join(directory, "original-service-config"),
    sha256: receipt.configSha256,
  });
  for (const record of receipt.records) {
    if (!record.absent)
      F.verifyArtifact({ path: path.join(directory, record.name), sha256: record.sha256 });
    if (compareCurrent) {
      const current = path.join(p.home, record.name);
      if (p.runtimeState && targetRuntimeState && record.name === "runtime/service-state.json")
        F.verifyArtifact({ path: current, sha256: p.runtimeState.target.sha256 });
      else if (record.absent)
        F.insist(!fs.existsSync(current), "Previously absent state appeared after backup");
      else F.verifyArtifact({ path: current, sha256: record.sha256 });
    }
  }
  return receipt;
}
async function replaceConfig(p, service, from, to) {
  F.insist(configDigest(p) === from.sha256, "Original service config changed before replacement");
  if (p.service.elevation === "sudo-noninteractive") {
    await service.installConfig(to);
    F.insist(configDigest(p) === to.sha256, "Elevated service config readback failed");
    return;
  }
  const st = F.regular(p.service.configPath);
  F.insist(
    st.uid === p.uid && st.nlink === 1,
    "Service config must be a single owned regular file",
  );
  F.atomic(p.service.configPath, F.checked(to), st.mode & 0o777);
  F.insist(configDigest(p) === to.sha256, "Service config replacement readback failed");
}
function createEngine(adapters = {}) {
  const native = { ...Native, ...adapters };
  const verifyHost = adapters.verifyHost || F.verifyHost;
  const lock = adapters.acquireLocks || acquireLocks;
  const ownerPaths = adapters.ownershipPaths || ownershipPaths;
  const isOwner = (p, owner) =>
    owner.planDigest === p.digest && owner.id === p.id && owner.transactionDir === p.transactionDir;
  // Claiming writes several files. A plan that holds one of them, and has not tried the stop, may
  // finish its claim over the earlier, resolved owner the others still name.
  const claimInterrupted = (p, state) =>
    state.phase === "prepared" &&
    !state.pending &&
    ownerPaths(p).some((file) => fs.existsSync(file) && isOwner(p, F.readJson(file)));
  function assertOwnership(p, allowResolved = false) {
    for (const file of ownerPaths(p)) {
      if (!fs.existsSync(file)) continue;
      const previous = F.readJson(file);
      F.insist(
        previous.schema === "server-swap-owner/1",
        "Unknown durable service/state owner format",
      );
      const same = isOwner(p, previous);
      const plan = quote(path.join(String(previous.transactionDir), "plan.json"));
      F.insist(
        same || (allowResolved && RESOLVED.includes(previous.status)),
        `Service/state has an unresolved prior transaction: ${previous.id}; reconcile its exact plan first. See its state: server-swap status ${plan}. Bring its previous server back: server-swap rollback ${plan}`,
      );
    }
  }
  function updateOwnership(p, status, allowResolved = false) {
    assertOwnership(p, allowResolved);
    for (const file of ownerPaths(p))
      F.writeJson(file, {
        schema: "server-swap-owner/1",
        id: p.id,
        planDigest: p.digest,
        transactionDir: p.transactionDir,
        planPath: p.planPath,
        status,
        updatedAt: new Date().toISOString(),
      });
  }
  function sourceHasNoPendingUpdate(p) {
    const file = path.join(p.home, "runtime/service-state.json");
    if (fs.existsSync(file)) {
      const state = F.readJson(file);
      F.insist(
        [3, 4].includes(state.protocol) &&
          (state.update === undefined ||
            ["committed", "rolled-back", "failed"].includes(state.update?.status)),
        "Existing native update is pending or unknown",
      );
    }
    F.insist(
      !fs.existsSync(path.join(p.home, "runtime/.restart-pending")),
      "Existing native restart intent must be reconciled first",
    );
  }
  function capacity(p) {
    const files = native.inventory(p);
    const bytes = files
      .filter((file) => !file.absent)
      .reduce((sum, file) => sum + BigInt(fs.statSync(file.path).size), 0n);
    const q = F.verifyQualification(p);
    const additional = q.migrations.requiredAdditionalBytes ?? Number(bytes);
    F.insist(
      Number.isSafeInteger(additional) && additional >= 0,
      "Invalid migration storage reserve",
    );
    let directory = p.stateDir;
    while (!fs.existsSync(directory)) directory = path.dirname(directory);
    const stats = fs.statfsSync(directory, { bigint: true });
    const required = bytes + BigInt(additional) + 1024n * 1024n * 1024n;
    F.insist(
      stats.bavail * stats.bsize >= required,
      "Insufficient backup capacity including migration reserve and 1 GiB headroom",
    );
    const homeStats = fs.statfsSync(p.home, { bigint: true });
    F.insist(
      homeStats.bavail * homeStats.bsize >= BigInt(additional) + 1024n * 1024n * 1024n,
      "Insufficient state-home migration capacity",
    );
    return { stateBytes: String(bytes), requiredBackupFreeBytes: String(required) };
  }
  // Everything the steps after the stop will need, checked while the server still runs.
  async function preflight(p) {
    const room = capacity(p);
    await native.writerProofReady(p);
    return room;
  }
  async function inspect(p) {
    verifyHost(p);
    F.verifyPayload(p.source);
    F.verifyPayload(p.target);
    F.verifyQualification(p);
    F.verifyRuntimeState(p);
    await native.validateConfig(p, p.source);
    await native.validateConfig(p, p.target);
    return native.serviceAdapter(p);
  }
  async function plan(file) {
    const p = F.loadPlan(file);
    const service = await inspect(p);
    sourceHasNoPendingUpdate(p);
    if (p.runtimeState)
      F.verifyArtifact({
        path: path.join(p.home, "runtime/service-state.json"),
        sha256: p.runtimeState.source.sha256,
      });
    F.insist(
      configDigest(p) === p.source.config.sha256,
      "Installed source configuration differs from plan",
    );
    const observation = await service.observe();
    await service.detached(observation);
    const source = await native.runtimeIdentity(p, p.source, service);
    return {
      id: p.id,
      planDigest: p.digest,
      status: "ready",
      bindingDigest: F.bindingDigest(p),
      source,
      capacity: await preflight(p),
      target: { distribution: p.target.distribution, version: p.target.version },
      transactionDir: p.transactionDir,
    };
  }
  async function status(file) {
    const p = F.loadPlan(file);
    verifyHost(p);
    const state = journal(p);
    if (state?.phase === "committed" && state.status === "committed")
      return {
        ...state,
        status: "committed-unverified",
        historicalStatus: "committed",
        verification: "historical",
      };
    if (!state)
      return { id: p.id, planDigest: p.digest, status: "not-started", phase: "not-started" };
    const next = nextStep(p, state);
    const running = state.status === "in-progress" ? "If its worker is no longer running: " : "";
    return next ? { ...state, next: `${running}${next}` } : state;
  }
  async function effect(p, state, name, nextPhase, run) {
    save(p, state, { status: "in-progress", pending: name });
    await run();
    save(p, state, { pending: null, phase: nextPhase });
  }
  async function untilDeadline(p, run) {
    const deadline = Date.now() + p.timeoutMs;
    for (;;) {
      try {
        return await run();
      } catch (error) {
        if (Date.now() >= deadline) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  async function finish(p, state, service) {
    F.insist(configDigest(p) === p.target.config.sha256, "Target service config drifted");
    F.verifyQualification(p);
    const identity = await native.runtimeIdentity(p, p.target, service);
    verifyBackup(p);
    save(p, state, {
      status: "committed",
      phase: "committed",
      pending: null,
      identity,
      verification: "current",
      verifiedAt: new Date().toISOString(),
    });
    updateOwnership(p, "committed");
    return state;
  }
  async function advance(p, state, service) {
    F.insist(!state.pending, "Interrupted effect must be reconciled before resume");
    if (state.status === "committed") return state;
    if (
      state.status === "failed-before-start" &&
      ["prepared", "stopped", "backed-up", "runtime-configured", "configured", "loaded"].includes(
        state.phase,
      )
    )
      save(p, state, { status: "in-progress", error: null });
    F.insist(
      state.status === "in-progress",
      "Terminal or uncertain transaction cannot be replayed",
    );
    if (state.phase === "prepared") {
      await preflight(p);
      sourceHasNoPendingUpdate(p);
      await native.validateConfig(p, p.source);
      await native.validateConfig(p, p.target);
      if (p.runtimeState)
        F.verifyArtifact({
          path: path.join(p.home, "runtime/service-state.json"),
          sha256: p.runtimeState.source.sha256,
        });
      F.insist(configDigest(p) === p.source.config.sha256, "Original config drifted");
      await native.runtimeIdentity(p, p.source, service);
      await service.detached(await service.observe());
      await effect(p, state, "stop", "stopped", async () => {
        await service.stop();
        state.stoppedFiles = fileIdentities(await native.quiescence(p, service));
      });
    }
    if (state.phase === "stopped") {
      const files = await native.quiescence(p, service);
      capacity(p);
      state.stoppedFiles = fileIdentities(files);
      await effect(p, state, "backup", "backed-up", async () => {
        backup(p, files);
        const after = await native.quiescence(p, service);
        F.insist(
          F.canonical(after) === F.canonical(files),
          "State changed while copying stopped SQLite and WAL",
        );
        verifyBackup(p, true);
      });
    }
    if (state.phase === "backed-up" && p.runtimeState) {
      await native.quiescence(p, service);
      verifyBackup(p, true);
      F.verifyRuntimeState(p);
      await effect(p, state, "install-runtime-state", "runtime-configured", () => {
        const file = runtimeStatePath(p);
        F.verifyArtifact({ path: file, sha256: p.runtimeState.source.sha256 });
        F.atomic(file, F.checked(p.runtimeState.target));
        F.verifyArtifact({ path: file, sha256: p.runtimeState.target.sha256 });
      });
    }
    if (state.phase === "backed-up" || state.phase === "runtime-configured") {
      await native.quiescence(p, service);
      verifyBackup(p, true, state.phase === "runtime-configured");
      F.verifyPayload(p.target);
      F.verifyQualification(p);
      await native.validateConfig(p, p.source);
      await native.validateConfig(p, p.target);
      await effect(p, state, "install-config", "configured", () =>
        replaceConfig(p, service, p.source.config, p.target.config),
      );
    }
    if (state.phase === "configured") {
      F.insist(configDigest(p) === p.target.config.sha256, "Target config drifted before reload");
      await native.quiescence(p, service);
      verifyBackup(p, true, Boolean(p.runtimeState));
      await effect(p, state, "reload", "loaded", () => service.reload());
    }
    if (state.phase === "loaded") {
      await native.quiescence(p, service);
      verifyBackup(p, true, Boolean(p.runtimeState));
      F.verifyPayload(p.target);
      F.verifyQualification(p);
      await native.validateConfig(p, p.target);
      F.insist(configDigest(p) === p.target.config.sha256, "Target config drifted before start");
      const observed = await service.observe();
      F.insist(!observed.reloadNeeded, "Manager has not loaded the target config");
      // A durable start intent is the irreversible database compatibility boundary.
      await effect(p, state, "start", "target-started", () => service.start());
    }
    if (state.phase === "target-started") {
      try {
        return await untilDeadline(p, () => finish(p, state, service));
      } catch (error) {
        save(p, state, { status: "recovery-required", pending: null, error: error.message });
      }
    }
    return state;
  }
  function proveUntouched(p, state, files) {
    // Before the stop is recorded, this transaction has written nothing but its own journal.
    if (state.phase === "prepared") return;
    try {
      if (state.phase === "stopped" && state.stoppedFiles)
        F.insist(
          F.canonical(fileIdentities(files)) === F.canonical(state.stoppedFiles),
          "a state file was written or replaced after the server stopped",
        );
      else verifyBackup(p, true, holdsTargetRuntimeState(p));
    } catch (error) {
      throw new Error(
        `Cannot prove the previous server's data is untouched, so nothing was started: ${error.message}`,
        { cause: error },
      );
    }
  }
  // Repeatable from any interruption, its own included. Never stops a server, never copies data
  // back, and starts the previous release only on data proved to be exactly as that release left it.
  async function rollback(p, state, service) {
    F.insist(
      state.phase !== "committed",
      "The new server is committed; going back needs a new, separately qualified plan",
    );
    if ((await service.observe()).stopped) {
      F.verifyPayload(p.source);
      await native.validateConfig(p, p.source);
      const files = await native.quiescence(p, service);
      if (state.phase !== "source-restored") {
        proveUntouched(p, state, files);
        save(p, state, { status: "in-progress", pending: "rollback", error: null });
        if (holdsTargetRuntimeState(p))
          F.atomic(runtimeStatePath(p), F.checked(p.runtimeState.source));
        if (configDigest(p) !== p.source.config.sha256)
          await replaceConfig(p, service, p.target.config, p.source.config);
        await service.reload();
        proveUntouched(p, state, await native.quiescence(p, service));
        // From here the previous server owns its data again, so later attempts expect it to change.
        save(p, state, { phase: "source-restored", pending: "start-source" });
      }
      F.insist(
        configDigest(p) === p.source.config.sha256 && !(await service.observe()).reloadNeeded,
        "Manager has not loaded the previous config",
      );
      await service.start();
    }
    F.insist(
      configDigest(p) === p.source.config.sha256,
      "The service is running with the new config; rollback never stops a server",
    );
    const identity = await untilDeadline(p, () => native.runtimeIdentity(p, p.source, service));
    setAsideIncompleteBackup(p);
    save(p, state, {
      status: "rolled-back",
      phase: "rolled-back",
      pending: null,
      error: null,
      identity,
    });
    updateOwnership(p, "rolled-back");
    return state;
  }
  async function mutate(file, operation) {
    const p = F.loadPlan(file);
    verifyHost(p);
    const release = lock(p);
    let state;
    try {
      privateDirectory(p.controlDir, p.uid);
      privateDirectory(p.transactionDir, p.uid);
      state = journal(p);
      const claiming = state ? claimInterrupted(p, state) : operation === "apply";
      assertOwnership(p, claiming);
      if (state && operation !== "apply") updateOwnership(p, state.status, claiming);
      if (state?.status === "rolled-back" && operation !== "apply") return state;
      // Rollback needs only the previous release, so a damaged target cannot block it.
      const service = operation === "rollback" ? native.serviceAdapter(p) : await inspect(p);
      if (operation === "apply") {
        F.insist(!state, "Transaction already exists; use status, resume, or reconcile");
        F.insist(
          configDigest(p) === p.source.config.sha256,
          "Installed source configuration differs",
        );
        await service.detached(await service.observe());
        const sourceIdentity = await native.runtimeIdentity(p, p.source, service);
        await preflight(p);
        F.atomic(path.join(p.transactionDir, "plan.json"), fs.readFileSync(file));
        state = {
          schema: "server-swap-journal/1",
          id: p.id,
          planDigest: p.digest,
          status: "in-progress",
          phase: "prepared",
          pending: null,
          sourceIdentity,
          createdAt: new Date().toISOString(),
        };
        save(p, state, {});
        updateOwnership(p, "in-progress", true);
      } else F.insist(state, "No transaction exists");
      const result =
        operation === "rollback"
          ? await rollback(p, state, service)
          : operation === "reconcile" || state.phase === "committed"
            ? await reconcileState(p, state, service)
            : await advance(p, state, service);
      const next = nextStep(p, result);
      return next ? { ...result, next } : result;
    } catch (error) {
      if (state?.phase === "committed" && ["resume", "reconcile"].includes(operation)) {
        save(p, state, {
          status: "unknown",
          historicalStatus: "committed",
          verification: "failed",
          error: error.message,
        });
        try {
          updateOwnership(p, "unknown");
        } catch {
          /* A newer transaction retains its durable ownership. */
        }
        return state;
      }
      if (state && !RESOLVED.includes(state.phase)) {
        const mayHaveStarted = state.pending === "start" || state.phase === "target-started";
        try {
          save(p, state, {
            status: mayHaveStarted
              ? "recovery-required"
              : state.pending
                ? "unknown"
                : "failed-before-start",
            error: error.message,
          });
          updateOwnership(p, state.status);
        } catch {
          /* A full disk keeps the last durable journal; a foreign owner remains authoritative. */
        }
      }
      let next;
      try {
        next = nextStep(p, journal(p));
      } catch {
        /* The original failure matters more than advice about it. */
      }
      throw next ? new Error(`${error.message}. ${next}`, { cause: error }) : error;
    } finally {
      release();
    }
  }
  async function reconcileState(p, state, service) {
    if (state.phase === "committed") {
      try {
        return await finish(p, state, service);
      } catch (error) {
        save(p, state, {
          status: "unknown",
          historicalStatus: "committed",
          verification: "failed",
          error: error.message,
        });
        updateOwnership(p, "unknown");
        return state;
      }
    }
    F.insist(
      !["rollback", "start-source"].includes(state.pending),
      "This swap is already being rolled back",
    );
    if (state.pending !== "start" && state.phase !== "target-started") {
      const observed = await service.observe();
      // A host restart starts whatever config is installed. Once that is the target, it owns the data.
      if (observed.active && !observed.reloadNeeded && configDigest(p) === p.target.config.sha256)
        save(p, state, { phase: "target-started", pending: null });
      else if (state.pending === "stop" && !observed.stopped) {
        // The stop never took effect. The server must prove itself before the swap may retry.
        await native.runtimeIdentity(p, p.source, service);
        save(p, state, { status: "in-progress", phase: "prepared", pending: null, error: null });
        return state;
      }
    }
    if (state.pending === "start" || state.phase === "target-started") {
      try {
        return await finish(p, state, service);
      } catch (error) {
        save(p, state, { status: "recovery-required", error: error.message });
        return state;
      }
    }
    if (!state.pending) return state;
    const files = await native.quiescence(p, service);
    let next;
    if (state.pending === "stop") {
      F.insist(
        configDigest(p) === p.source.config.sha256,
        "Config changed during interrupted stop",
      );
      state.stoppedFiles = fileIdentities(files);
      next = "stopped";
    } else if (state.pending === "backup") {
      if (hasBackupReceipt(p)) {
        verifyBackup(p, true);
        next = "backed-up";
      } else {
        // Journals written before stoppedFiles existed have no earlier identity to compare.
        if (state.stoppedFiles) proveUntouched(p, state, files);
        setAsideIncompleteBackup(p);
        next = "stopped";
      }
    } else if (state.pending === "install-runtime-state") {
      const digest = F.hashFile(runtimeStatePath(p));
      F.insist(
        [p.runtimeState.source.sha256, p.runtimeState.target.sha256].includes(digest),
        "Interrupted runtime metadata has unknown contents",
      );
      const target = digest === p.runtimeState.target.sha256;
      verifyBackup(p, true, target);
      next = target ? "runtime-configured" : "backed-up";
    } else if (state.pending === "install-config") {
      verifyBackup(p, true, Boolean(p.runtimeState));
      const digest = configDigest(p);
      F.insist(
        [p.source.config.sha256, p.target.config.sha256].includes(digest),
        "Interrupted config replacement has unknown content",
      );
      next =
        digest === p.target.config.sha256
          ? "configured"
          : p.runtimeState
            ? "runtime-configured"
            : "backed-up";
    } else if (state.pending === "reload") {
      F.insist(
        configDigest(p) === p.target.config.sha256,
        "Config changed during interrupted reload",
      );
      verifyBackup(p, true, Boolean(p.runtimeState));
      next = (await service.observe()).reloadNeeded ? "configured" : "loaded";
    } else throw new Error("Unknown journal effect; no replay allowed");
    save(p, state, { status: "in-progress", phase: next, pending: null, error: null });
    return state;
  }
  return {
    plan,
    status,
    apply: (file) => mutate(file, "apply"),
    resume: (file) => mutate(file, "resume"),
    reconcile: (file) => mutate(file, "reconcile"),
    rollback: (file) => mutate(file, "rollback"),
  };
}
module.exports = {
  ...createEngine(),
  loadPlan: F.loadPlan,
  bindingDigest: F.bindingDigest,
  createEngine,
  acquireLocks,
  ownershipPaths,
  verifyBackup,
};
