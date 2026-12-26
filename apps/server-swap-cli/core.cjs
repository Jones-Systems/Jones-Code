"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const F = require("./files.cjs");
const Native = require("./native.cjs");
const Moves = require("./moves.cjs");
const { quote, toolCommand } = require("./transport.cjs");

const RESOLVED = ["committed", "rolled-back", "kept"];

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
const readOwner = (file) => readRecord(file, ["schema", "id", "transactionDir", "status"]);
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
// A launcher's version file names neither release once a server has updated itself. Which one that
// was is not known: the file keeps only the last update, and a person can replace it.
function otherVersion(p) {
  const version = (p.runtimeState || F.runsLauncher(p.source)) && activeVersion(p);
  return version && ![p.source.version, p.target.version].includes(version) ? version : undefined;
}
const installedConfig = (p) =>
  [p.source, p.target].find(({ config }) => config.sha256 === digestOf(p.service.configPath));
// Only a launcher reads that file. The config of a release that starts without one says it all.
function startsDirectly(p) {
  const release = installedConfig(p);
  return release && !F.runsLauncher(release) ? release : undefined;
}
const unknownVersion = (p) => (startsDirectly(p) ? undefined : otherVersion(p));
function installedRelease(p) {
  const version = String(activeVersion(p));
  return { version, executable: { path: path.join(p.home, "runtime/versions", version, "t3") } };
}
function proveKnownVersion(p) {
  F.insist(
    !unknownVersion(p),
    `Version ${unknownVersion(p)} is installed, which is neither release of this plan. A server updated itself or someone installed it, and nothing shows what it came from`,
  );
}
// Would the next start run the previous release? A launcher also reads its version file, so
// between the two installs the previous config already starts the new release.
const previousInstalled = (p) =>
  digestOf(p.service.configPath) === p.source.config.sha256 &&
  (p.runtimeState
    ? digestOf(runtimeStatePath(p)) === p.runtimeState.source.sha256
    : !unknownVersion(p));
// A launcher runs whatever its version file names, even under the previous config.
const startsNew = (p) =>
  p.runtimeState && !startsDirectly(p)
    ? activeVersion(p) === p.target.version
    : !previousInstalled(p) && startsDirectly(p) !== p.source;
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
// Which of these files hold something else than the `chosen` ones did. Giving a file a second name
// changes only the last part, its change time.
function usedSince(p, files, chosen) {
  const version = ({ name, identity }) => `${name} ${identity?.replace(/:\d+$/, "")}`;
  const known = new Set(chosen.map(version));
  return fileIdentities(p, files)
    .filter((file) => file.identity && !known.has(version(file)))
    .map(({ name }) => name);
}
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
// A server that updates itself also rewrites its config, so then the version says it all.
const foreignConfig = (p) => !unknownVersion(p) && !installedConfig(p);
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
// Each folder that still holds something, with the time of its attempt.
const setAsideFolders = (p) =>
  inFolders(p, "replaced")
    .map((folder) => ({
      folder,
      time: new Date(Number(/-restore-(\d+)$/.exec(path.dirname(folder))[1])).toISOString(),
      names: fs
        .readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(folder, path.join(entry.parentPath, entry.name)))
        .toSorted(),
    }))
    .filter(({ names }) => names.length > 0);
const listed = (folders) =>
  folders.map(({ folder, time, names }) => `${folder} (${time}: ${names.join(", ")})`).join("; ") ||
  "nothing";
const isSecondName = (p, folder, name) =>
  Moves.sameFile(path.join(folder, name), path.join(p.home, name));
