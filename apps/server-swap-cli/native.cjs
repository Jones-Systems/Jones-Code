"use strict";

const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
const { promisify } = require("node:util");
const {
  insist,
  checked,
  canonical,
  regular,
  verifyPayload,
  verifyArtifact,
  syncDirectory,
  readJson,
  hashFile,
  IDENTITY,
} = require("./files.cjs");
const { quote } = require("./transport.cjs");
const exec = promisify(childProcess.execFile);

async function command(file, args, allowed = [0]) {
  try {
    const { stdout, stderr } = await exec(file, args, {
      encoding: "utf8",
      timeout: 120000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: process.env.HOME,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
      },
    });
    return { stdout, stderr, code: 0 };
  } catch (error) {
    if (Number.isInteger(error.code) && allowed.includes(error.code))
      return { stdout: error.stdout, stderr: error.stderr, code: error.code };
    throw new Error(`Native command failed or outcome is unknown: ${file} ${args[0] || ""}`, {
      cause: error,
    });
  }
}
function systemdWords(text) {
  const words = [];
  let word = "",
    quote = null,
    started = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === "\\") {
      const next = text[++index];
      insist(
        next === "\\" || next === '"' || next === "'" || next === " ",
        "Unsupported systemd escape",
      );
      word += next;
      started = true;
    } else if (char === quote) {
      quote = null;
      started = true;
    } else if (!quote && (char === '"' || char === "'")) {
      quote = char;
      started = true;
    } else if (!quote && /\s/.test(char)) {
      if (started) {
        words.push(word);
        word = "";
        started = false;
      }
    } else {
      word += char;
      started = true;
    }
  }
  insist(!quote, "Unclosed systemd quote");
  if (started) words.push(word);
  return words;
}
function systemdFields(contents) {
  const fields = new Map();
  const arrays = new Set([
    "ExecStart",
    "ExecStartPre",
    "ExecStartPost",
    "ExecStop",
    "ExecStopPost",
    "ExecReload",
    "Environment",
    "EnvironmentFile",
    "PassEnvironment",
    "UnsetEnvironment",
    "BindPaths",
    "BindReadOnlyPaths",
  ]);
  let section = "";
  for (const raw of contents.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (/^\[.*\]$/.test(line)) {
      section = line;
      continue;
    }
    insist(!line.endsWith("\\"), "Config line continuations are unsupported");
    const match = /^([^=]+)=(.*)$/.exec(line);
    insist(match, "Malformed service configuration");
    if (section !== "[Service]") continue;
    const [, key, value] = match;
    if (arrays.has(key)) fields.set(key, value === "" ? [] : [...(fields.get(key) || []), value]);
    else fields.set(key, [value]);
  }
  return fields;
}
function validateSystemdConfig(contents, p, release) {
  const fields = systemdFields(contents);
  const one = (key) => {
    const values = fields.get(key) || [];
    insist(values.length === 1, `Exactly one ${key} required`);
    return values[0];
  };
  insist(
    canonical(systemdWords(one("ExecStart"))) === canonical(release.argv),
    "Service ExecStart does not match the reviewed runtime argv",
  );
  const env = new Map();
  for (const assignment of (fields.get("Environment") || []).flatMap(systemdWords)) {
    const match = /^([a-zA-Z_][a-zA-Z0-9_]*)=(.*)$/.exec(assignment);
    insist(match, "Unsupported environment assignment");
    env.set(match[1], match[2]);
  }
  insist(env.get("T3CODE_HOME") === p.home, "Service home does not match plan");
  for (const key of [
    "EnvironmentFile",
    "PassEnvironment",
    "UnsetEnvironment",
    "ExecStartPre",
    "ExecStartPost",
    "ExecStop",
    "ExecStopPost",
    "ExecReload",
    "RootDirectory",
    "RootImage",
    "BindPaths",
    "BindReadOnlyPaths",
  ])
    insist(!(fields.get(key) || []).some(Boolean), `Unsupported service override: ${key}`);
  insist(
    ["control-group", "mixed"].includes(fields.has("KillMode") ? one("KillMode") : "control-group"),
    "Service must stop its complete process group",
  );
  let user;
  if (p.service.manager === "systemd-system") {
    user = one("User");
    insist(
      /^\d+$/.test(user) ? Number(user) === p.uid : /^[a-zA-Z_][a-zA-Z0-9_-]*[$]?$/.test(user),
      "System service User must identify the exact operator uid",
    );
  } else insist(!fields.has("User"), "User service must not override User");
  insist(!release.argv.some((arg) => /[%$]/.test(arg)), "Service argv expansion is unsupported");
  return { user };
}
function combinedConfig(p, release) {
  const chunks = [
    p.service.fragment
      ? checked(p.service.fragment).toString("utf8")
      : checked(release.config).toString("utf8"),
  ];
  for (const artifact of p.service.dropIns)
    chunks.push(
      checked(artifact.path === p.service.configPath ? release.config : artifact).toString("utf8"),
    );
  return chunks.join("\n");
}
async function resolveServiceUser(user, uid, run = command) {
  if (/^\d+$/.test(user)) {
    insist(Number(user) === uid, "Loaded service uid differs from operator");
    return;
  }
  insist(/^[a-zA-Z_][a-zA-Z0-9_-]*[$]?$/.test(user), "Invalid named system service User");
  const result = await run("/usr/bin/id", ["-u", user]);
  insist(
    /^\s*\d+\s*$/.test(result.stdout) && Number(result.stdout.trim()) === uid,
    "Named service User resolves to a different uid",
  );
}
function verifyLiveConfigIdentity(p) {
  if (!p.service.fragment) return;
  checked(p.service.fragment);
  let expected = [p.source.config.sha256];
  const file = path.join(p.transactionDir, "journal.json");
  if (fs.existsSync(file)) {
    const journal = readJson(file);
    insist(
      journal.id === p.id && journal.planDigest === p.digest,
      "Config observation journal belongs to another plan",
    );
    // An interrupted swap may meet either release's config, for example after a start by hand. The
    // engine checks which one each step needs.
    expected = [p.source.config.sha256, p.target.config.sha256];
  }
  insist(
    expected.includes(hashFile(p.service.configPath)),
    "Selected live drop-in belongs to neither release for its journal phase",
  );
}
async function validateConfig(p, release, run = command) {
  if (p.service.manager !== "launchd") {
    const { user } = validateSystemdConfig(combinedConfig(p, release), p, release);
    if (user !== undefined) {
      await resolveServiceUser(user, p.uid, run);
      insist(
        systemdFields(combinedConfig(p, p.source)).get("User")?.[0] === user,
        "Target config must preserve the source service User",
      );
    }
    verifyLiveConfigIdentity(p);
    return;
  }
  checked(release.config);
  insist(p.service.dropIns.length === 0, "launchd does not support systemd drop-ins");
  const result = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", release.config.path]);
  const plist = JSON.parse(result.stdout);
  insist(
    plist.Label === p.service.name && canonical(plist.ProgramArguments) === canonical(release.argv),
    "launchd config does not match label and runtime argv",
  );
  insist(
    plist.EnvironmentVariables?.T3CODE_HOME === p.home &&
      !plist.Program &&
      !plist.UserName &&
      !plist.RootDirectory &&
      plist.AbandonProcessGroup !== true,
    "Unsupported launchd home, program, user or process group override",
  );
}
const parseProperties = (text) =>
  Object.fromEntries(
    text
      .trim()
      .split("\n")
      .map((line) => {
        const at = line.indexOf("=");
        return [line.slice(0, at), line.slice(at + 1)];
      }),
  );
