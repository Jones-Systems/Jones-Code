"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const F = require("./files.cjs");
const Native = require("./native.cjs");
const Moves = require("./moves.cjs");
const { quote, toolCommand } = require("./transport.cjs");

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
    const SQLITE_BUSY = 5;
    const reason =
      error.errcode === SQLITE_BUSY
        ? "another server-swap is running. Wait for it to end, then run this again"
        : error.message;
    throw new Error(
      `Exclusive service/state ownership unavailable: ${reason}; no stale locks are removed`,
      { cause: error },
    );
  }
  return () => {
    for (const db of databases.reverse()) db.close();
  };
}
const journalPath = (p) => path.join(p.transactionDir, "journal.json");
// undefined when there is no such file, and null when it is damaged. Valid JSON without these text
// fields, such as null or {}, says as little as a file that is cut short.
function readRecord(file, fields) {
  if (!fs.existsSync(file)) return undefined;
  try {
    const value = F.readJson(file);
    return fields.every((field) => typeof value?.[field] === "string") ? value : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}
function journal(p) {
  const state = readRecord(journalPath(p), ["schema", "id", "planDigest", "phase", "status"]);
  if (!state) return null;
  F.insist(
    state.schema === "server-swap-journal/1" && state.planDigest === p.digest && state.id === p.id,
    `Journal belongs to another exact plan; a changed plan needs a new ID. The journal's own plan: ${tool("status", path.join(p.transactionDir, "plan.json"))}`,
  );
  return state;
}
const readOwner = (file) =>
  readRecord(file, ["schema", "id", "planDigest", "transactionDir", "status"]);
function save(p, state, patch) {
  Object.assign(state, patch, { updatedAt: new Date().toISOString() });
  F.writeJson(journalPath(p), state);
}
function configDigest(p) {
  F.regular(p.service.configPath);
  return F.sha256(fs.readFileSync(p.service.configPath));
}
const runtimeStatePath = (p) => path.join(p.home, "runtime/service-state.json");
function digestOf(file) {
  try {
    return F.hashFile(file);
  } catch {
    return null;
  }
}
function activeVersion(p) {
  try {
    return F.readJson(runtimeStatePath(p)).activeVersion;
  } catch {
    return undefined;
  }
}
// What the new release is by now. One that updated itself runs the version its own file names. The
// plan has no digests for that, so where it runs from and what it reports have to do.
function newRelease(p) {
  const version = activeVersion(p);
  if (!p.runtimeState || !version || [p.source.version, p.target.version].includes(version))
    return p.target;
  const executable = { path: path.join(p.home, "runtime/versions", String(version), "t3") };
  return { ...p.target, version, executable, payload: undefined };
}
// Would the next start run the previous release? A launcher also reads its version file, so
// between the two installs the previous config already starts the new release.
const previousInstalled = (p) =>
  digestOf(p.service.configPath) === p.source.config.sha256 &&
  (!p.runtimeState || digestOf(runtimeStatePath(p)) === p.runtimeState.source.sha256);
// Weaker: a launcher runs whatever its version file names, even under the new config.
const startsPrevious = (p) =>
  p.runtimeState ? activeVersion(p) === p.source.version : previousInstalled(p);
// SQLite rebuilds -shm from scratch and an empty -wal holds nothing. Merely reading creates both.
const holdsNoData = (name, size) =>
  name.endsWith("-shm") || (name.endsWith("-wal") && Number(size) === 0);
// Not the identity, which nothing may ever change, nor a launcher's version file, which this swap
// itself replaces.
const isData = (p, name) =>
  name !== F.IDENTITY && !(p.runtimeState && path.join(p.home, name) === runtimeStatePath(p));
// Any write, replacement or permission change alters this. The device number is left out because it
// can change across a reboot.
const fileIdentities = (p, files) =>
  files
    .filter((file) => isData(p, file.name))
    .map((file) => {
      const [, inode, size, ...times] = file.absent ? [] : file.identity.split(":");
      const empty = file.absent || holdsNoData(file.name, size);
      return { name: file.name, identity: empty ? null : [inode, size, ...times].join(":") };
    });
const backupPath = (p) => path.join(p.transactionDir, "backup");
// The receipt is written last, so a backup without one is incomplete.
const hasBackupReceipt = (p) => fs.existsSync(path.join(backupPath(p), "receipt.json"));
function setAsideIncompleteBackup(p) {
  if (!fs.existsSync(backupPath(p)) || hasBackupReceipt(p)) return;
  fs.renameSync(backupPath(p), `${backupPath(p)}.incomplete-${Date.now()}`);
  F.syncDirectory(p.transactionDir);
}
// `next` replaces the general advice when this refusal calls for something else.
function refuse(message, next, cause) {
  throw Object.assign(new Error(message, { cause }), { next });
}
const foreignConfig = (p) =>
  ![p.source, p.target].some(({ config }) => config.sha256 === digestOf(p.service.configPath));
const shown = (command) => `\`${command}\``;
const tool = (name, plan) => shown(`${toolCommand()} ${name} ${quote(plan)}`);
const swap = (p, name) => tool(name, p.planPath);
const byHand = (p, verb) => shown(Native.byHand(p, verb));
const besideListed = (p, name) =>
  p.stateFiles.some((listed) => Native.databaseOf(listed) === Native.databaseOf(name));
function hasIntactBackup(p) {
  try {
    return Boolean(verifyBackup(p));
  } catch {
    return false;
  }
}
// What earlier runs of restore and set-aside left in home. Their exact names find them, so that a
// lost journal cannot hide one.
function inFolders(p, ...names) {
  const ours = new RegExp(`^\\.server-swap-${p.id}-restore-\\d+$`);
  return fs
    .readdirSync(p.home)
    .filter((folder) => ours.test(folder))
    .toSorted()
    .map((folder) => path.join(p.home, folder, ...names))
    .filter((file) => fs.existsSync(file));
}
// Until the first move nothing needs what an interrupted restore copied.
function spareCopies(p, state) {
  const copies = state?.pending === "restore" ? [] : inFolders(p, "copy");
  return copies.length > 0
    ? `. These hold only copies of the backup and can be deleted: ${copies.map(quote).join(", ")}`
    : "";
}
function installByHand(p, which) {
  const sudo = p.service.manager === "systemd-system" ? "sudo " : "";
  const steps = [];
  // A config that is neither release's may be someone's own edit. The plan's own copies are not.
  if (foreignConfig(p) && fs.existsSync(p.service.configPath)) {
    const kept = path.join(p.transactionDir, `replaced-config-${Date.now()}`);
    steps.push(`cp -n ${quote(p.service.configPath)} ${quote(kept)}`);
  }
  steps.push(`${sudo}cp ${quote(p[which].config.path)} ${quote(p.service.configPath)}`);
  if (p.runtimeState)
    steps.push(`cp ${quote(p.runtimeState[which].path)} ${quote(runtimeStatePath(p))}`);
  return shown(steps.join(" && "));
}
// Only a person can know which release used the data, so this names every choice and takes none.
// `unlisted` names databases the plan does not cover, which only a later start can have made.
function changedDataNext(p, state, unlisted = []) {
  const start = byHand(p, "start");
  const [reconcile, rollback] = [swap(p, "reconcile"), swap(p, "rollback")];
  const installNew = `${installByHand(p, "target")}. Then start it: ${start}. Then: ${reconcile}`;
  const choices = previousInstalled(p)
    ? [
        `If only the previous release has used the data since, start it: ${start}. Then: ${rollback}`,
        `If the new release has used it, install that: ${installNew}`,
      ]
    : [
        startsPrevious(p)
          ? `To keep what the new release wrote, install that release: ${installNew}`
          : `To keep what the new release wrote, start it: ${start}. Then: ${reconcile}`,
        `If the new release never used this data, put the previous config back: ${installByHand(p, "source")}. Then: ${rollback}`,
      ];
  if (hasIntactBackup(p))
    choices.push(
      `To return to the data as it was when the server stopped, ${state.outgoing ? `set aside what is there now: ${swap(p, "set-aside")}. Then ` : ""}put the backup back: ${swap(p, "restore")}. Then: ${rollback}`,
    );
  else if (unlisted.length > 0 && !unlisted.some((name) => besideListed(p, name)))
    choices.push(
      `To go back without ${unlisted.join(", ")}, set that aside: ${swap(p, "set-aside")}. Then: ${rollback}`,
    );
  return choices.join(". ");
}
// A server came up on files that a restore had not finished with, and only a person can see whether
// what it shows is complete. Neither way deletes the other.
function keepOrDiscard(p, running) {
  const keep = `${swap(p, "keep")}. Then: ${swap(p, "rollback")}`;
  const discard = `${swap(p, "set-aside")}. Then put the backup back: ${swap(p, "restore")}. Then: ${swap(p, "rollback")}`;
  return running
    ? `If the server that runs now shows everything it should, keep it: ${keep}. If not, stop it: ${byHand(p, "stop")}. Then set its data aside: ${discard}`
    : `To keep what is there now: ${keep}. To go back to the backup, set that aside: ${discard}`;
}
// The one place that decides what a person should type. `observed` is the service as just seen; the
// offline status command has none.
function nextStep(p, state, observed) {
  if (!state || state.phase === "rolled-back") return undefined;
  const [reconcile, rollback, resume] = ["reconcile", "rollback", "resume"].map((name) =>
    swap(p, name),
  );
  if (state.phase === "committed") {
    if (observed?.stopped) return `Start the new server: ${byHand(p, "start")}. Then: ${reconcile}`;
    if (state.status === "committed") return undefined;
    return `Fix what the error names, then check again: ${reconcile}. This plan stays closed; another swap needs a new plan ID`;
  }
  if (state.pending === "restore")
    return observed && !observed.stopped
      ? keepOrDiscard(p, true)
      : `Finish putting the backup back: ${swap(p, "restore")}. Then: ${rollback}`;
  if (foreignConfig(p))
    return `The installed config belongs to neither release. If only the previous release has used the data, put its config back: ${installByHand(p, "source")}. Then: ${rollback}. If the new one has used it, install that: ${installByHand(p, "target")}. Then start it: ${byHand(p, "start")}. Then: ${reconcile}`;
  const previous = previousInstalled(p);
  const stop = `${byHand(p, "stop")}. Then: ${rollback}`;
  if (observed?.active) {
    if (state.phase === "prepared" && !state.pending && previous)
      return `The previous server was not stopped. Close this plan: ${rollback}. Or try the swap again: ${resume}`;
    const keep = [
      `the previous server is what runs, keep it: ${rollback}`,
      `the new server is what runs, keep it: ${reconcile}`,
    ];
    if (!previous) keep.reverse();
    return `If ${keep.join(". If ")}. If neither works, stop it: ${stop}`;
  }
  if (observed && !observed.stopped)
    // The installed files say what runs only once the manager has loaded them. launchd cannot tell.
    return previous && observed.reloadNeeded === false
      ? `The previous server is still starting, or keeps failing; its own log says why. Once it runs: ${rollback}`
      : `The ${previous ? "" : "new "}server is still starting, or keeps failing. If the new server comes up: ${reconcile}. If not, stop it: ${stop}`;
  if (["rollback", "start-source"].includes(state.pending))
    return `Finish bringing the previous server back: ${rollback}`;
  if (state.pending === "start" || state.phase === "target-started")
    return observed
      ? `Bring the previous server back: ${rollback}`
      : `Check the new server: ${reconcile}. If it is stopped, bring the previous server back: ${rollback}`;
  if (state.pending === "unknown") return `Bring the previous server back: ${rollback}`;
  const proceed = state.pending ? `${reconcile}, then ${resume}` : resume;
  return `Bring the previous server back: ${rollback}. To continue the swap instead: ${proceed}`;
}
// `unchanged` rejects if anything wrote during the copy, which then never becomes a backup.
async function backup(p, files, unchanged) {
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
  await unchanged();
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
function verifyBackup(p, compareCurrent = false) {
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
    if (compareCurrent && isData(p, record.name)) {
      const current = path.join(p.home, record.name);
      const empty = (file) =>
        !fs.existsSync(file) || holdsNoData(record.name, fs.statSync(file).size);
      if (record.absent || empty(path.join(directory, record.name)))
        F.insist(empty(current), "Previously absent state appeared after backup");
      else F.verifyArtifact({ path: current, sha256: record.sha256 });
    }
  }
  return receipt;
}
// What still differs from the backup, one database with everything beside it at a time. If anything
// there differs, all of it goes aside; otherwise only what is missing comes in.
function differences(p, records, present) {
  const saved = (name) => path.join(backupPath(p), name);
  const size = (file) => fs.statSync(file).size;
  const wanted = records.filter(
    ({ name, absent }) => !absent && isData(p, name) && !holdsNoData(name, size(saved(name))),
  );
  const unchanged = ({ name, path: file }) => {
    if (!p.stateFiles.includes(name)) return false;
    if (holdsNoData(name, size(file))) return true;
    const record = wanted.find((each) => each.name === name);
    return (
      Boolean(record) && size(file) === size(saved(name)) && F.hashFile(file) === record.sha256
    );
  };
  const data = present.filter(({ name }) => isData(p, name));
  const databases = new Set([...data, ...wanted].map(({ name }) => Native.databaseOf(name)));
  return [...databases]
    .map((database) => {
      const belongs = ({ name }) => Native.databaseOf(name) === database;
      const there = data.filter(belongs);
      const aside = !there.every(unchanged);
      const missing = ({ name }) => aside || !there.some((file) => file.name === name);
      return { database, aside, incoming: wanted.filter(belongs).filter(missing) };
    })
    .filter(({ aside, incoming }) => aside || incoming.length > 0);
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
  const neverStopped = (state) => state.phase === "prepared" && !state.pending;
  // Claiming writes several files. A plan that holds one of them, and has not tried the stop, may
  // finish its claim over the earlier, resolved owner the others still name.
  const claimInterrupted = (p, state) =>
    neverStopped(state) && ownerPaths(p).some((file) => isOwner(p, readOwner(file) ?? {}));
  // A finished swap stays finished when a later check of its server fails. The next plan proves
  // its own running server first.
  function isResolved(owner) {
    if (RESOLVED.includes(owner.status)) return true;
    try {
      const last = F.readJson(path.join(owner.transactionDir, "journal.json"));
      return last.planDigest === owner.planDigest && RESOLVED.includes(last.phase);
    } catch {
      return false;
    }
  }
  function assertOwnership(p, allowResolved = false, state) {
    for (const file of ownerPaths(p)) {
      const previous = readOwner(file);
      if (previous === undefined) continue;
      if (previous === null) {
        const aside = `${file}.damaged-${Date.now()}`;
        // From its stop until it is finished, no other plan can have taken over from this one.
        if (state && !RESOLVED.includes(state.phase) && !neverStopped(state)) {
          fs.renameSync(file, aside);
          continue;
        }
        refuse(
          `The owner file ${file} is damaged, so it cannot show whether another swap still holds this service. Every swap has a folder with its journal in ${p.controlDir}`,
          `If none of those is unfinished, set the damaged file aside: ${shown(`mv ${quote(file)} ${quote(aside)}`)}. Then repeat the command`,
        );
      }
      F.insist(
        previous.schema === "server-swap-owner/1",
        "Unknown durable service/state owner format",
      );
      if (isOwner(p, previous)) continue;
      if (isResolved(previous)) {
        if (allowResolved) continue;
        refuse(
          `The service belongs to another, finished swap: ${previous.id}. This plan never stopped it or no longer owns it; use a new plan ID`,
          "",
        );
      }
      const plan = path.join(String(previous.transactionDir), "plan.json");
      refuse(
        `Service/state has an unresolved prior transaction: ${previous.id}; reconcile its exact plan first. See its state: ${tool("status", plan)}. Bring its previous server back: ${tool("rollback", plan)}`,
        "",
      );
    }
  }
  // The journal or, when it is missing or damaged, what the ownership files still show. Nothing in
  // them proves the data, so `rebuilt` stays set and going back then needs a complete backup.
  function known(p) {
    const state = journal(p);
    if (state) return state;
    const damage = fs.existsSync(journalPath(p)) ? "damaged" : "missing";
    const owners = ownerPaths(p)
      .map((file) => ({ file, ...readOwner(file) }))
      .filter((owner) => isOwner(p, owner));
    const owner = owners.find(({ status }) => RESOLVED.includes(status)) ?? owners[0];
    if (!owner && damage === "missing") return null;
    if (!owner)
      refuse(
        `The journal ${journalPath(p)} is damaged, and no owner file shows this plan ever stopped a server; use a new plan ID`,
        "",
      );
    const resolved = RESOLVED.includes(owner.status);
    const restoring = owner.status === "restoring";
    return {
      schema: "server-swap-journal/1",
      id: p.id,
      planDigest: p.digest,
      status: resolved || restoring ? owner.status : "unknown",
      phase: resolved ? owner.status : "stopped",
      pending: resolved ? null : restoring ? "restore" : "unknown",
      rebuilt: true,
      // What a restore was allowed to move is not known any more, so nothing is.
      ...(restoring || inFolders(p, "replaced").length > 0 ? { outgoing: [] } : {}),
      error: `The journal ${journalPath(p)} is ${damage}, but ${owner.file} shows this plan ${owner.status} at ${owner.updatedAt}${resolved ? ". Another swap needs a new plan ID" : ""}`,
    };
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
    // Putting the backup back copies it once more, into the state home.
    const together = fs.statSync(directory).dev === fs.statSync(p.home).dev;
    const required = bytes * (together ? 2n : 1n) + BigInt(additional) + 1024n * 1024n * 1024n;
    F.insist(
      stats.bavail * stats.bsize >= required,
      `Insufficient backup capacity including migration reserve and 1 GiB headroom: ${directory} needs ${required >> 20n} MiB free`,
    );
    const homeStats = fs.statfsSync(p.home, { bigint: true });
    const homeRequired = bytes + BigInt(additional) + 1024n * 1024n * 1024n;
    F.insist(
      homeStats.bavail * homeStats.bsize >= homeRequired,
      `Insufficient state-home capacity for the migration and for putting the backup back: ${p.home} needs ${homeRequired >> 20n} MiB free`,
    );
    return { stateBytes: String(bytes), requiredBackupFreeBytes: String(required) };
  }
  const proveMovable = (p) =>
    Moves.proveMovable(
      p.home,
      new Set(p.stateFiles.filter((name) => isData(p, name)).map((name) => path.dirname(name))),
    );
  // Everything the steps after the stop will need, checked while the server still runs.
  async function preflight(p) {
    const room = capacity(p);
    await native.writerProofReady(p);
    proveMovable(p);
    return room;
  }
  async function inspect(p, releases = [p.source, p.target]) {
    verifyHost(p);
    for (const release of releases) if (release.payload) F.verifyPayload(release);
    F.verifyQualification(p);
    F.verifyRuntimeState(p);
    for (const release of releases) await native.validateConfig(p, release);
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
    const state = known(p);
    if (state?.phase === "committed" && state.status === "committed")
      return {
        ...state,
        status: "committed-unverified",
        historicalStatus: "committed",
        verification: "historical",
      };
    if (!state)
      return { id: p.id, planDigest: p.digest, status: "not-started", phase: "not-started" };
    if (state.phase === "rolled-back") return { ...state, verification: "historical" };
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
    const release = newRelease(p);
    const identity = await native.runtimeIdentity(p, release, service);
    // A launcher's next start follows its version file, not what runs now.
    if (p.runtimeState && activeVersion(p) !== release.version)
      refuse(
        "The new release is running, but its version file names another one, so the next start would not run it",
        `Correct the version file: ${shown(`cp ${quote(p.runtimeState.target.path)} ${quote(runtimeStatePath(p))}`)}. Then: ${swap(p, "reconcile")}`,
      );
    // The tool starts a target only after a complete backup. Someone who started it by hand, or
    // deleted the backup, still has a healthy server to close the swap with.
    const backupState = hasBackupReceipt(p) ? "verified" : "missing";
    if (backupState === "verified")
      try {
        verifyBackup(p);
      } catch (error) {
        refuse(
          `The new server is running, but the backup is damaged: ${error.message}`,
          `To finish without it, set it aside: ${shown(`mv ${quote(backupPath(p))} ${quote(`${backupPath(p)}.damaged-${Date.now()}`)}`)}. Then: ${swap(p, "reconcile")}`,
          error,
        );
      }
    save(p, state, {
      status: "committed",
      phase: "committed",
      pending: null,
      error: null,
      identity,
      backup: backupState,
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
        state.stoppedFiles = fileIdentities(p, await native.quiescence(p, service));
      });
    }
    if (state.phase === "stopped") {
      const files = await native.quiescence(p, service);
      proveUntouched(p, state, files);
      capacity(p);
      state.stoppedFiles = fileIdentities(p, files);
      await effect(p, state, "backup", "backed-up", async () => {
        const hold = await native.holdState(p, files);
        try {
          await backup(p, files, async () => {
            F.insist(
              F.canonical(native.inventory(p)) === F.canonical(files),
              "State changed while copying stopped SQLite and WAL",
            );
            await hold.release();
          });
        } finally {
          hold.drop();
        }
        await native.quiescence(p, service);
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
      verifyBackup(p, true);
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
      verifyBackup(p, true);
      await effect(p, state, "reload", "loaded", () => service.reload());
    }
    if (state.phase === "loaded") {
      await native.quiescence(p, service);
      verifyBackup(p, true);
      if (p.runtimeState)
        F.verifyArtifact({ path: runtimeStatePath(p), sha256: p.runtimeState.target.sha256 });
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
  // Never start a release on data a newer one may have written. Where a record of the stopped state
  // exists the files must match it. Where none does, nothing this swap installed could have started
  // the new release, so what is installed now must still be the previous one.
  function proveUntouched(p, state, files) {
    const recorded = ["prepared", "source-restored"].includes(state.phase)
      ? undefined
      : state.stoppedFiles;
    try {
      if (recorded && F.canonical(fileIdentities(p, files)) === F.canonical(recorded)) return;
      if (hasBackupReceipt(p) && state.phase !== "source-restored") verifyBackup(p, true);
      else {
        F.insist(!recorded, "a state file changed after the server stopped");
        F.insist(
          !state.rebuilt,
          "the journal was lost, and no complete backup shows how the previous server left the data",
        );
        F.insist(
          previousInstalled(p),
          "what is installed now is not the previous release, though this swap did not change it",
        );
      }
    } catch (error) {
      refuse(
        `Cannot prove the previous server's data is untouched, so nothing was started: ${error.message}`,
        foreignConfig(p) ? undefined : changedDataNext(p, state),
        error,
      );
    }
  }
  // A version file that neither release wrote, such as one left by a native update, is kept.
  function installPreviousVersion(p) {
    const file = runtimeStatePath(p);
    const digest = digestOf(file);
    if (!p.runtimeState || digest === p.runtimeState.source.sha256) return;
    if (digest && digest !== p.runtimeState.target.sha256)
      fs.copyFileSync(file, path.join(p.transactionDir, `replaced-version-${Date.now()}`));
    F.atomic(file, F.checked(p.runtimeState.source));
  }
  async function reinstallPrevious(p, state, service) {
    save(p, state, { status: "in-progress", pending: "rollback", error: null });
    installPreviousVersion(p);
    if (configDigest(p) !== p.source.config.sha256)
      await replaceConfig(p, service, p.target.config, p.source.config);
    await service.reload();
  }
  // Repeatable from any interruption, its own included. Never stops a server, never copies data
  // back, and starts the previous release only on data proved to be exactly as that release left it.
  async function rollback(p, state, service) {
    F.insist(
      state.phase !== "committed",
      "The new server is committed; going back needs a new plan that swaps the other way",
    );
    const observed = await service.observe();
    if (observed.stopped) {
      F.verifyPayload(p.source);
      await native.validateConfig(p, p.source);
      proveUntouched(p, state, await native.quiescence(p, service));
      if (state.phase !== "source-restored") {
        await reinstallPrevious(p, state, service);
        proveUntouched(p, state, await native.quiescence(p, service));
        // From here the previous server owns its data again, so later attempts expect it to change.
        save(p, state, { phase: "source-restored", pending: "start-source" });
      }
      if ((await service.observe()).reloadNeeded) await service.reload();
      F.insist(
        previousInstalled(p) && !(await service.observe()).reloadNeeded,
        "Manager has not loaded the previous config",
      );
      await service.start({ resetFailures: true });
    } else if (!previousInstalled(p) || observed.reloadNeeded) {
      F.insist(
        observed.active,
        "The server is not up: it is still starting, or keeps failing and being restarted",
      );
      // Started by hand or by the host. What is proved to be running decides which config stays.
      try {
        await native.runtimeIdentity(p, p.source, service, true);
      } catch (error) {
        refuse(
          "The new release is installed and the previous one is not what runs; rollback never stops a server",
          undefined,
          error,
        );
      }
      await reinstallPrevious(p, state, service);
    }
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
  // Runs only while no process has any of the files open for writing, and fails if one did meanwhile.
  async function whileUnused(p, seen, copies, run) {
    const hold = await native.holdState(p, [...seen, ...copies.map((file) => ({ path: file }))]);
    try {
      F.insist(
        F.canonical(native.everyFile(p)) === F.canonical(seen),
        "State files changed before the first move, so this run moved nothing",
      );
      await run();
      await hold.release();
    } finally {
      hold.drop();
    }
  }
  async function proveStopped(service) {
    F.insist((await service.observe()).stopped, "The server was started meanwhile");
  }
  // Goes by what is there at this moment, not by what was there when the work was planned.
  async function moveDatabaseAside(p, service, database, folder) {
    await proveStopped(service);
    const names = native
      .everyFile(p)
      .map(({ name }) => name)
      .filter((name) => Native.databaseOf(name) === database);
    if (names.length > 0) Moves.moveAside(p.home, database, names, path.join(folder, "replaced"));
  }
  function newFolder(p) {
    proveMovable(p);
    const folder = path.join(p.home, `.server-swap-${p.id}-restore-${Date.now()}`);
    fs.mkdirSync(folder, { mode: 0o700 });
    return folder;
  }
  // From here until every file is in place the state is incomplete. `outgoing` is what was there when
  // a person chose to replace it, and the only thing a restore ever moves.
  function beginRestore(p, state, seen) {
    updateOwnership(p, "restoring");
    const outgoing = state.outgoing ?? fileIdentities(p, seen);
    save(p, state, { status: "restoring", pending: "restore", error: null, outgoing });
  }
  // Whatever was written since may be the only copy of someone's work, so a person decides about it.
  function proveReplaceable(p, state, seen, work) {
    if (!state.outgoing) return;
    // Giving a file a second name changes the last part, its change time.
    const known = ({ name, identity }) => `${name} ${identity?.replace(/:\d+$/, "")}`;
    const chosen = new Set(state.outgoing.map(known));
    const replaces = (name) =>
      work.some(({ database, aside }) => aside && database === Native.databaseOf(name));
    const used = fileIdentities(p, seen)
      .filter((file) => file.identity && replaces(file.name) && !chosen.has(known(file)))
      .map(({ name }) => path.join(p.home, name));
    const before = inFolders(p, "replaced");
    if (used.length > 0)
      refuse(
        `Nothing was moved, because ${state.rebuilt ? "with the journal lost, nothing shows whether these files have been used" : "these files have been used"} since the backup began to be put back: ${used.join(", ")}. ${before.length > 0 ? `What was there before: ${before.join(", ")}. ` : ""}The backup: ${backupPath(p)}`,
        state.pending === "restore" ? keepOrDiscard(p, false) : changedDataNext(p, state),
      );
  }
  const dropSecondNames = (p) => {
    for (const name of p.stateFiles)
      for (const copy of inFolders(p, "copy", name))
        Moves.dropSecondName(copy, path.join(p.home, name));
  };
  // Repeatable from any interruption. The copies come first, because a full disk stops those, and
  // then nothing has moved. It puts back data only. Which release starts next is up to rollback,
  // which proves the data right before it changes that.
  async function restore(p, state, service) {
    let records;
    try {
      records = verifyBackup(p).records;
    } catch (error) {
      refuse(
        `There is no complete, intact backup to put back: ${error.message}`,
        state.pending === "restore"
          ? `A person has to finish this. What was there is in ${inFolders(p, "replaced").join(", ")}; what was copied from the backup and not yet put in place is in ${inFolders(p, "copy").join(", ")}`
          : undefined,
        error,
      );
    }
    const copies = new Map();
    let folder, seen, work;
    for (;;) {
      seen = await native.quiescence(p, service, native.everyFile);
      work = differences(p, records, seen);
      proveReplaceable(p, state, seen, work);
      const missing = work
        .flatMap(({ incoming }) => incoming)
        .filter(({ name }) => !copies.has(name));
      if (work.length > 0) folder ??= newFolder(p);
      if (missing.length === 0) break;
      copyBackup(p, state, missing, folder, copies);
    }
    await whileUnused(p, seen, [...copies.values()], async () => {
      if (work.length > 0) beginRestore(p, state, seen);
      for (const { database, aside, incoming } of work) {
        if (aside) await moveDatabaseAside(p, service, database, folder);
        // The database after its -wal, so no server ever opens one without the other.
        for (const { name } of incoming.toSorted((a, b) => (a.name < b.name ? 1 : -1))) {
          await proveStopped(service);
          const live = (each) => path.join(p.home, each);
          Moves.putInPlace(copies.get(name), live(name), live(database));
        }
      }
    });
    dropSecondNames(p);
    // Every verified copy is in place, so the restore is over before anything slow. What a server
    // writes from here on is its own, and only a new decision may ever move it. Nothing is recorded as
    // untouched, so rollback compares the contents with the backup.
    save(p, state, {
      status: "recovery-required",
      phase: "backed-up",
      pending: "rollback",
      stoppedFiles: undefined,
      error: null,
    });
    updateOwnership(p, state.status);
    const damage = records
      .filter(({ name, absent }) => !absent && Native.isDatabase(name))
      .map(({ name }) => ({ name, reason: Moves.damageOf(path.join(p.home, name)) }))
      .find(({ reason }) => reason);
    verifyBackup(p, true);
    await native.quiescence(p, service);
    if (damage)
      save(p, state, {
        error: `Every file is as the previous server left it, but SQLite finds ${damage.name} damaged, so it was damaged before this swap: ${damage.reason}`,
      });
    return {
      ...state,
      status: damage ? state.status : "restored",
      replaced: inFolders(p, "replaced"),
    };
  }
  function copyBackup(p, state, records, folder, copies) {
    const fresh = records.filter(({ name, sha256 }) => {
      const found = inFolders(p, "copy", name).find((file) => Moves.isCopy(file, sha256));
      if (found) copies.set(name, found);
      return !found;
    });
    const saved = (name) => path.join(backupPath(p), name);
    const bytes = fresh.reduce(
      (sum, { name }) => sum + fs.statSync(saved(name)).size,
      64 * 2 ** 20,
    );
    const { bavail, bsize } = fs.statfsSync(p.home, { bigint: true });
    const free = Number(bavail * bsize);
    const mib = (count) => Math.ceil(count / 2 ** 20);
    if (fresh.length > 0 && free < bytes)
      refuse(
        `This run moved nothing: the copy of the backup needs ${mib(bytes)} MiB on ${p.home}, which has ${mib(free)} free`,
        `Make room first${spareCopies(p, state)}. Then: ${swap(p, "restore")}`,
      );
    for (const record of fresh) {
      const copy = path.join(folder, "copy", record.name);
      Moves.copyVerified(saved(record.name), copy, record);
      copies.set(record.name, copy);
    }
  }
  // Moves away what stands in the way of the backup, each database with everything beside it. Without
  // a complete backup those are only the databases the plan does not list at all.
  async function setAside(p, state, service) {
    const seen = await native.quiescence(p, service, native.everyFile);
    const restorable = hasIntactBackup(p);
    const unlisted = seen.map(({ name }) => name).filter((name) => !p.stateFiles.includes(name));
    const held = unlisted.filter((name) => besideListed(p, name));
    if (!restorable && held.length > 0)
      refuse(
        `Nothing was moved: ${held.join(", ")} holds part of a database the plan lists, so it has to stay beside it`,
        changedDataNext(p, state, unlisted),
      );
    const going = restorable
      ? differences(p, verifyBackup(p).records, seen).filter(({ aside }) => aside)
      : [...new Set(unlisted.map(Native.databaseOf))].map((database) => ({ database }));
    if (going.length > 0) {
      const folder = newFolder(p);
      await whileUnused(p, seen, [], async () => {
        if (restorable) beginRestore(p, state, seen);
        for (const { database } of going) await moveDatabaseAside(p, service, database, folder);
      });
    }
    await proveStopped(service);
    return { ...state, status: "set-aside", replaced: inFolders(p, "replaced") };
  }
  // A person has seen what an interrupted restore left and wants that. It moves nothing.
  function keep(p, state) {
    if (state.pending !== "restore") return state;
    dropSecondNames(p);
    save(p, state, { status: "recovery-required", pending: "rollback", error: null });
    updateOwnership(p, state.status);
    return { ...state, status: "kept", replaced: inFolders(p, "replaced") };
  }
  // The plan stays closed whatever this finds, but it must not claim a server that is not there.
  async function recheckRollback(p, state, service) {
    try {
      return { ...state, identity: await native.runtimeIdentity(p, p.source, service) };
    } catch (error) {
      const stopped = await service.observe().then(
        (observed) => observed.stopped,
        () => false,
      );
      return {
        ...state,
        status: "unknown",
        historicalStatus: "rolled-back",
        verification: "failed",
        error: error.message,
        next:
          stopped && previousInstalled(p)
            ? `Start the previous server: ${byHand(p, "start")}. Then: ${swap(p, "rollback")}`
            : `This plan stays closed; another swap needs a new plan ID${stopped ? `. The installed server is stopped. Start it: ${byHand(p, "start")}` : ""}`,
      };
    }
  }
  const observe = (p) =>
    native
      .serviceAdapter(p)
      .observe()
      .catch(() => undefined);
  async function adviceAfterFailure(p, operation, { unlisted }) {
    try {
      const state = known(p);
      if (state) {
        const observed = await observe(p);
        const steady =
          !RESOLVED.includes(state.phase) && state.pending !== "restore" && !foreignConfig(p);
        if (unlisted && observed?.stopped && steady) return changedDataNext(p, state, unlisted);
        return nextStep(p, state, observed);
      }
      return operation === "apply"
        ? `Nothing was stopped. Once that is fixed: ${swap(p, "apply")}`
        : `Nothing has started for this plan yet. Start it: ${swap(p, "apply")}`;
    } catch {
      /* The original failure matters more than advice about it. */
      return undefined;
    }
  }
  async function mutate(file, operation) {
    const p = F.loadPlan(file);
    verifyHost(p);
    const release = lock(p);
    let state;
    try {
      privateDirectory(p.controlDir, p.uid);
      privateDirectory(p.transactionDir, p.uid);
      state = known(p);
      const claiming = state ? claimInterrupted(p, state) : operation === "apply";
      assertOwnership(p, claiming, state);
      if (state && !journal(p)) {
        const recorded = state;
        state = undefined;
        if (["apply", "resume"].includes(operation)) throw new Error(recorded.error);
        if (fs.existsSync(journalPath(p)))
          fs.renameSync(journalPath(p), `${journalPath(p)}.damaged-${Date.now()}`);
        state = recorded;
        save(p, state, {});
      }
      if (state && operation !== "apply") updateOwnership(p, state.status, claiming);
      const recover = { restore, "set-aside": setAside, keep }[operation];
      F.insist(
        !recover || !RESOLVED.includes(state?.phase),
        `This swap is closed as ${state?.phase}, so its data belongs to the server now; nothing was moved`,
      );
      if (state?.phase === "rolled-back" && operation !== "apply")
        return await recheckRollback(p, state, native.serviceAdapter(p));
      if (state?.pending === "restore" && !recover && operation !== "apply")
        throw new Error("Putting the backup back stopped partway, so state files may be missing");
      // Rollback needs only the previous release and reconcile only the new one, so damage to the
      // other cannot block either. Every step that uses a release verifies it first.
      const service =
        operation === "rollback" || recover
          ? native.serviceAdapter(p)
          : await inspect(p, operation === "reconcile" ? [newRelease(p)] : undefined);
      if (operation === "apply") {
        F.insist(
          !state,
          RESOLVED.includes(state?.phase)
            ? "Transaction already exists and is finished; another swap needs a new plan ID"
            : "Transaction already exists",
        );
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
      const result = recover
        ? await recover(p, state, service)
        : operation === "rollback"
          ? await rollback(p, state, service)
          : operation === "reconcile" || state.phase === "committed"
            ? await reconcileState(p, state, service)
            : await advance(p, state, service);
      const next = result.next ?? nextStep(p, result, await observe(p));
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
        const next = error.next ?? nextStep(p, state, await observe(p));
        return next ? { ...state, next } : state;
      }
      if (state && !RESOLVED.includes(state.phase)) {
        const mayHaveStarted = state.pending === "start" || state.phase === "target-started";
        try {
          save(p, state, {
            status:
              state.pending === "restore"
                ? "restoring"
                : mayHaveStarted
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
      let next = error.next ?? (await adviceAfterFailure(p, operation, error));
      // The message already says what to do by hand.
      if (error.byHand && !(state && operation === "apply")) next = `Then: ${swap(p, operation)}`;
      if (error.code === "ENOSPC")
        next = [
          `Free a few MiB for ${p.controlDir} and ${p.home} first, because every step is recorded before it runs${spareCopies(p, state)}`,
          next,
        ]
          .filter(Boolean)
          .join(". ");
      throw next ? new Error(`${error.message}. ${next}`, { cause: error }) : error;
    } finally {
      release();
    }
  }
  // The new release is what runs, so it owns the data now. The installed files must agree, or the
  // next start would run the previous release on that data.
  async function adopt(p, state, service) {
    const release = newRelease(p);
    await native.runtimeIdentity(p, release, service, true);
    save(p, state, { phase: "target-started", pending: null });
    if (p.runtimeState && activeVersion(p) !== release.version)
      F.atomic(runtimeStatePath(p), F.checked(p.runtimeState.target));
    if (configDigest(p) !== p.target.config.sha256)
      await replaceConfig(p, service, p.source.config, p.target.config);
    if ((await service.observe()).reloadNeeded) await service.reload();
    return await finish(p, state, service);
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
        return error.next ? { ...state, next: error.next } : state;
      }
    }
    if (
      state.pending === "start" ||
      (state.phase === "target-started" && state.pending !== "rollback")
    ) {
      try {
        return await adopt(p, state, service);
      } catch (error) {
        save(p, state, { status: "recovery-required", error: error.message });
        return error.next ? { ...state, next: error.next } : state;
      }
    }
    const observed = await service.observe();
    if (observed.active) {
      // A person or a host restart may have started the new release before this swap did.
      const refusal = await native
        .runtimeIdentity(p, newRelease(p), service, true)
        .then(() => undefined)
        .catch((error) => error);
      if (!refusal) return await adopt(p, state, service);
      if (!previousInstalled(p)) throw refusal;
    }
    if (["rollback", "start-source"].includes(state.pending))
      throw new Error("This swap is already being rolled back");
    if (state.pending === "stop" && !observed.stopped) {
      // The stop never took effect. The server must prove itself before the swap may retry.
      await native.runtimeIdentity(p, p.source, service);
      save(p, state, { status: "in-progress", phase: "prepared", pending: null, error: null });
      return state;
    }
    if (!state.pending) return state;
    const files = await native.quiescence(p, service);
    proveUntouched(p, state, files);
    let next;
    if (state.pending === "stop") {
      state.stoppedFiles = fileIdentities(p, files);
      next = "stopped";
    } else if (state.pending === "backup") {
      if (hasBackupReceipt(p)) {
        verifyBackup(p, true);
        next = "backed-up";
      } else {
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
      next = target ? "runtime-configured" : "backed-up";
    } else if (state.pending === "install-config") {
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
    restore: (file) => mutate(file, "restore"),
    "set-aside": (file) => mutate(file, "set-aside"),
    keep: (file) => mutate(file, "keep"),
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