// A database and the files beside it make sense only as one attempt moved them. So everything that
// a folder with a database holds of it is here as well, or nothing is.
function proveOneSet(p) {
  const folders = setAsideFolders(p);
  const live = (name) => path.join(p.home, name);
  const shared = ({ folder }, name) => isSecondName(p, folder, name);
  const data = (file) => {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    return Boolean(st) && !holdsNoData(file, st.size);
  };
  for (const from of folders)
    for (const database of from.names.filter(Native.isDatabase)) {
      const files = ["", ...Native.COMPANIONS].map((suffix) => `${database}${suffix}`);
      const here = files.filter((name) => folders.some((each) => shared(each, name)));
      const expected = files.filter((name) => data(path.join(from.folder, name)));
      const together = [...expected, ...here.filter((name) => data(live(name)))];
      if (
        !fs.existsSync(live(database)) ||
        !files.some((name) => shared(from, name)) ||
        together.every((name) => shared(from, name))
      )
        continue;
      refuse(
        `Nothing was changed, because these files do not belong together: ${here.map(live).join(", ")}. Each is still in the folder it was set aside in as well, and they are not all that one attempt moved. Set aside so far: ${listed(folders)}`,
        `Stop the server: ${byHand(p, "stop")}. Take those files out of ${p.home} by hand. Then: ${swap(p, "keep")}`,
      );
    }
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
  const keepCopy = (name, file) =>
    steps.push(
      `cp -n ${quote(file)} ${quote(path.join(p.transactionDir, `replaced-${name}-${Date.now()}`))}`,
    );
  // A config that is neither release's may be someone's own edit. The plan's own copies are not.
  if (!installedConfig(p) && fs.existsSync(p.service.configPath))
    keepCopy("config", p.service.configPath);
  steps.push(`${sudo}cp ${quote(p[which].config.path)} ${quote(p.service.configPath)}`);
  // The previous config starts the version that this file names. While that is one the server
  // updated itself to, the previous release must not come up on its data.
  if (p.runtimeState && !(which === "source" && otherVersion(p))) {
    if (otherVersion(p)) keepCopy("version", runtimeStatePath(p));
    steps.push(`cp ${quote(p.runtimeState[which].path)} ${quote(runtimeStatePath(p))}`);
  }
  return shown(steps.join(" && "));
}
// Only a person can know which release used the data, so this names every choice and takes none.
// `unlisted` names databases the plan does not cover, which only a later start can have made.
function changedDataNext(p, state, unlisted = []) {
  const start = byHand(p, "start");
  const [reconcile, rollback] = [swap(p, "reconcile"), swap(p, "rollback")];
  const installNew = `${installByHand(p, "target")}. Then start it: ${start}. Then: ${reconcile}`;
  const choices = unknownVersion(p)
    ? [keepUnknown(p)]
    : previousInstalled(p)
      ? [
          `If only the previous release has used the data since, start it: ${start}. Then: ${rollback}`,
          `If the new release has used it, install that: ${installNew}`,
        ]
      : [
          startsNew(p)
            ? `To keep what the new release wrote, start it: ${start}. Then: ${reconcile}`
            : `To keep what the new release wrote, install that release: ${installNew}`,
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
const keepUnknown = (p) =>
  `To keep what version ${unknownVersion(p)} wrote, start it if it does not run: ${byHand(p, "start")}. Then: ${swap(p, "keep")}`;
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
  if (!state || ["rolled-back", "kept"].includes(state.phase)) return undefined;
  const [reconcile, rollback, resume] = ["reconcile", "rollback", "resume"].map((name) =>
    swap(p, name),
  );
  if (state.phase === "committed") {
    if (observed?.stopped) return `Start the new server: ${byHand(p, "start")}. Then: ${reconcile}`;
    if (state.status === "committed" || unknownVersion(p)) return undefined;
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
  if (unknownVersion(p))
    return `${keepUnknown(p)}${hasBackupReceipt(p) ? `. To go back instead, stop it: ${stop}` : ""}`;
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
    const record = wanted.find((each) => each.name === name);
    if (holdsNoData(name, size(file))) return !record;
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
      const missing = ({ name }) => !there.some((file) => file.name === name);
      const incoming = wanted.filter(belongs);
      // A -wal goes in before its database, so a database without one is not what a restore left.
      const aside =
        !there.every(unchanged) || (!missing({ name: database }) && incoming.some(missing));
      return { database, aside, incoming: aside ? incoming : incoming.filter(missing) };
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
      if (previous?.schema !== "server-swap-owner/1") {
        const aside = `${file}.damaged-${Date.now()}`;
        // From its stop until it is finished, no other plan can have taken over from this one.
        if (!previous && state && !RESOLVED.includes(state.phase) && !neverStopped(state)) {
          fs.renameSync(file, aside);
          continue;
        }
        refuse(
          `The owner file ${file} ${previous ? `has the unknown format ${previous.schema}` : "is damaged"}, so it cannot show whether another swap still holds this service. Every swap has a folder with its journal in ${p.controlDir}`,
          `If none of those is unfinished, set that file aside: ${shown(`mv ${quote(file)} ${quote(aside)}`)}. Then repeat the command`,
        );
      }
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
      // What a restore may move is not known any more, so nothing is.
      outgoing: [],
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
  async function preflight(p, state) {
    const gap = F.launcherGap(p);
    if (gap)
      refuse(gap, `Nothing was stopped${state ? `. Close this one: ${swap(p, "rollback")}` : ""}`);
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
    if (["rolled-back", "kept"].includes(state.phase))
      return { ...state, verification: "historical" };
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
    // A launcher's next start follows its version file, not what runs now.
    if (p.runtimeState && !startsDirectly(p) && activeVersion(p) !== p.target.version)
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
      await preflight(p, state);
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
  function installVersion(p, which) {
    if (!p.runtimeState) return;
    const file = runtimeStatePath(p);
    const digest = digestOf(file);
    const { source, target, [which]: wanted } = p.runtimeState;
    if (digest === wanted.sha256) return;
    if (digest && ![source.sha256, target.sha256].includes(digest))
      fs.copyFileSync(file, path.join(p.transactionDir, `replaced-version-${Date.now()}`));
    F.atomic(file, F.checked(wanted));
  }
  async function reinstallPrevious(p, state, service) {
    // From here the previous server can come back and use its data, so no restore may move that.
    save(p, state, { status: "in-progress", pending: "rollback", error: null, outgoing: [] });
    installVersion(p, "source");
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
    if (!observed.stopped && unknownVersion(p))
      if (!p.runtimeState || !(await runs(p, p.source, service))) proveKnownVersion(p);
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
  async function whileUnused(p, service, seen, copies, run) {
    const hold = await native.holdState(p, [...seen, ...copies.map((file) => ({ path: file }))]);
    try {
      await run();
      await proveStopped(service);
      await hold.release();
    } finally {
      hold.drop();
    }
  }
  async function proveStopped(service) {
    F.insist((await service.observe()).stopped, "The server was started meanwhile");
  }
  // Moves a database only as it was when that was decided, and looks at it again where it went,
  // because a server may have used it in between.
  async function moveDatabaseAside(p, service, seen, database, folder) {
    await proveStopped(service);
    const chosen = fileIdentities(p, seen);
    const there = native.everyFile(p).filter(({ name }) => Native.databaseOf(name) === database);
    const changed = usedSince(p, there, chosen);
    F.insist(changed.length === 0, `Used since it was compared: ${changed.join(", ")}`);
    if (there.length === 0) return;
    const replaced = path.join(folder, "replaced");
    const names = there.map(({ name }) => name);
    Moves.moveAside(p.home, database, names, replaced);
    const moved = ["", ...Native.COMPANIONS].map((suffix) =>
      Native.stateFile({ ...p, home: replaced }, `${database}${suffix}`),
    );
    const newer = usedSince(p, moved, chosen);
    if (newer.length > 0)
      refuse(
        `A server used ${newer.join(", ")} while that was being set aside, so the newest version of that is in ${replaced}. Set aside so far: ${listed(setAsideFolders(p))}`,
        hasBackupReceipt(p) ? eitherWay(p) : undefined,
      );
  }
  function newFolder(p) {
    proveMovable(p);
    const folder = path.join(p.home, `.server-swap-${p.id}-restore-${Date.now()}`);
    fs.mkdirSync(folder, { mode: 0o700 });
    return folder;
  }
  // From here until every file is in place the state is incomplete.
  function beginRestore(p, state) {
    updateOwnership(p, "restoring");
    save(p, state, { status: "restoring", pending: "restore", error: null });
  }
  // What is there when a person first chooses to replace it is the only thing a restore ever moves.
  // It is recorded before anything else happens.
  function chooseOutgoing(p, state, seen) {
    if (!state.outgoing) save(p, state, { outgoing: fileIdentities(p, seen) });
  }
  // Whatever was written since may be the only copy of someone's work, so a person decides about it.
  function proveReplaceable(p, state, seen, work) {
    const replaces = ({ name }) =>
      work.some(({ database, aside }) => aside && database === Native.databaseOf(name));
    const used = usedSince(p, seen.filter(replaces), state.outgoing).map((name) =>
      path.join(p.home, name),
    );
    const before = setAsideFolders(p);
    if (used.length > 0)
      refuse(
        `Nothing was moved, because ${state.rebuilt ? "with the journal lost, nothing shows whether these files have been used" : "these files have been used"} since a restore or a rollback began: ${used.join(", ")}. ${before.length > 0 ? `What was there before: ${listed(before)}. ` : ""}The backup: ${backupPath(p)}`,
        state.pending === "restore" ? keepOrDiscard(p, false) : changedDataNext(p, state),
      );
  }
  const dropSecondNames = (p) => {
    for (const name of p.stateFiles)
      for (const kept of ["copy", "replaced"].flatMap((folder) => inFolders(p, folder, name)))
        Moves.dropSecondName(kept, path.join(p.home, name));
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
          ? `A person has to finish this. Set aside so far: ${listed(setAsideFolders(p))}. What was copied from the backup and not yet put in place is in ${inFolders(p, "copy").join(", ")}`
          : undefined,
        error,
      );
    }
    const copies = new Map();
    let folder, seen, work;
    for (;;) {
      seen = await native.quiescence(p, service, native.everyFile);
      chooseOutgoing(p, state, seen);
      work = differences(p, records, seen);
      proveReplaceable(p, state, seen, work);
      const missing = work
        .flatMap(({ incoming }) => incoming)
        .filter(({ name }) => !copies.has(name));
      if (work.length > 0) folder ??= newFolder(p);
      if (missing.length === 0) break;
      copyBackup(p, state, missing, folder, copies);
    }
    await whileUnused(p, service, seen, [...copies.values()], async () => {
      if (work.length > 0) beginRestore(p, state);
      for (const { database, aside, incoming } of work) {
        if (aside) await moveDatabaseAside(p, service, seen, database, folder);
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
    await native.quiescence(p, service);
    verifyBackup(p, true);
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
    // While something is missing, what is in the place of an earlier folder goes too, even where it is
    // as in the backup. Otherwise that folder could never come back.
    const inTheWay = missingFiles(p).length > 0 ? waysBack(p).flatMap((each) => each.inTheWay) : [];
    const going = new Set(
      (restorable
        ? differences(p, verifyBackup(p).records, seen)
            .flatMap(({ database, aside }) => (aside ? [database] : []))
            .concat(inTheWay)
        : unlisted
      ).map(Native.databaseOf),
    );
    const before = setAsideFolders(p);
    const earlier = before.length > 0 ? `. Set aside earlier: ${listed(before)}` : "";
    F.insist(
      going.size > 0,
      `Nothing was moved, because ${restorable ? "nothing here stands in the way of the backup" : "there is no complete backup, and the plan lists every database here"}${earlier}`,
    );
    const { pending } = state;
    const folder = newFolder(p);
    if (restorable) chooseOutgoing(p, state, seen);
    await whileUnused(p, service, seen, [], async () => {
      if (restorable) beginRestore(p, state);
      for (const database of going) await moveDatabaseAside(p, service, seen, database, folder);
    });
    // A server deletes some files itself. What went is what the folder holds, not what was planned.
    if (!setAsideFolders(p).some((each) => each.folder === path.join(folder, "replaced"))) {
      save(p, state, { pending });
      throw new Error(
        `Nothing was moved, because ${[...going].join(", ")} went away before that${earlier}`,
      );
    }
    return { ...state, status: "set-aside", replaced: inFolders(p, "replaced") };
  }
  const missingFiles = (p) =>
    p.stateFiles.filter(
      (name) =>
        isData(p, name) &&
        name !== F.RUNTIME_RECORD &&
        Native.databaseOf(name) === name &&
        fs.existsSync(path.join(backupPath(p), name)) &&
        !fs.existsSync(path.join(p.home, name)),
    );
  // Each folder that a person may want back, with what home has in its place. Moved in beside that, it
  // would overwrite one database or mix two.
  function waysBack(p) {
    const here = native.everyFile(p).map(({ name }) => name);
    return setAsideFolders(p)
      .filter(({ names }) => names.some(Native.isDatabase))
      .map(({ folder, names }) => {
        const databases = names.map(Native.databaseOf);
        const inTheWay = here.filter((name) => databases.includes(Native.databaseOf(name)));
        return { folder, inTheWay };
      });
  }
  // Only a person can tell which folder holds what they want.
  function eitherWay(p) {
    const keep = swap(p, "keep");
    const folders = waysBack(p);
    const inTheWay = new Set(folders.flatMap((each) => each.inTheWay));
    const choices = [`To put the backup back: ${swap(p, "restore")}. Then: ${swap(p, "rollback")}`];
    const offer = (some, how) => {
      const all = some.length === folders.length;
      const which = all ? "one of these" : some.map(({ folder }) => folder).join(" or ");
      if (some.length > 0) choices.push(`To have ${which} back instead, ${how}. Then: ${keep}`);
    };
    offer(
      folders.filter((each) => each.inTheWay.length === 0),
      `move everything in that one folder to the same place in ${p.home} by hand while the server is stopped, and never files from two of them`,
    );
    offer(
      folders.filter((each) => each.inTheWay.length > 0),
      `first set aside what ${p.home} has in its place, which is ${[...inTheWay].join(", ")}: ${swap(p, "set-aside")}`,
    );
    const missing = missingFiles(p);
    const first =
      missing.length > 0
        ? `, put back ${missing.join(", ")} by hand: copy it from ${backupPath(p)} or a folder named above, or make a new one, where {} is enough for settings.json and [] for keybindings.json. Then`
        : "";
    if (!missing.some(Native.isDatabase))
      choices.push(`To keep what is there now instead${first}: ${keep}`);
    return choices.join(". ");
  }
  const runs = (p, release, service) =>
    native.runtimeIdentity(p, release, service, true).then(
      () => true,
      () => false,
    );
  // The version file can name something else than what was started. Then starting it changes nothing.
  async function nameWhatRuns(p, service, error) {
    for (const [which, operation] of [
      ["target", "reconcile"],
      ["source", "rollback"],
    ]) {
      if (!(await runs(p, p[which], service))) continue;
      const first = installedConfig(p)
        ? ""
        : `install its config: ${installByHand(p, which)}. Then: `;
      refuse(
        `${p[which].version} is what runs, though the version file names ${unknownVersion(p)}`,
        which === "source" && !p.runtimeState
          ? `Correct ${runtimeStatePath(p)} by hand, or the next start runs that. Then: ${swap(p, operation)}`
          : `To keep the server that runs, ${first}${swap(p, operation)}`,
        error,
      );
    }
    throw error;
  }
  // A person has seen what is there now and wants that. It moves nothing. After an interrupted
  // restore this ends the restore; for a server that updated itself it closes the plan.
  async function keep(p, state, service) {
    const restoring = state.pending === "restore";
    if (!restoring && !unknownVersion(p)) return state;
    const stopFirst = `Stop the server: ${byHand(p, "stop")}. Then: ${swap(p, "keep")}`;
    const missing = missingFiles(p).map((name) => path.join(p.home, name));
    if (missing.length > 0)
      refuse(
        `Missing, though the backup has it: ${missing.join(", ")}. Set aside so far: ${listed(setAsideFolders(p))}`,
        (await service.observe()).stopped ? eitherWay(p) : stopFirst,
      );
    dropSecondNames(p);
    // A server that opened a file just before it was moved goes on writing to it there.
    const files = setAsideFolders(p).flatMap(({ folder, names }) =>
      names.map((name) => ({ path: path.join(folder, name) })),
    );
    if (files.length > 0) {
      const inUse = (error) => refuse(`Set aside, but in use: ${error.message}`, stopFirst, error);
      (await native.holdState(p, files).catch(inUse)).drop();
    }
    if (restoring)
      save(p, state, { status: "recovery-required", pending: "rollback", error: null });
    else {
      const identity = await native
        .runtimeIdentity(p, installedRelease(p), service, true)
        .catch((error) => nameWhatRuns(p, service, error));
      save(p, state, { status: "kept", phase: "kept", pending: null, error: null, identity });
    }
    updateOwnership(p, state.status);
    return { ...state, status: "kept", replaced: inFolders(p, "replaced") };
  }
  // The plan stays closed whatever this finds, but it must not claim a server that is not there.
  async function recheckClosed(p, state, service) {
    const release = state.phase === "kept" ? installedRelease(p) : p.source;
    try {
      return { ...state, identity: await native.runtimeIdentity(p, release, service) };
    } catch (error) {
      const stopped = await service.observe().then(
        (observed) => observed.stopped,
        () => false,
      );
      return {
        ...state,
        status: "unknown",
        historicalStatus: state.phase,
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
      const kept = state?.phase === "kept" && operation === "keep";
      F.insist(
        !recover || kept || !RESOLVED.includes(state?.phase),
        `This swap is closed as ${state?.phase}, so its data belongs to the server now; nothing was moved`,
      );
      if (["rolled-back", "kept"].includes(state?.phase) && operation !== "apply")
        return await recheckClosed(p, state, native.serviceAdapter(p));
      if (state?.pending === "restore" && !recover && operation !== "apply")
        throw new Error("Putting the backup back stopped partway, so state files may be missing");
      if (recover) proveOneSet(p);
      if (["reconcile", "resume"].includes(operation) && unknownVersion(p)) {
        // What is proved to be running counts for more than what a launcher would start next.
        const open = operation === "reconcile" && state && !RESOLVED.includes(state.phase);
        if (!open || !(await runs(p, p.target, native.serviceAdapter(p)))) proveKnownVersion(p);
      }
      // Rollback needs only the previous release and reconcile only the new one, so damage to the
      // other cannot block either. Every step that uses a release verifies it first.
      const service =
        operation === "rollback" || recover
          ? native.serviceAdapter(p)
          : await inspect(p, operation === "reconcile" ? [p.target] : undefined);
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
    await native.runtimeIdentity(p, p.target, service, true);
    save(p, state, { phase: "target-started", pending: null });
    if (activeVersion(p) !== p.target.version) installVersion(p, "target");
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
        .runtimeIdentity(p, p.target, service, true)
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