function serviceAdapter(p, run = command) {
  const s = p.service;
  const args = s.manager === "systemd-user" ? ["--user"] : [];
  const systemctl = (...rest) =>
    s.elevation === "sudo-noninteractive"
      ? run("/usr/bin/sudo", ["-n", "/usr/bin/systemctl", ...args, ...rest])
      : run("/usr/bin/systemctl", [...args, ...rest]);
  const target = `${s.domain}/${s.name}`;
  return {
    async installConfig(artifact) {
      insist(
        s.elevation === "sudo-noninteractive",
        "Elevated config installation was not selected",
      );
      const st = regular(s.configPath);
      insist(st.uid === 0 && st.nlink === 1, "Elevated config must be a single root-owned file");
      checked(artifact);
      // An interrupted attempt of this transaction can leave its staging file; install replaces it.
      const temporary = `${s.configPath}.server-swap-${p.id}`;
      if (fs.existsSync(temporary))
        insist(regular(temporary).uid === 0, "Config staging path is not owned by root");
      await run("/usr/bin/sudo", [
        "-n",
        "/usr/bin/install",
        `--mode=${(st.mode & 0o777).toString(8)}`,
        `--owner=${st.uid}`,
        `--group=${st.gid}`,
        "--",
        artifact.path,
        temporary,
      ]);
      verifyArtifact({ path: temporary, sha256: artifact.sha256 });
      const fd = fs.openSync(temporary, "r");
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      await run("/usr/bin/sudo", ["-n", "/bin/mv", "-T", "--", temporary, s.configPath]);
      syncDirectory(path.dirname(s.configPath));
    },
    async observe() {
      if (s.manager !== "launchd") {
        const { stdout } = await systemctl(
          "show",
          s.name,
          "--no-pager",
          "--property=LoadState,ActiveState,SubState,MainPID,ControlPID,ControlGroup,FragmentPath,DropInPaths,NeedDaemonReload,KillMode,ExecStart,Environment,User",
        );
        const props = parseProperties(stdout);
        const dropIns = props.DropInPaths ? systemdWords(props.DropInPaths) : [];
        insist(
          props.LoadState === "loaded" &&
            props.FragmentPath === (s.fragment?.path || s.configPath) &&
            canonical(dropIns) === canonical(s.dropIns.map((entry) => entry.path)),
          "Service fragment differs or has unaccounted drop-ins",
        );
        verifyLiveConfigIdentity(p);
        for (const artifact of s.dropIns) if (artifact.path !== s.configPath) checked(artifact);
        if (s.manager === "systemd-system") await resolveServiceUser(props.User, p.uid, run);
        insist(
          ["mixed", "control-group"].includes(props.KillMode),
          "Loaded service does not stop the complete process group",
        );
        const pid = Number(props.MainPID);
        insist(
          Number.isInteger(pid) && pid >= 0 && /^\d+$/.test(props.ControlPID),
          "Manager process identity unavailable",
        );
        return {
          active: props.ActiveState === "active",
          stopped:
            ["inactive", "failed"].includes(props.ActiveState) &&
            pid === 0 &&
            Number(props.ControlPID) === 0,
          pid,
          cgroup: props.ControlGroup,
          reloadNeeded: props.NeedDaemonReload !== "no",
          properties: props,
        };
      }
      const result = await run("/bin/launchctl", ["print", target], [0, 113]);
      if (result.code === 113 && /Could not find service/.test(result.stderr))
        return { active: false, stopped: true, pid: 0 };
      insist(result.code === 0, "launchd service state is unknown");
      const config = /^\s*path = (.+)$/m.exec(result.stdout)?.[1];
      insist(config === s.configPath, "launchd loaded plist path differs");
      const pid = Number(/^\s*pid = (\d+)$/m.exec(result.stdout)?.[1] || 0);
      return {
        active: pid > 0 && /^\s*state = running$/m.test(result.stdout),
        stopped: false,
        pid,
        detail: result.stdout,
      };
    },
    async detached(observed) {
      if (s.manager !== "launchd") {
        const own = fs.readFileSync("/proc/self/cgroup", "utf8");
        insist(
          observed.cgroup &&
            !own.split("\n").some((line) => {
              const group = line.split(":").slice(2).join(":");
              return group === observed.cgroup || group.startsWith(`${observed.cgroup}/`);
            }),
          "Swap worker must run outside the managed service cgroup",
        );
      } else {
        insist(
          !(await descendsFrom(process.pid, observed.pid)),
          "Swap worker must run outside the managed launchd process tree",
        );
      }
    },
    async stop() {
      if (s.manager === "launchd") await run("/bin/launchctl", ["bootout", target]);
      else await systemctl("stop", s.name);
    },
    async reload() {
      if (s.manager !== "launchd") await systemctl("daemon-reload");
    },
    async start({ resetFailures = false } = {}) {
      if (s.manager === "launchd") {
        await run("/bin/launchctl", ["bootstrap", s.domain, s.configPath]);
        return;
      }
      // After several quick failures systemd refuses any start until its count is cleared. Best
      // effort, because the start itself reports the outcome that matters.
      if (resetFailures) await systemctl("reset-failed", s.name).catch(() => {});
      await systemctl("start", s.name);
    },
  };
}
async function descendsFrom(pid, ancestor) {
  if (!(ancestor > 0)) return false;
  const seen = new Set();
  for (let count = 0; count < 100 && pid > 1; count++) {
    if (pid === ancestor) return true;
    insist(!seen.has(pid), "Cyclic process ancestry");
    seen.add(pid);
    const { stdout } = await command("/bin/ps", ["-p", String(pid), "-o", "ppid="]);
    insist(/^\s*\d+\s*$/.test(stdout), "Process ancestry unavailable");
    pid = Number(stdout.trim());
  }
  return false;
}
const DATABASE = /\.(sqlite\d*|db)$/;
const isDatabase = (name) => DATABASE.test(name);
const COMPANIONS = ["-wal", "-shm", "-journal"];
// The database a file belongs to, or the file itself. SQLite keeps part of a database's data in the
// files beside it, so they are only ever listed and moved together.
function databaseOf(name) {
  const suffix = COMPANIONS.find((each) => name.endsWith(each));
  const database = suffix ? name.slice(0, -suffix.length) : name;
  return isDatabase(database) ? database : name;
}
function unlistedFiles(p) {
  const userdata = path.join(p.home, "userdata");
  insist(fs.realpathSync(userdata) === userdata, "State directory must be canonical");
  const databases = fs
    .readdirSync(userdata)
    .map((name) => `userdata/${name}`)
    .filter((name) => isDatabase(databaseOf(name)));
  const beside = p.stateFiles
    .filter(isDatabase)
    .flatMap((name) => COMPANIONS.map((suffix) => `${name}${suffix}`))
    .filter((name) => fs.existsSync(path.join(p.home, name)));
  return [...new Set([...databases, ...beside])].filter((name) => !p.stateFiles.includes(name));
}
// A person has to repair this before the same command can go on.
const byHandFirst = (message) => Object.assign(new Error(message), { byHand: true });
// SQLite keeps the companions beside the real file, so they have to come along.
function linked(name, file) {
  const real = path.resolve(path.dirname(file), fs.readlinkSync(file));
  const suffixes = isDatabase(name) ? ["", ...COMPANIONS] : [""];
  const moves = suffixes
    .filter((suffix) => fs.existsSync(`${real}${suffix}`))
    .map((suffix) => `mv -f ${quote(`${real}${suffix}`)} ${quote(`${file}${suffix}`)}`);
  return byHandFirst(
    `${file} is only a link to ${real}, and a swap covers what is in the state folder itself. ${moves.length > 0 ? `Put the file there: \`${moves.join(" && ")}\`` : "That file does not exist"}`,
  );
}
function stateFile(p, name) {
  const file = path.join(p.home, name);
  try {
    if (fs.lstatSync(file).isSymbolicLink()) throw linked(name, file);
    regular(file);
    const st = fs.statSync(file, { bigint: true });
    insist(st.uid === BigInt(p.uid), `State file has a different owner: ${file}`);
    if (!(st.mode & 0o400n))
      throw byHandFirst(`${file} cannot be read. Allow that: \`chmod u+rw ${quote(file)}\``);
    return {
      name,
      path: file,
      identity: `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`,
      mode: Number(st.mode & 0o777n),
    };
  } catch (error) {
    if (error.code === "ENOENT" && name !== IDENTITY) return { name, path: file, absent: true };
    throw error;
  }
}
// Every state file there right now, listed or not. The identity is left out because it never
// changes, so nothing may move it.
const everyFile = (p) =>
  [...p.stateFiles, ...unlistedFiles(p)]
    .filter((name) => name !== IDENTITY)
    .map((name) => stateFile(p, name))
    .filter((file) => !file.absent);
// An error with `unlisted` is about the data itself, not about whether something can be proved.
function inventory(p) {
  const unlisted = unlistedFiles(p);
  if (unlisted.length > 0)
    throw Object.assign(
      new Error(
        `Unlisted database or journal file: ${unlisted.join(", ")}. A plan must name it in stateFiles and be qualified with it`,
      ),
      { unlisted },
    );
  const databases = ["userdata/state.sqlite", "userdata/statev2.sqlite"];
  if (!databases.some((name) => fs.existsSync(path.join(p.home, name))))
    throw Object.assign(new Error("No recognized state database exists"), { unlisted });
  return p.stateFiles.map((name) => stateFile(p, name));
}
// macOS only. Linux hides some processes from this kind of scan; see takeLease.
async function writerScan(p, files) {
  const result = await command(
    "/usr/sbin/lsof",
    ["-nP", "-a", "-u", String(p.uid), "-F", "pfan", "--", ...files.map((f) => f.path)],
    [0, 1],
  );
  insist(
    !result.stderr && (result.code === 0 || result.stdout === ""),
    "Writer scan is unavailable",
  );
  let pid, access, descriptor;
  for (const line of result.stdout.split("\n").filter(Boolean)) {
    const value = line.slice(1);
    if (line[0] === "p") {
      insist(/^\d+$/.test(value), "Invalid writer PID");
      pid = Number(value);
      access = undefined;
      descriptor = undefined;
    } else if (line[0] === "f") {
      descriptor = value;
      access = undefined;
    } else if (line[0] === "a") access = value;
    else if (line[0] === "n")
      insist(
        pid && descriptor && files.some((f) => f.path === value) && access === "r",
        "State writer is active or access is unknown",
      );
    else throw new Error("Unknown writer scan output");
  }
}
// Linux grants a read lease only while no process of any user has the file open for writing, and
// signals the holder before a later writer gets in. Node cannot request one, so this script does.
// The signal must end it by default action: a Perl handler can run too late, and the writer, perhaps
// a server starting up, then waits 45 seconds.
const PERL = "/usr/bin/perl";
const LEASE_HELPER = String.raw`use strict; use Fcntl qw(F_SETLEASE F_GETLEASE F_RDLCK O_RDONLY O_NOFOLLOW);
$| = 1; $SIG{IO} = 'DEFAULT';
my @held;
for my $file (@ARGV) {
  my $handle;
  if (sysopen($handle, $file, O_RDONLY | O_NOFOLLOW) && fcntl($handle, F_SETLEASE, F_RDLCK)) { push @held, $handle; next }
  print scalar(@held), " ", $! + 0, " $!\n"; exit 3;
}
print "held\n";
<STDIN>;
for my $handle (@held) { exit 4 if fcntl($handle, F_GETLEASE, 0) != F_RDLCK }
print "kept\n";`;
const LEASE_NEEDS = `Leases need a local file system, ${PERL} (on Debian or Ubuntu: \`sudo apt install --reinstall perl-base\`) and permission from the kernel (\`sudo sysctl fs.leases-enable=1\`)`;
async function takeLease(files) {
  const child = childProcess.spawn(PERL, ["-e", LEASE_HELPER, "--", ...files], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { LC_ALL: "C" },
  });
  child.stdin.on("error", () => {});
  let output = "";
  const ended = new Promise((resolve) => {
    child.once("error", (error) => resolve(error.message));
    child.once("close", () => resolve("it gave no answer"));
  });
  const answered = new Promise((resolve) => {
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("\n")) resolve();
    });
  });
  const failure = await Promise.race([answered, ended]);
  const refused = /^(\d+) (\d+) (.*)\n/.exec(output);
  if (refused)
    return {
      refused: { file: files[Number(refused[1])], writer: refused[2] === "11", reason: refused[3] },
    };
  insist(output.startsWith("held\n"), `${PERL} could not hold the state files: ${failure}`);
  return {
    async release() {
      child.stdin.end();
      await ended;
      insist(output.endsWith("kept\n"), "A process opened a state file for writing meanwhile");
    },
    drop: () => child.kill("SIGKILL"),
  };
}
// Proves nothing can be writing the files. On Linux the proof lasts until release, which rejects
// if a writer came meanwhile; elsewhere it describes the moment of the call.
async function holdState(p, files) {
  const existing = files.filter((file) => !file.absent);
  if (p.platform !== "linux") {
    await writerScan(p, existing);
    return { async release() {}, drop() {} };
  }
  const lease = await takeLease(existing.map((file) => file.path)).catch((error) => ({
    refused: { reason: error.message },
  }));
  if (!lease.refused) return lease;
  const { file, writer, reason } = lease.refused;
  insist(writer, `Cannot prove the state files unused: ${reason}. ${LEASE_NEEDS}`);
  throw new Error(
    `State writer is active: another process has ${file} open for writing. Find and close it: \`sudo lsof ${quote(file)}\` (u or w after the number in its FD column means writing)`,
  );
}
// Before the service stops: would the proof needed after the stop work here at all? Checked beside
// every state file, both ways, because a lease that ignores writers would prove nothing.
async function writerProofReady(p) {
  if (p.platform !== "linux") return;
  const existing = inventory(p).filter((file) => !file.absent);
  for (const directory of new Set(existing.map((file) => path.dirname(file.path)))) {
    const scratch = fs.mkdtempSync(path.join(directory, ".server-swap-lease-"));
    try {
      const probe = path.join(scratch, "probe");
      const writer = fs.openSync(probe, "wx", 0o600);
      let denied;
      try {
        denied = await takeLease([probe]);
      } finally {
        fs.closeSync(writer);
      }
      denied.drop?.();
      insist(denied.refused?.writer, denied.refused?.reason ?? "an open writer went unnoticed");
      const granted = await takeLease([probe]);
      insist(!granted.refused, granted.refused?.reason);
      await granted.release();
    } catch (error) {
      throw new Error(
        `File leases do not work in ${directory}, so the swap could not prove the state unused after stopping the server: ${error.message}. ${LEASE_NEEDS}`,
        { cause: error },
      );
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
}
async function quiescence(p, service, list = inventory) {
  insist((await service.observe()).stopped, "Service is not proved stopped");
  const before = list(p);
  const hold = await holdState(p, before);
  try {
    insist(canonical(list(p)) === canonical(before), "State identity changed during writer proof");
    await hold.release();
  } finally {
    hold.drop();
  }
  return before;
}
// What a person types to do by hand what this tool refuses to decide for them.
function byHand(p, verb) {
  const { manager, name, domain, configPath } = p.service;
  if (manager === "launchd")
    return {
      stop: `launchctl bootout ${domain}/${name}`,
      start: `launchctl bootstrap ${domain} ${quote(configPath)}`,
    }[verb];
  const systemctl = manager === "systemd-user" ? "systemctl --user" : "sudo systemctl";
  return {
    stop: `${systemctl} stop ${name}`,
    start: `${systemctl} daemon-reload; ${systemctl} reset-failed ${name}; ${systemctl} start ${name}`,
  }[verb];
}
function proveDarwinImage(output, expected) {
  let record = {};
  const records = [];
  for (const line of output.split("\n").filter(Boolean)) {
    const tag = line[0],
      value = line.slice(1);
    if (tag === "f") {
      records.push(record);
      record = { descriptor: value };
    } else if (["i", "D", "n"].includes(tag)) record[tag] = value;
    else insist(tag === "p", "Unexpected executable image observation");
  }
  records.push(record);
  insist(
    records.some(
      (entry) =>
        entry.descriptor === "txt" &&
        entry.n === expected.path &&
        /^\d+$/.test(entry.i) &&
        /^0x[a-fA-F0-9]+$/.test(entry.D) &&
        BigInt(entry.i) === BigInt(expected.inode) &&
        BigInt(entry.D) === BigInt(expected.device),
    ),
    "Running executable inode/device differs from the staged runtime",
  );
}
// allowStaleConfig: judge only what is running, before the config on disk is made to match it.
async function runtimeIdentity(p, release, service, allowStaleConfig = false) {
  const observed = await service.observe();
  insist(
    observed.active && observed.pid > 0 && (allowStaleConfig || !observed.reloadNeeded),
    "Service is not active with loaded current config",
  );
  const runtimePath = path.join(p.home, "userdata/server-runtime.json");
  regular(runtimePath);
  const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
  insist(
    Number.isInteger(runtime.pid) && runtime.pid > 1,
    "Live service runtime PID is unavailable",
  );
  insist(
    await descendsFrom(runtime.pid, observed.pid),
    "Runtime PID is not in the exact service process tree",
  );
  let executable;
  if (p.platform === "linux") executable = fs.readlinkSync(`/proc/${runtime.pid}/exe`);
  else
    executable = (
      await command("/bin/ps", ["-p", String(runtime.pid), "-o", "comm="])
    ).stdout.trim();
  insist(
    executable === release.executable.path,
    "Running executable path does not match selected runtime",
  );
  if (p.platform === "linux") {
    const disk = fs.statSync(executable),
      live = fs.statSync(`/proc/${runtime.pid}/exe`);
    insist(
      disk.dev === live.dev && disk.ino === live.ino,
      "Running executable inode differs from staged runtime",
    );
  } else {
    const result = await command("/usr/sbin/lsof", [
      "-nP",
      "-a",
      "-p",
      String(runtime.pid),
      "-d",
      "txt",
      "-F",
      "finD",
    ]);
    insist(!result.stderr, "Executable image observation is unavailable");
    const disk = fs.statSync(executable, { bigint: true });
    proveDarwinImage(result.stdout, { path: executable, inode: disk.ino, device: disk.dev });
  }
  const url = new URL(p.descriptorUrl);
  insist(runtime.port === Number(url.port || 80), "Runtime descriptor port differs from plan");
  const lsof = p.platform === "darwin" ? "/usr/sbin/lsof" : "/usr/bin/lsof";
  const listeners = await command(lsof, [
    "-nP",
    "-a",
    "-p",
    String(runtime.pid),
    "-iTCP:" + runtime.port,
    "-sTCP:LISTEN",
    "-Fp",
  ]);
  insist(
    listeners.stdout.split("\n").includes(`p${runtime.pid}`) && !listeners.stderr,
    "Descriptor listener is not owned by runtime PID",
  );
  const response = await fetch(p.descriptorUrl, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  insist(
    response.ok && Number(response.headers.get("content-length") || 0) < 1024 * 1024,
    "Descriptor response failed",
  );
  const descriptor = await response.json();
  insist(
    descriptor.environmentId === p.environmentId && descriptor.serverVersion === release.version,
    "Descriptor environment or exact version mismatch",
  );
  insist(
    (await service.observe()).pid === observed.pid &&
      JSON.parse(fs.readFileSync(runtimePath, "utf8")).pid === runtime.pid,
    "Runtime generation changed during identity proof",
  );
  if (release.payload) verifyPayload(release);
  return {
    managerPid: observed.pid,
    runtimePid: runtime.pid,
    executable,
    executableSha256: hashFile(executable),
    environmentId: descriptor.environmentId,
    serverVersion: descriptor.serverVersion,
  };
}
module.exports = {
  command,
  systemdWords,
  systemdFields,
  combinedConfig,
  resolveServiceUser,
  verifyLiveConfigIdentity,
  validateSystemdConfig,
  validateConfig,
  parseProperties,
  serviceAdapter,
  COMPANIONS,
  isDatabase,
  databaseOf,
  inventory,
  everyFile,
  holdState,
  writerProofReady,
  quiescence,
  byHand,
  proveDarwinImage,
  runtimeIdentity,
};
