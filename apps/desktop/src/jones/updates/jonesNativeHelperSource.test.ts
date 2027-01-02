// oxlint-disable effecttsgo/node-builtin-import -- Synthetic helper filesystem fixture; no live native app is launched.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodeReadline from "node:readline";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { jonesNativeHelperSource as productionNativeHelperSource } from "./jonesNativeHelperSource.ts";
import { hashMacApp } from "./jonesMacStaging.ts";

// These fixtures model filesystem/state recovery. Native signature admission has its
// own command-boundary tests in jonesSigningSource.test.ts.
const jonesNativeHelperSource = productionNativeHelperSource.replace(
  "\nparser = argparse.ArgumentParser()",
  "\nverify_signing_transition = lambda expected, candidate: None\nverify_rollback_signature = lambda expected, retained: None\nparser = argparse.ArgumentParser()",
);

type ExecOptions = Omit<NodeChildProcess.ExecFileSyncOptionsWithStringEncoding, "input"> & {
  readonly input?: string;
};

// Asynchronous equivalents of execFileSync/spawnSync, so independent fixtures can run their
// Python processes concurrently. Same argv, stdin, encoding, timeout and buffer limits; a
// failed command rejects with the exit status and captured output, as execFileSync throws.
function spawnAsync(
  command: string,
  args: ReadonlyArray<string>,
  { input, ...options }: ExecOptions,
): Promise<{
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.execFile(command, args, options, (error, stdout, stderr) => {
      const code = (error as { code?: unknown } | null)?.code;
      resolve({
        status: error ? (typeof code === "number" ? code : null) : 0,
        signal: child.signalCode,
        stdout: String(stdout),
        stderr: String(stderr),
        ...(error && typeof code !== "number" ? { error } : {}),
      });
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}

// Linux only. Each single-threaded interpreter compiles the common prefix once.
// Only a fresh fork executes scenarios, so even monkey patches to stdlib modules,
// process state and open SQLite handles die with the case. Keep standalone CLI
// invocations (including syntax checks and interleaved processes) on execFile.
const pythonWorker = String.raw`
import json, os, select, signal, sys
import argparse, fcntl, hashlib, pathlib, sqlite3, subprocess, time, uuid, shutil, stat, plistlib, struct

definitions = json.loads(sys.stdin.readline())
compiled = compile(definitions, '<jones-native-helper>', 'exec')
base_scope = {'__name__': '__main__'}
exec(compiled, base_scope)

def run(request):
    out, err = os.pipe(), os.pipe()
    pid = os.fork()
    if pid == 0:
        os.dup2(out[1], 1)
        os.dup2(err[1], 2)
        with open(os.devnull) as empty: os.dup2(empty.fileno(), 0)
        for fd in out + err: os.close(fd)
        signal.setitimer(signal.ITIMER_REAL, request['timeout'] / 1000)
        sys.argv = request['args']
        filename = sys.argv[0]
        if filename == '-':
            filename = '<stdin>'
            source = request['input']
        else:
            sys.path[0] = os.path.dirname(filename)
            source = pathlib.Path(filename).read_text()
        if request['suffix'] or source.startswith(definitions):
            scope = base_scope
            scope['__file__'] = filename
            if not request['suffix']: source = source[len(definitions):]
        else:
            scope = {'__name__': '__main__', '__file__': filename}
        exec(compile(source, filename, 'exec'), scope)
        sys.exit(0)

    os.close(out[1])
    os.close(err[1])
    streams = {out[0]: bytearray(), err[0]: bytearray()}
    pending = list(streams)
    while pending:
        for fd in select.select(pending, [], [])[0]:
            block = os.read(fd, 65536)
            if not block:
                pending.remove(fd)
                os.close(fd)
            else:
                streams[fd].extend(block)
                if len(streams[fd]) > request['maxBuffer']:
                    os.kill(pid, signal.SIGKILL)
                    os.waitpid(pid, 0)
                    raise RuntimeError('Python scenario exceeded maxBuffer')
    status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
    return [status, *(data.decode('utf8', 'replace') for data in streams.values())]

for line in sys.stdin:
    print(json.dumps(run(json.loads(line))), flush=True)
`;

const helperDefinitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0]!;
function startWorker() {
  const child = NodeChildProcess.spawn("python3", ["-c", pythonWorker], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  let failure: Error | undefined;
  child.once("error", (error) => {
    failure = error;
  });
  child.stdin.on("error", () => {});
  const lines = NodeReadline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.write(JSON.stringify(helperDefinitions) + "\n");
  shutdown.push(async () => {
    child.stdin.end();
    const code = await closed;
    if (failure) throw failure;
    if (code !== 0) throw new Error(`Python worker exited with status ${code}`);
  });
  return async (
    args: ReadonlyArray<string>,
    { input, timeout, maxBuffer = 1024 * 1024 }: ExecOptions,
  ) => {
    const suffix = input?.startsWith(helperDefinitions) ?? false;
    child.stdin.write(
      JSON.stringify({
        args,
        input: suffix ? input?.slice(helperDefinitions.length) : input,
        suffix,
        timeout,
        maxBuffer,
      }) + "\n",
    );
    const line = await lines.next();
    if (line.done) throw new Error("Python worker closed before returning a result");
    const [status, stdout, stderr] = JSON.parse(line.value) as [number, string, string];
    if (status !== 0)
      throw new Error(`Python scenario exited with status ${status}\n${stderr}\n${stdout}`);
    return stdout;
  };
}

const shutdown: Array<() => Promise<void>> = [];
afterAll(async () => {
  await Promise.all(shutdown.map((close) => close()));
});
const idleWorkers: Array<ReturnType<typeof startWorker>> = [];

async function execFileAsync(
  command: string,
  args: ReadonlyArray<string>,
  options: ExecOptions,
): Promise<string> {
  if (
    HostProcess.Platform.defaultValue() === "linux" &&
    command === "python3" &&
    (args[0] === "-" || args[0]?.endsWith(".py"))
  ) {
    const worker = idleWorkers.pop() ?? startWorker();
    try {
      return await worker(args, options);
    } finally {
      idleWorkers.push(worker);
    }
  }
  const result = await spawnAsync(command, args, options);
  if (result.status === 0 && !result.error) return result.stdout;
  const error = Object.assign(
    result.error ?? new Error(`Command failed: ${[command, ...args].join(" ")}\n${result.stderr}`),
    result,
  );
  throw error;
}

function runPython(
  source: string,
  args: ReadonlyArray<string>,
  options: ExecOptions,
): Promise<string> {
  return execFileAsync("python3", ["-", ...args], { ...options, input: source });
}

const fixtures = new Set<string>();
async function cleanupFixture(root: string): Promise<void> {
  await NodeFSP.rm(root, { recursive: true, force: true });
  fixtures.delete(root);
}
// Every test removes its own fixture in a finally block. Concurrent tests share this module,
// so the safety net for an interrupted test runs once the file's tests have all finished.
afterAll(async () => {
  for (const root of fixtures) await cleanupFixture(root);
});

let fixtureParentPromise: Promise<string> | undefined;
function resolveFixtureParent(): Promise<string> {
  fixtureParentPromise ??= (async () => {
    const fallback = NodePath.join(NodeOS.homedir(), ".cache", "jones-updater-test-fixtures");
    // Avoid ext4 fsync serialization under concurrent Linux tests while keeping
    // "tmp" out of appPath (bundle_identity refuses paths containing "tmp").
    if (HostProcess.Platform.defaultValue() === "linux") {
      const uid = NodeOS.userInfo().uid;
      const shmParent = NodePath.join("/dev/shm", `jones-updater-test-fixtures-${uid}`);
      try {
        await NodeFSP.mkdir(shmParent, { recursive: true, mode: 0o700 });
        const stat = await NodeFSP.lstat(shmParent);
        if (
          !stat.isSymbolicLink() &&
          stat.isDirectory() &&
          stat.uid === uid &&
          (stat.mode & 0o777) === 0o700
        ) {
          const probeDir = await NodeFSP.mkdtemp(NodePath.join(shmParent, "exec-probe-"));
          try {
            const probe = NodePath.join(probeDir, "probe");
            const handle = await NodeFSP.open(probe, "wx", 0o700);
            await handle.close();
            await NodeFSP.access(probe, NodeFSP.constants.W_OK | NodeFSP.constants.X_OK);
            return shmParent;
          } finally {
            await NodeFSP.rm(probeDir, { recursive: true, force: true });
          }
        }
      } catch {
        // Fall back to ~/.cache if /dev/shm is unavailable, read-only, noexec, or unowned.
      }
    }
    await NodeFSP.mkdir(fallback, { recursive: true, mode: 0o700 });
    return fallback;
  })();
  return fixtureParentPromise;
}

async function fixture() {
  const parent = await resolveFixtureParent();
  const directory = await NodeFSP.mkdtemp(NodePath.join(parent, "native-helper-"));
  fixtures.add(directory);
  return { directory, cleanup: () => cleanupFixture(directory) };
}

// Historical candidates have complete preparation and recovery records but no live
// stage/attempt binding. Live activation history remains intact in every fixture.
const historicalWarmFixture = String.raw`
def historical_warm(identifier, prior, template, phase='rolled-back'):
    directory = template.parent / identifier
    selected = dict(staged, handle=identifier)
    historical_claim = preparation_claim(prior, selected['handle'], identifier,
        staging / ('historical-' + identifier + '.json'), '0' * 64)
    historical_intent = dict(intent, transactionId=identifier, expected=prior, staged=selected,
        continuationReceipt=str(directory / 'continuation.json'))
    seed_record(directory / 'prepare-intent.json', historical_claim, True)
    seed_record(directory / 'prepare-dispatched.json', historical_claim, True)
    seed_record(directory / 'continuation.json', dict(historical_claim, prepared=True), True)
    seed_record(directory / 'intent.json', historical_intent, True)
    for name, marker, field in (('previous-pair', 'pair.json', 'expected'), ('advanced-state', 'retained.json', 'previous')):
        if not (template / name).exists(): continue
        shutil.copytree(template / name, directory / name)
        value = read(directory / name / marker)
        value[field] = prior
        seed_record(directory / name / marker, value)
    stable = pathlib.Path(prior['appPath'])
    previous = stable.with_name(stable.name + '.jones-previous-' + prior['generation'])
    if not previous.exists(): shutil.copytree(previous_app, previous)
    seed_record(directory / 'journal.json', {'intent': historical_intent, 'phase': phase,
        'pairedState': str(directory / 'previous-pair'), 'previousBundle': str(previous),
        'incomingBundle': str(stable.with_name(stable.name + '.jones-incoming-' + identifier))}, True)
    return directory
`;

const activationScenario = String.raw`
import atexit
root, fault = pathlib.Path(sys.argv[1]), sys.argv[2]
extended_migration = fault.startswith('extended-')
fault = fault.removeprefix('extended-')
# Fork a clean cross-process SQLite lock probe BEFORE this process opens any SQLite
# connection so libsqlite3's process-global inode table is completely independent.
def _start_lock_probe():
    if not hasattr(os, 'fork'):
        return None
    req_r, req_w = os.pipe()
    res_r, res_w = os.pipe()
    probe_pid = os.fork()
    if probe_pid == 0:
        os.close(req_w)
        os.close(res_r)
        with os.fdopen(req_r, 'r', encoding='utf8') as req_in, os.fdopen(res_w, 'w', encoding='utf8') as res_out:
            for line in req_in:
                target = json.loads(line)
                code, message = 2, ''
                c = None
                try:
                    c = sqlite3.connect(target, timeout=0, isolation_level=None)
                    c.execute('BEGIN EXCLUSIVE')
                    c.execute('ROLLBACK')
                    code = 0
                except sqlite3.OperationalError as error:
                    code, message = 1, str(error)
                except Exception as error:
                    code, message = 2, str(error)
                finally:
                    if c is not None:
                        try: c.close()
                        except Exception: pass
                res_out.write(json.dumps([code, message]) + '\n')
                res_out.flush()
        os._exit(0)
    os.close(req_r)
    os.close(res_w)
    req_out = os.fdopen(req_w, 'w', encoding='utf8')
    res_in = os.fdopen(res_r, 'r', encoding='utf8')
    closed = [False]
    def _close_probe():
        if closed[0]: return
        closed[0] = True
        try: req_out.close()
        except Exception: pass
        try: res_in.close()
        except Exception: pass
        try: os.waitpid(probe_pid, 0)
        except ChildProcessError: pass
    atexit.register(_close_probe)
    def _probe(target):
        req_out.write(json.dumps(str(target)) + '\n')
        req_out.flush()
        reply = res_in.readline()
        if not reply:
            raise RuntimeError('Lock probe exited before returning a result')
        return json.loads(reply)
    return _probe
_lock_probe = _start_lock_probe()
def seed_record(path, value, exclusive=False):
    # These isolated input records have no observer until synchronous setup ends.
    # Restore real fsync before every tested transition and durability fault.
    fsync = os.fsync
    try:
        os.fsync = lambda descriptor: None
        durable(path, value, exclusive)
    finally: os.fsync = fsync
# Exercise the real allocation/release protocol with small fixture-only capacity.
RECOVERY_HEADROOM = 16384
home, profile = root / 'userdata', root / 'profile'
home.mkdir(); profile.mkdir()
database = home / 'state.sqlite'
with sqlite3.connect(database) as db:
    db.execute('CREATE TABLE identity (value TEXT)')
    db.execute("INSERT INTO identity VALUES ('previous-state')")
(home / 'settings.json').write_text('{"fixture":"previous-settings"}')
(profile / 'opaque').write_text('same-host-profile')
previous_app, candidate_app = root / 'Jones Code.app', root / 'candidate.app'
signing_fault = fault == 'installed-signing-refused'
bootstrap_digest_fault = fault in ('bootstrap-digest-unreadable', 'bootstrap-directory-unreadable')
for app in (previous_app, candidate_app):
    (app / 'Contents' / 'Resources').mkdir(parents=True)
    (app / 'Contents' / 'MacOS').mkdir()
    (app / 'Contents' / 'Resources' / 'app.asar').write_text('synthetic-asar')
    (app / 'Contents' / 'MacOS' / 'Jones').write_text('previous-executable' if app == previous_app else 'candidate-executable')
    if signing_fault or bootstrap_digest_fault:
        (app / 'Contents/Info.plist').write_bytes(plistlib.dumps({
            'CFBundleIdentifier': PRODUCTION_BUNDLE_ID,
            'CFBundleExecutable': 'Jones',
            'CFBundleShortVersionString': 'same-preview-version',
        }))
if bootstrap_digest_fault:
    metadata = json.dumps({'version': 'same-preview-version',
        'jonesSource': {'repository': 'Jones-Systems/Jones-Code', 'sha': 'a' * 40, 'tree': 'b' * 40}}).encode()
    header = json.dumps({'files': {'package.json': {'offset': '0', 'size': len(metadata)}}}).encode()
    (previous_app / 'Contents/Resources/app.asar').write_bytes(
        struct.pack('<IIII', 4, len(header) + 8, len(header) + 4, len(header)) + header + metadata)
if fault == 'bootstrap-directory-unreadable':
    unreadable_directory = previous_app / 'Contents/Resources/nested'
    unreadable_directory.mkdir()
    (unreadable_directory / 'payload').write_text('must be included in the bundle digest')
expected = {'protocol': 1, 'owner': 'desktop', 'generation': 'previous', 'transactionId': 'bootstrap',
    'home': str(root), 'databasePath': str(database), 'profile': str(profile), 'environmentId': 'same-environment',
    'appPath': str(previous_app), 'executablePath': str(previous_app / 'Contents/MacOS/Jones'),
    'version': 'same-preview-version', 'sourceSha': 'a' * 40, 'sourceTree': 'b' * 40, 'appDigest': app_digest(previous_app)}
if signing_fault or bootstrap_digest_fault:
    expected['bundleIdentifier'] = PRODUCTION_BUNDLE_ID
if bootstrap_digest_fault: expected.pop('appDigest')
manifest_path = root / 'runtime' / 'jones-active-install.json'
rollback_root = manifest_path.parent / 'jones-rollbacks'
runtime_previous = rollback_root / expected['generation'] / previous_app.name
seed_record(manifest_path, expected, True)
transaction_id = 'e' * 64
tx = root / 'runtime' / 'jones-updates' / 'transactions' / transaction_id
tx.mkdir(parents=True)
payload = root / 'native.dmg'; payload.write_text('synthetic-qualified-dmg')
(root / 'github-artifact.zip').write_text('synthetic-qualified-zip')
candidate = {'repository': 'Jones-Systems/Jones-Code', 'source': 'c' * 40, 'tree': 'd' * 40,
    'installedSource': expected['sourceSha'], 'artifactDigest': digest(root / 'github-artifact.zip')}
staged = {'handle': 'f' * 64, 'receiptPath': str(root / 'mac-app-receipt.json'),
    'appPath': str(candidate_app), 'executablePath': str(candidate_app / 'Contents/MacOS/Jones'),
    'version': expected['version'], 'sourceSha': candidate['source'], 'sourceTree': candidate['tree'],
    'appDigest': app_digest(candidate_app), 'asarDigest': digest(candidate_app / 'Contents/Resources/app.asar'),
    'executableDigest': digest(candidate_app / 'Contents/MacOS/Jones'), 'startupGateProtocol': 1}
if 'bundleIdentifier' in expected: staged['bundleIdentifier'] = expected['bundleIdentifier']
if fault == 'candidate-gate-missing': staged.pop('startupGateProtocol')
if fault == 'candidate-gate-wrong': staged['startupGateProtocol'] = 2
if fault == 'candidate-gate-boolean': staged['startupGateProtocol'] = True
seed_record(staged['receiptPath'], {'app': staged, 'candidate': candidate,
    'artifact': {'candidate': candidate, 'payloadPath': str(payload), 'receipt': {'sha256': digest(payload)}}}, True)
staging = manifest_path.parent / 'jones-updates' / 'staging'; staging.mkdir()
selection_path = staging / (expected['sourceSha'] + '-' + 'e' * 64 + '.json')
selection = {'schema': 1, 'source': 'jones-actions', 'home': expected['home'], 'profile': expected['profile'],
             'currentVersion': expected['version'], 'installedSource': expected['sourceSha'], 'active': expected,
             'artifactDirectory': str(root / 'artifact'), 'app': staged}
seed_record(selection_path, selection, True)
selection_digest = digest(selection_path)
claim = preparation_claim(expected, staged['handle'], transaction_id, selection_path, selection_digest)
attempt_key = hashlib.sha256((str(selection_path) + '\n' + selection_digest).encode()).hexdigest()
attempt_path = manifest_path.parent / 'jones-updates' / 'attempt-selections' / (attempt_key + '.json')
seed_record(attempt_path, {'protocol': 1, 'transactionId': transaction_id, 'stagedHandle': staged['handle'], 'selectionPath': str(selection_path), 'selectionSha256': selection_digest, 'expected': expected}, True)
seed_record(tx / 'prepare-intent.json', claim, True)
seed_record(tx / 'prepare-dispatched.json', claim, True)
continuation = dict(claim, prepared=True)
seed_record(tx / 'continuation.json', continuation, True)
intent = {'protocol': 1, 'transactionId': transaction_id, 'expected': expected, 'staged': staged,
    'continuationReceipt': str(tx / 'continuation.json'), 'processes': [{'pid': 123, 'identity': 'owned-native-process'}],
    'listener': 'http://127.0.0.1:3777'}
seed_record(tx / 'intent.json', intent, True)
launch_services_available = lambda: True
def launch_services(request): raise AssertionError('Unexpected real launch request')
events = []
authority_state = 'active'
def persisted_transition(operation, guard=None):
    request = {'operation': operation, 'directory': str(root / 'native-store-authority'), 'environmentId': expected['environmentId'], 'databasePath': str(database), 'guard': guard}
    script = "import fs from 'node:fs'; const m=await import(process.argv[1]); const r=JSON.parse(fs.readFileSync(0,'utf8')); const v=r.operation==='initialize'?m.initializeNativeStoreAuthority(r.directory,r.environmentId):r.operation==='fence'?m.fenceNativeAuthorityRestore(r.directory,r.environmentId):m.advanceNativeAuthorityRestore(r.directory,r.environmentId,r.databasePath,r.guard); process.stdout.write(JSON.stringify(v));"
    result = subprocess.run([sys.argv[3], '--input-type=module', '-e', script, sys.argv[4]], input=json.dumps(request).encode(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5, check=True)
    return json.loads(result.stdout)
if fault == 'authority-advance-lost': persisted_transition('initialize')
restore_guard = {'kind': 'fenced', 'environmentId': expected['environmentId'], 'authorityNamespace': 't3-native:11111111-1111-4111-8111-111111111111', 'storeGeneration': 3, 'transitionId': '22222222-2222-4222-8222-222222222222', 'recordSha256': 'a' * 64}
def synthetic_transition(active, selected, operation, guard=None):
    global authority_state
    assert selected == staged
    # The real home/profile exclusion transactions must remain held at BOTH boundaries.
    for path, scope in native_writer_lease_paths(active):
        if _lock_probe is not None:
            probe_status, probe_err = _lock_probe(path)
            assert probe_status == 1 and 'database is locked' in probe_err, 'Native writer exclusion released before transition'
        else:
            probe = "import sqlite3,sys; c=sqlite3.connect(sys.argv[1],timeout=0,isolation_level=None); c.execute('BEGIN EXCLUSIVE')"
            result = subprocess.run([sys.executable, '-c', probe, str(path)], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            assert result.returncode != 0 and b'database is locked' in result.stderr, 'Native writer exclusion released before transition'
    events.append('authority-' + operation)
    if operation == 'fence':
        assert events.count('authority-fence') == 1
        authority_state = 'fenced'
        if fault == 'authority-fence-lost': raise RuntimeError('Lost fence response')
        if fault == 'authority-advance-lost': return persisted_transition('fence')
        return {'kind': 'absent'} if fault == 'authority-absent' else restore_guard
    assert events.count('authority-advance') == 1
    assert read(tx / 'advanced-state-authority-guard.json')['guard'] == guard
    assert (tx / 'advanced-state/retained.json').exists()
    with sqlite3.connect(database) as db:
        assert db.execute('SELECT value FROM identity').fetchone()[0] == 'previous-state'
    if fault == 'authority-advance-failed': raise RuntimeError('Failed advance')
    authority_state = 'active'
    if fault == 'authority-advance-lost':
        committed = persisted_transition('advance', guard)
        assert committed['state'] == 'active' and committed['store_generation'] == guard['storeGeneration'] + 1 and committed['transition_id'] is None
        raise RuntimeError('Lost committed advance response')
    return {'protocol': 1, 'operation': 'advance', 'state': 'absent'} if guard == {'kind': 'absent'} else {'protocol': 1, 'operation': 'advance', 'state': 'advanced', 'authorityNamespace': guard['authorityNamespace'], 'storeGeneration': guard['storeGeneration'] + 1}
native_authority_transition = synthetic_transition
native_state_rename = os.rename
def observed_state_rename(source, target):
    if pathlib.Path(source) == database:
        assert authority_state == 'fenced'
        assert (tx / 'advanced-state-authority-guard.json').exists()
        events.append('first-database-replacement')
    return native_state_rename(source, target)
os.rename = observed_state_rename
native_storage_preflight = storage_preflight
def synthetic_storage_preflight(active, candidate, transaction, clone_required=False):
    events.append('storage-preflight')
    if fault == 'storage-refused': raise RuntimeError('Insufficient recovery capacity.')
    native_space = os.statvfs
    os.statvfs = lambda path: type('Space', (), {'f_bavail': 1 << 50, 'f_frsize': 1})()
    try: return native_storage_preflight(active, candidate, transaction, clone_required)
    finally: os.statvfs = native_space
storage_preflight = synthetic_storage_preflight
if fault == 'reserve-denied':
    def reserve_recovery_capacity(*args): raise OSError('Synthetic ENOSPC before shutdown')
if fault == 'reserve-release-failed':
    def release_recovery_reserve(*args): raise OSError('Synthetic uncertain reserve release')
native_exclusion = acquire_writer_exclusion
def synthetic_exclusion(active):
    if fault == 'recovery-lease-busy' and 'candidate-launch' in events: raise RuntimeError('Synthetic competing writer')
    connections = native_exclusion(active)
    events.append('exclusive-writers')
    return connections
acquire_writer_exclusion = synthetic_exclusion
native_capacity = recovery_capacity_before_restore
def synthetic_capacity(active, pair):
    events.append('recovery-capacity')
    if fault != 'recovery-space-missing': return native_capacity(active, pair)
    native_space = os.statvfs
    os.statvfs = lambda path: type('Space', (), {'f_bavail': 0, 'f_frsize': 1})()
    try: return native_capacity(active, pair)
    finally: os.statvfs = native_space
recovery_capacity_before_restore = synthetic_capacity
if fault == 'stable-digest-changed':
    (previous_app / 'Contents/MacOS/Jones').write_text('substituted-binary')
if fault == 'bootstrap-digest-unreadable':
    bundle_identity(expected)
    native_digest = digest
    def unreadable_executable(path):
        if pathlib.Path(path) == previous_app / 'Contents/MacOS/Jones':
            events.append('installed-digest-refused')
            raise OSError('Synthetic installed executable read failure')
        return native_digest(path)
    digest = unreadable_executable
if fault == 'bootstrap-directory-unreadable':
    bundle_identity(expected)
    def deny_listing(list_directory):
        def list_readable_directory(path='.'):
            if isinstance(path, (str, os.PathLike)) and pathlib.Path(path) == unreadable_directory:
                events.append('installed-digest-refused')
                raise PermissionError('Synthetic installed directory enumeration failure')
            return list_directory(path)
        return list_readable_directory
    os.scandir = deny_listing(os.scandir)
    os.listdir = deny_listing(os.listdir)
if signing_fault:
    from types import SimpleNamespace
    native_run = subprocess.run
    def signing_run(argv, **kwargs):
        if argv[0] not in ('/usr/bin/codesign', '/usr/bin/xcrun', '/usr/sbin/spctl'):
            return native_run(argv, **kwargs)
        refusal = argv[0] == '/usr/bin/codesign' and argv[-1] == str(previous_app)
        if refusal: events.append('installed-signature-refused')
        return SimpleNamespace(returncode=int(refusal), stdout='', stderr='')
    subprocess.run = signing_run
if fault in ('bundle-denied', 'bundle-second-rename-denied', 'rollback-first-rename-denied', 'rollback-second-rename-denied'):
    native_rename = os.rename
    def denied_rename(source, target):
        source = pathlib.Path(source)
        if (fault == 'bundle-denied' and source == previous_app) or (fault == 'bundle-second-rename-denied' and '.jones-incoming-' in source.name):
            raise PermissionError('App Management denied bundle replacement')
        if 'candidate-launch' in events and ((fault == 'rollback-first-rename-denied' and source == previous_app) or (fault == 'rollback-second-rename-denied' and source == runtime_previous)):
            raise PermissionError('App Management denied bundle rollback')
        return native_rename(source, target)
    os.rename = denied_rename
native_stop = lambda proofs: events.append('stop:' + str(len(proofs)))
def synthetic_stop(proofs):
    native_stop(proofs)
    if 'candidate-launch' in events:
        assert (tx / 'recovery-reserve.bin').exists(), 'Bulk reserve released before candidate shutdown'
    if fault == 'state-grew': (home / 'desktop-settings.json').write_bytes(bytes(RECOVERY_HEADROOM))
    for proof in proofs:
        if proof.get('pid') == 654: alive(proof)
    if fault == 'binding-recovery-eperm' and 'candidate-launch' in events:
        raise KernelProcessError('process-inspection-failed', 'proc_pidpath', 1)
    if fault == 'candidate-stop' and proofs and proofs[0]['pid'] == 456:
        raise RuntimeError('Writer quiescence could not be proved.')
stop_exact = synthetic_stop
prove_quiescence = lambda active: events.append('quiescence')
if fault == 'old-quiescence':
    def fail_quiescence(active): raise RuntimeError('Old native writers remain.')
    prove_quiescence = fail_quiescence
native_pair = pair_state
def synthetic_pair(active, directory, clone_required=False):
    events.append('pair')
    if fault in ('snapshot-failed', 'snapshot-restart-refused'): raise RuntimeError('Profile snapshot did not complete.')
    return native_pair(active, directory, clone_required)
pair_state = synthetic_pair
if fault.startswith('control-') or fault in ('slow-migration', 'trial-timeout', 'trial-exit'):
    # Use one time domain across candidate launch, journal I/O and polling.
    time.monotonic = lambda: 0
def synthetic_launch(active, descriptor=None):
    if descriptor is None:
        events.append('restart-previous')
        if fault in ('restart-refused', 'snapshot-restart-refused'): raise RuntimeError('Synthetic relaunch refusal')
        if fault == 'relaunch-eperm': raise KernelProcessError('process-inspection-failed', 'proc_pidpath', 1)
        return {'pid': 789, 'startSec': 102, 'startUsec': 0, 'executable': active['executablePath']}
    events.append('candidate-launch')
    assert (tx / 'previous-pair' / 'pair.json').exists()
    with sqlite3.connect(database) as db: db.execute("UPDATE identity SET value='advanced-state'")
    (home / 'settings.json').write_text('{"fixture":"candidate-settings"}')
    (profile / 'opaque').write_text('advanced-profile')
    if fault in ('retained-removed', 'retained-changed'):
        retained = runtime_previous
        if fault == 'retained-removed': shutil.rmtree(retained)
        else: (retained / 'Contents/MacOS/Jones').write_text('substituted-binary')
    if fault == 'untracked-launch': raise RuntimeError('Candidate identity was not captured.')
    wanted = read(descriptor)
    receipt = {key: wanted[key] for key in ('protocol', 'startupGateProtocol', 'transactionId', 'stagedHandle', 'home', 'databasePath', 'profile', 'environmentId', 'version', 'sourceSha', 'sourceTree', 'listener')}
    receipt['resumeHeld'] = True
    receipt['backendProcess'] = {'pid': 654, 'identity': 'tracked-native-backend'}
    if fault == 'legacy-receipt':
        for key in ('protocol', 'startupGateProtocol', 'sourceTree'): receipt.pop(key)
    if fault == 'gate-mismatch': receipt['startupGateProtocol'] = 2
    if fault == 'gate-boolean': receipt['startupGateProtocol'] = True
    if fault == 'protocol-mismatch': receipt['protocol'] = 2
    if fault == 'tree-mismatch': receipt['sourceTree'] = 'wrong-tree'
    if fault == 'version-mismatch': receipt['version'] = 'wrong-version'
    if fault == 'listener-mismatch': receipt['listener'] = 'http://127.0.0.1:4777'
    if fault == 'invalid-backend': receipt['backendProcess'] = {'pid': True, 'identity': 'unqualified-process'}
    if fault == 'kernel-receipt': receipt['backendProcess'] = {'pid': 654, 'startSec': 101, 'startUsec': 0, 'executable': '/synthetic/backend'}
    if fault.startswith('missing-'): receipt.pop(fault.removeprefix('missing-'))
    if fault in ('trial-mismatch', 'restart-refused', 'relaunch-eperm', 'candidate-stop', 'resume-dispatched', 'reserve-release-failed', 'recovery-space-missing', 'recovery-lease-busy', 'retained-removed', 'retained-changed', 'rollback-first-rename-denied', 'rollback-second-rename-denied', 'copy-removal-failed'): receipt['sourceSha'] = 'wrong-source'
    if fault.startswith('authority-'): receipt['sourceSha'] = 'wrong-source'
    if fault == 'resume-dispatched': durable(tx / 'resume-dispatched.json', {'uncertain': True}, True)
    if fault.startswith('control-'):
        clock = [0]
        time.monotonic = lambda: clock[0]
        def advance_control(delay):
            assert 0 < delay <= 0.1
            if fault == 'control-stop-unknown':
                clock[0] = 1
                durable(tx / 'trial-receipt.json', dict(receipt, startupGateProtocol=False), True)
            elif fault == 'control-stop-waiting':
                raise AssertionError('Accepted stop did not interrupt waiting')
            else:
                clock[0] += 1
                if clock[0] == 2: durable(tx / 'trial-receipt.json', receipt, True)
        time.sleep = advance_control
        native_poll = MigrationTrial.poll
        def inject(trial):
            assert trial.initial == 1
            action = 'extend' if fault == 'control-extend' else 'stop'
            if fault == 'control-expire-validating':
                clock[0] = 1
            elif (clock[0] == 0 and fault in ('control-extend', 'control-stop-waiting', 'control-stop-unknown')) or fault == 'control-stop-validated':
                import socket
                with socket.socket(socket.AF_UNIX) as client:
                    client.settimeout(1)
                    client.connect(str(trial.path))
                    request = dict(trial.binding, protocol=1, action=action, requestId='owner')
                    if action == 'extend': request.update(seconds=2)
                    else: request.update(confirm=True)
                    client.sendall(json.dumps(request).encode() + b'\n')
                    native_poll(trial)
                    response = json.loads(client.recv(16384))
                    assert response['result'] == 'accepted' and response['stopAccepted'] == (action == 'stop')
                    events.append('accepted-' + action)
                    if fault == 'control-stop-unknown': advance_control(0.1)
            else: native_poll(trial)
        MigrationTrial.poll = inject
        if fault == 'control-expire-launching':
            clock[0] = 1
        if fault in ('control-stop-validated', 'control-expire-validating', 'control-expire-launching'):
            durable(tx / 'trial-receipt.json', receipt, True)
    elif fault in ('slow-migration', 'trial-timeout', 'trial-exit'):
        elapsed = 0
        def advance_trial(delay):
            nonlocal elapsed
            assert 0 < delay <= 1, 'A stopped candidate must be noticed promptly'
            assert not (tx / 'commit-grant.json').exists() and read(manifest_path) == expected
            elapsed += 60
            if elapsed > (1800 if extended_migration else 900): raise AssertionError('Trial exceeded its startup budget')
            if fault == 'slow-migration' and elapsed == (1200 if extended_migration else 720):
                durable(tx / 'trial-receipt.json', receipt, True)
        time.monotonic = lambda: elapsed
        time.sleep = advance_trial
    else:
        durable(tx / 'trial-receipt.json', receipt, True)
    return {'pid': 456, 'startSec': 100, 'startUsec': 0, 'executable': active['executablePath']}
launch = synthetic_launch
staged_copy_path = previous_app.with_name(previous_app.name + '.jones-incoming-' + transaction_id)
if fault == 'copy-occupied':
    staged_copy_path.mkdir()
    (staged_copy_path / 'keep').write_text('not-this-update')
if fault == 'copy-partial':
    native_clone = clone_tree
    def partial_clone(source, destination, *args, **kwargs):
        if pathlib.Path(destination) != staged_copy_path: return native_clone(source, destination, *args, **kwargs)
        (staged_copy_path / 'Contents').mkdir(parents=True)
        (staged_copy_path / 'Contents/partial').write_text('partial')
        events.append('copy-stopped')
        raise OSError('Synthetic copy failure')
    clone_tree = partial_clone
if fault == 'copy-removal-failed':
    native_removal = remove_retention_tree
    def refused_removal(path, *args, **kwargs):
        if path != staged_copy_path: return native_removal(path, *args, **kwargs)
        assert read(tx / 'journal.json')['phase'] == 'rolled-back'
        events.append('copy-removal-refused')
        raise PermissionError('Synthetic removal refusal')
    remove_retention_tree = refused_removal
def synthetic_identity(pid, deadline=None):
    events.append('identity:' + str(pid))
    if pid == 654:
        if fault == 'dead-backend': return None
        if fault == 'changed-backend': return 'reused-backend-pid'
        return 'tracked-native-backend'
    if pid == 456: return 'tracked-native-app'
    return None
process_identity = synthetic_identity
process_start = lambda pid, deadline=None: ('S', '')
def synthetic_kernel_sample(pid):
    events.append('identity:' + str(pid))
    if pid == 654:
        if fault == 'dead-backend': raise KernelProcessError('process-exited', 'proc_pidinfo', 3)
        if fault in ('binding-eperm', 'binding-recovery-eperm'): raise KernelProcessError('process-inspection-failed', 'proc_pidinfo', 1)
        start = int(time.time()) + 100 if fault == 'changed-backend' else (99 if fault == 'backend-before-candidate' else 101)
        return {'pid': pid, 'startSec': start, 'startUsec': 0, 'executable': '/synthetic/backend'}, 999 if fault == 'backend-parent' else 456
    if pid == 456 and (fault == 'candidate-gone' or (fault == 'trial-exit' and time.monotonic() >= 120)):
        raise KernelProcessError('process-exited', 'proc_pidinfo', 3)
    return {'pid': pid, 'startSec': 100, 'startUsec': 0, 'executable': expected['executablePath']}, 1
kernel_process_sample = synthetic_kernel_sample
kernel_process_identity = lambda pid: synthetic_kernel_sample(pid)[0]
native_durable = durable
syncing_marker = None
def synthetic_durable(destination, value, exclusive=False):
    global syncing_marker
    destination = pathlib.Path(destination)
    if fault == 'resume-grant' and destination.name == 'commit-grant.json': raise RuntimeError('Dispatch outcome uncertain.')
    if destination == manifest_path and value['sourceSha'] == staged['sourceSha']:
        assert events[-1] == 'identity:654'
        events.append('manifest-commit')
    try:
        syncing_marker = destination.name
        native_durable(destination, value, exclusive)
    finally: syncing_marker = None
    if fault == 'commit-uncertain' and destination == manifest_path and value['sourceSha'] == staged['sourceSha']:
        raise RuntimeError('Commit readback interrupted.')
durable = synthetic_durable
native_fsync = os.fsync
def failing_fsync(fd):
    if stat.S_ISDIR(os.fstat(fd).st_mode) and ((fault == 'authority-guard-sync' and syncing_marker == 'advanced-state-authority-guard.json') or (fault == 'authority-retention-sync' and syncing_marker == 'retained.json')):
        raise OSError('Synthetic directory fsync failure')
    return native_fsync(fd)
os.fsync = failing_fsync
if fault in ('interrupted-trial', 'interrupted-rollback', 'interrupted-resume'):
    phase = {'interrupted-trial': 'trial', 'interrupted-rollback': 'rollback-intent', 'interrupted-resume': 'resume-intent'}[fault]
    durable(tx / 'journal.json', {'intent': intent, 'phase': phase}, True)
if fault in ('stale-home', 'candidate-gate-missing', 'candidate-gate-wrong', 'candidate-gate-boolean'):
    if fault == 'stale-home':
        changed = dict(expected, home='wrong-home')
        durable(manifest_path, changed)
    try: activate(tx / 'intent.json')
    except RuntimeError: pass
    else: raise RuntimeError('Unqualified candidate or home was accepted.')
    assert events == []
    assert not (tx / 'previous-pair').exists()
    assert not (tx / 'trial-descriptor.json').exists()
    assert not (tx / 'commit-grant.json').exists()
    if fault != 'stale-home': assert read(manifest_path) == expected
    print(json.dumps({'phase': 'refused', 'events': events}))
else:
    if extended_migration or fault.startswith('control-'):
        from types import SimpleNamespace
        sys.argv = ['helper', '--manifest', str(manifest_path), '--activate', str(tx / 'intent.json')]
        sys.argv += ['--extended-migration'] if extended_migration else ['--migration-seconds', '1']
        # Only the CLI sees Darwin and a stable bundle. State recovery uses the real fixture platform.
        cli = dict(globals(), sys=SimpleNamespace(platform='darwin'), bundle_identity=lambda active: None)
        exec(${JSON.stringify(jonesNativeHelperSource.slice(jonesNativeHelperSource.indexOf("\nparser = argparse.ArgumentParser()")))}, cli)
    else:
        activate(tx / 'intent.json')
    journal = read(tx / 'journal.json')
    with sqlite3.connect(database) as db: state = db.execute('SELECT value FROM identity').fetchone()[0]
    if fault in ('retained-removed', 'retained-changed', 'rollback-first-rename-denied', 'rollback-second-rename-denied'):
        assert state == 'advanced-state'
        assert (tx / 'previous-pair' / 'pair.json').exists()
        assert 'authority-fence' not in events
        assert 'restart-previous' not in events
        if fault == 'rollback-second-rename-denied':
            assert not previous_app.exists()
            incoming = previous_app.with_name(previous_app.name + '.jones-incoming-' + transaction_id)
            assert app_digest(incoming) == staged['appDigest']
        else:
            assert app_digest(previous_app) == staged['appDigest']
    if signing_fault: assert app_digest(staged_copy_path) == staged['appDigest'], 'A blocked update lost its staged copy'
    if fault == 'stable-digest-changed' or bootstrap_digest_fault or signing_fault:
        assert 'restart-previous' not in events
        assert 'candidate-launch' not in events
        assert state == 'previous-state'
        assert (home / 'settings.json').read_text() == '{"fixture":"previous-settings"}'
        assert 'authority-fence' not in events
        assert (tx / 'recovery-reserve.bin').exists()
        assert (tx / 'previous-pair/pair.json').exists() == signing_fault
        if bootstrap_digest_fault: assert 'installed-digest-refused' in events
        if signing_fault: assert 'installed-signature-refused' in events
    if fault in ('storage-refused', 'reserve-denied'):
        assert events == ['storage-preflight', 'identity:123', 'restart-previous']
        assert state == 'previous-state'
        assert read(manifest_path) == expected
        assert not (tx / 'previous-pair').exists()
        assert not (tx / 'trial-descriptor.json').exists()
        assert previous_app.joinpath('Contents/MacOS/Jones').read_text() == 'previous-executable'
    if fault in ('trial-timeout', 'trial-exit'):
        assert not (tx / 'commit-grant.json').exists() and read(manifest_path) == expected
        if fault == 'trial-exit':
            assert time.monotonic() == 120 and 'Candidate app stopped' in journal['message']
        else:
            assert time.monotonic() == (1800 if extended_migration else 900) and 'Candidate did not prove native readiness' in journal['message']
    if fault.startswith('control-'):
        if fault == 'control-extend':
            assert 'accepted-extend' in events and time.monotonic() == 2
        else:
            assert read(manifest_path) == expected and 'manifest-commit' not in events
            assert not (tx / 'commit-grant.json').exists()
            if fault in ('control-expire-validating', 'control-expire-launching'):
                assert 'Candidate did not prove native readiness' in journal['message']
            else:
                assert 'accepted-stop' in events
                if fault != 'control-stop-unknown': assert 'Owner requested migration stop' in journal['message']
            if fault in ('control-stop-validated', 'control-expire-validating', 'control-expire-launching'):
                assert 'stop:2' in events and journal['backendWriter']['pid'] == 654
            if fault == 'control-stop-unknown': assert 'authority-fence' not in events and 'backendWriter' not in journal
    if fault in ('success', 'slow-migration', 'control-extend'):
        activate(tx / 'intent.json')
        assert events.count('candidate-launch') == 1
        descriptor = read(tx / 'trial-descriptor.json')
        grant = read(tx / 'commit-grant.json')
        fields = ('protocol', 'startupGateProtocol', 'transactionId', 'stagedHandle', 'home', 'databasePath', 'profile', 'environmentId', 'version', 'sourceSha', 'sourceTree', 'listener')
        assert descriptor['startupGateProtocol'] == 1
        assert grant == dict(generation=descriptor['transactionId'], **{key: descriptor[key] for key in fields})
        assert read(manifest_path)['sourceSha'] == staged['sourceSha']
        assert read(manifest_path)['appPath'] == expected['appPath']
        assert pathlib.Path(read(manifest_path)['executablePath']).read_text() == 'candidate-executable'
        assert journal['previousBundle'] == str(runtime_previous)
        assert runtime_previous.joinpath('Contents/MacOS/Jones').read_text() == 'previous-executable'
        assert stat.S_IMODE(rollback_root.stat().st_mode) == stat.S_IMODE(runtime_previous.parent.stat().st_mode) == 0o700
        marker = rollback_root / '.metadata_never_index'
        assert marker.is_file() and not marker.is_symlink() and marker.read_bytes() == b''
        assert not os.path.lexists(previous_app.with_name(previous_app.name + '.jones-previous-' + expected['generation']))
        assert not os.path.lexists(journal['incomingBundle'])
        assert journal['recoveryReserves']
        assert all(not pathlib.Path(reserve['path']).exists() for reserve in journal['recoveryReserves']), 'Successful activation retained recovery reserves'
    if fault.startswith('missing-') or fault in ('legacy-receipt', 'gate-mismatch', 'gate-boolean', 'protocol-mismatch', 'tree-mismatch', 'version-mismatch', 'listener-mismatch', 'invalid-backend', 'dead-backend', 'changed-backend'):
        assert read(manifest_path) == expected
        assert not (tx / 'commit-grant.json').exists()
        assert 'manifest-commit' not in events
    if fault in ('dead-backend', 'changed-backend'):
        assert 'stop:1' in events
        assert 'stop:2' not in events
        assert events.count('quiescence') >= 3
    if fault in ('invalid-backend', 'missing-backendProcess'):
        assert 'identity:654' not in events
        assert 'identity:True' not in events
        assert 'stop:2' not in events
    if journal['phase'] == 'rolled-back':
        # A later approved cleanup may remove exactly the database files this rollback left behind.
        left = set_aside(tx, expected)
        assert {key: value for key, value in journal.items() if key == 'setAside'} == left, (journal, left)
        if (tx / 'advanced-state').exists(): assert left['setAside']['directory'] == 'advanced-state' and left['setAside']['files'][0]['name'] == 'state.sqlite'
        assert state == 'previous-state'
        assert (home / 'settings.json').read_text() == '{"fixture":"previous-settings"}'
        assert (profile / 'opaque').read_text() == ('advanced-profile' if 'candidate-launch' in events else 'same-host-profile')
        assert previous_app.joinpath('Contents/MacOS/Jones').read_text() == 'previous-executable'
        assert not os.path.lexists(runtime_previous.parent)
        # A settled rollback leaves no second app beside the installed one, except what it did not make or could not remove.
        if fault == 'copy-occupied': assert (staged_copy_path / 'keep').read_text() == 'not-this-update'
        elif fault == 'copy-removal-failed': assert app_digest(staged_copy_path) == staged['appDigest'] and events.count('copy-removal-refused') == 1
        else: assert not os.path.lexists(staged_copy_path), 'A settled rollback left its staged copy beside the app'
        if fault in ('copy-partial', 'copy-occupied'): assert events[-1] == 'restart-previous' and 'candidate-launch' not in events
        if fault == 'copy-partial': assert 'copy-stopped' in events
        if fault == 'copy-removal-failed': assert events[-1] == 'restart-previous' and 'relaunch' not in journal
        if 'preEffect' not in journal and fault not in ('snapshot-failed', 'snapshot-restart-refused', 'state-grew'):
            with sqlite3.connect(tx / 'advanced-state' / 'state.sqlite') as db:
                assert db.execute('SELECT value FROM identity').fetchone()[0] == ('previous-state' if fault.startswith('bundle-') else 'advanced-state')
        else:
            assert 'candidate-launch' not in events
    if fault in ('restart-refused', 'snapshot-restart-refused'):
        assert journal['phase'] == 'rolled-back', journal
        assert events.count('restart-previous') == 1
        assert journal['relaunch'] == 'failed'
        assert ('Jones Code was not reopened automatically: Native reopen could not be proved.' if 'preEffect' in journal else 'Jones Code was not reopened automatically: Synthetic relaunch refusal') in journal['message']
    if journal['phase'] == 'blocked' and 'candidate-launch' in events:
        assert state == ('previous-state' if fault in ('authority-retention-sync', 'authority-advance-failed', 'authority-advance-lost') else 'advanced-state')
        assert (tx / 'previous-pair' / 'state.sqlite').exists() == (fault not in ('authority-retention-sync', 'authority-advance-failed', 'authority-advance-lost'))
        assert 'restart-previous' not in events
        if fault != 'recovery-space-missing' and not fault.startswith('authority-'): assert (tx / 'recovery-reserve.bin').exists()
    if fault == 'recovery-space-missing':
        assert not (tx / 'advanced-state').exists()
        assert 'available 0 bytes' in journal['message'] and 'needed ' in journal['message']
        assert events[-1] == 'recovery-capacity'
        assert events.index('stop:1', events.index('candidate-launch') + 1) > events.index('candidate-launch')
        assert events[-2] == 'exclusive-writers'
    if fault.startswith('authority-'):
        assert events.count('authority-fence') == 1
        if fault in ('authority-fence-lost', 'authority-guard-sync'):
            assert 'first-database-replacement' not in events
            assert 'authority-advance' not in events
        elif fault == 'authority-retention-sync': assert 'authority-advance' not in events
        else:
            assert events.index('authority-fence') < events.index('first-database-replacement') < events.index('authority-advance')
            assert events.count('authority-advance') == 1
        if journal['phase'] == 'blocked':
            assert 'restart-previous' not in events
            assert authority_state == ('active' if fault == 'authority-advance-lost' else 'fenced')
        else: assert events.index('authority-advance') < events.index('restart-previous')
    if journal['phase'] == 'rolled-back': assert not (tx / 'recovery-reserve.bin').exists()
    print(json.dumps({'phase': journal['phase'], 'events': events, 'state': state}))
`;

const manualInstallSetup = String.raw`
manual_fault = sys.argv[3]
launch_services_available = lambda: manual_fault != 'launch-unavailable'
# Synthetic captured PIDs are not live kernel processes; process preflight has its own tests.
manual_process_preflight = lambda expected, proofs: None
# A completed old transaction remains historical; manual adoption creates no warm transaction.
durable(tx / 'journal.json', {'intent': intent, 'phase': 'resumed'}, True)
installed = dict(expected, version='old-13', sourceSha='3' * 40, sourceTree='4' * 40,
                 bundleIdentifier='com.jones.code')
candidate = dict(staged, version='new-16', bundleIdentifier='com.jones.code')
for value in (installed, candidate):
    app = pathlib.Path(value['appPath'])
    with open(app / 'Contents/Info.plist', 'wb') as stream:
        plistlib.dump({'CFBundleIdentifier': value['bundleIdentifier'], 'CFBundleExecutable': 'Jones',
                      'CFBundleShortVersionString': value['version']}, stream)
    payload = json.dumps({'version': value['version'], 'jonesSource': {
        'repository': 'Jones-Systems/Jones-Code', 'sha': value['sourceSha'], 'tree': value['sourceTree']}}).encode()
    header = json.dumps({'files': {'package.json': {'offset': '0', 'size': len(payload)}}}).encode()
    (app / 'Contents/Resources/app.asar').write_bytes(
        struct.pack('<IIII', 4, len(header) + 8, len(header) + 4, len(header)) + header + payload)
    value['appDigest'] = app_digest(app)
plan = {'protocol': 1, 'restart': 'ordinary', 'expectedManifestSha256': digest(manifest_path),
        'installed': installed, 'candidate': candidate,
        'artifact': {'path': str(root / 'native.dmg'), 'sha256': digest(root / 'native.dmg')},
        'processes': [{'pid': 123, 'identity': 'captured-old-process'}]}
plan_path = root / 'manual-plan.json'
`;

const cloneRequiredManualScenario = String.raw`
import ctypes, errno
from types import SimpleNamespace
for suffix in ('-wal', '-shm'): pathlib.Path(str(database) + suffix).write_bytes(('previous' + suffix).encode())
originals = {path.name: path.read_bytes() for path in [database, pathlib.Path(str(database) + '-wal'), pathlib.Path(str(database) + '-shm'), home / 'settings.json']}
plan['stateRecovery'] = 'clone-required'
clone_required = manual_fault != 'plan-only'
if manual_fault == 'flag-only': del plan['stateRecovery']
if manual_fault == 'unknown-policy': plan['stateRecovery'] = 'copy-allowed'
durable(plan_path, plan, True)
plan_hash = digest(plan_path)
original_manifest = manifest_path.read_bytes()
events, clone_calls = [], []
process_identity = lambda pid: None
stop_exact = lambda proofs: events.append('stopped')
prove_quiescence = lambda active: events.append('quiescent')
native_run, native_copy2 = subprocess.run, shutil.copy2
def no_fallback_run(command, *args, **kwargs):
    assert command[:3] != ['/bin/cp', '-c', '-p'], 'Strict recovery used cp fallback'
    return native_run(command, *args, **kwargs)
def no_recovery_copy(source, target, *args, **kwargs):
    assert 'previous-pair' not in pathlib.Path(target).parts, 'Strict recovery copied a file'
    return native_copy2(source, target, *args, **kwargs)
subprocess.run, shutil.copy2 = no_fallback_run, no_recovery_copy
failures = {'enotsup': ('state.sqlite', errno.ENOTSUP), 'exdev': ('state.sqlite-wal', errno.EXDEV),
            'enospc-shm': ('state.sqlite-shm', errno.ENOSPC), 'enospc-settings': ('settings.json', errno.ENOSPC)}
def fake_clonefile(source, target, flags):
    source, target = pathlib.Path(os.fsdecode(source)), pathlib.Path(os.fsdecode(target))
    assert flags == 1
    clone_calls.append(source.name)
    if manual_fault in failures and source.name == failures[manual_fault][0]:
        ctypes.set_errno(failures[manual_fault][1])
        return -1
    shutil.copyfile(source, target)
    return 0
darwin_clonefile = lambda: fake_clonefile
if manual_fault == 'clonefile-unavailable':
    def darwin_clonefile(): raise AttributeError('Synthetic absent clonefile')
if manual_fault == 'cross-volume':
    native_stat = pathlib.Path.stat
    def cross_volume_stat(path, *args, **kwargs):
        info = native_stat(path, *args, **kwargs)
        if path == home:
            values = list(info); values[2] += 1
            return os.stat_result(values)
        return info
    pathlib.Path.stat = cross_volume_stat
budget = RECOVERY_HEADROOM + tree_storage_size(candidate['appPath'])
os.statvfs = lambda path: SimpleNamespace(f_bavail=budget - (1 if manual_fault == 'low-space' else 0), f_frsize=1)
if manual_fault == 'success':
    try: storage_preflight(expected, candidate, tx)
    except RuntimeError: pass
    else: raise AssertionError('Default recovery omitted its full-copy budget')
native_reserve = reserve_recovery_capacity
def observed_reserve(active, transaction, storage):
    if manual_fault == 'reserve-denied': raise OSError(errno.ENOSPC, 'Synthetic reserve refused')
    reserves = native_reserve(active, transaction, storage)
    events.append('reserved')
    return reserves
reserve_recovery_capacity = observed_reserve
native_release = release_recovery_reserve
def observed_release(reserves, purpose=None):
    if purpose is None and manual_fault in ('cleanup-held', 'cleanup-record-failed'):
        raise OSError('Synthetic cleanup held')
    return native_release(reserves, purpose)
release_recovery_reserve = observed_release
native_durable = durable
def cleanup_record_failure(path, value, exclusive=False):
    if manual_fault == 'cleanup-record-failed' and pathlib.Path(path).name == 'receipt.json' and value.get('recoveryReserveCleanup') == 'held':
        raise OSError('Synthetic cleanup evidence write failed')
    return native_durable(path, value, exclusive)
durable = cleanup_record_failure
manual_root = manifest_path.parent / 'jones-manual-installs'
def manual_launch(active, descriptor=None):
    receipt = read(next(manual_root.glob('*/receipt.json')))
    assert receipt['phase'] == 'launch-intent'
    assert all(pathlib.Path(reserve['path']).exists() for reserve in receipt['recoveryReserves'])
    assert read(manifest_path) == receipt['nextActive'] == active
    pair = pathlib.Path(receipt['pairedState'])
    assert read(pair / 'pair.json')['recovery']['method'] == 'clone'
    assert receipt['recovery']['method'] == 'clone'
    for name, content in originals.items(): assert (pair / name).read_bytes() == content
    events.append('launched')
    if manual_fault == 'launch-unknown': raise RuntimeError('Synthetic unknown launch effect')
    return {'pid': 456, 'startSec': 100, 'startUsec': 0, 'executable': active['executablePath']}
launch = manual_launch
refused = ('flag-only', 'plan-only', 'unknown-policy', 'clonefile-unavailable', 'cross-volume')
if manual_fault in refused:
    for apply in (False, True):
        try: manual_install(plan_path, plan_hash, apply=apply, clone_required=clone_required)
        except RuntimeError: pass
        else: raise AssertionError('Strict recovery policy or capability was ignored')
    assert events == [] and clone_calls == [] and not manual_root.exists()
    assert manifest_path.read_bytes() == original_manifest
    assert (previous_app / 'Contents/MacOS/Jones').read_text() == 'previous-executable'
else:
    inspected = manual_install(plan_path, plan_hash, clone_required=True)
    assert inspected['status'] == 'ready' and inspected['stateRecovery'] == 'clone-required'
    assert not manual_root.exists() and not events
    try: result = manual_install(plan_path, plan_hash, apply=True, clone_required=True)
    except (RuntimeError, OSError) as error:
        assert manual_fault in failures or manual_fault in ('reserve-denied', 'low-space', 'launch-unknown'), str(error)
        if manual_fault in failures: assert error.errno == failures[manual_fault][1]
    else:
        assert manual_fault in ('success', 'cleanup-held', 'cleanup-record-failed')
        assert result['status'] == 'launched' and result['stateRecovery'] == 'clone-required'
    receipt_path = next(manual_root.glob('*/receipt.json'))
    receipt = read(receipt_path)
    directory = receipt_path.parent
    assert receipt['stateRecovery'] == 'clone-required'
    if manual_fault != 'low-space':
        assert receipt['storage']['requiredBytes'] == budget
        assert receipt['storage']['stateBytes'] == sum(map(len, originals.values()))
        assert receipt['storage']['stateRecovery'] == 'clone-required'
    if manual_fault in failures or manual_fault in ('reserve-denied', 'low-space'):
        assert receipt['phase'] == 'held' and receipt['stoppedAt'] == 'preparing'
        assert not (directory / 'previous-pair' / 'pair.json').exists()
        assert not list(root.glob('Jones Code.app.jones-*')) and not runtime_previous.exists()
        assert manifest_path.read_bytes() == original_manifest
        assert (previous_app / 'Contents/MacOS/Jones').read_text() == 'previous-executable'
        if manual_fault in failures:
            assert events == ['reserved', 'stopped', 'quiescent', 'quiescent']
            assert not (directory / 'previous-pair' / failures[manual_fault][0]).exists()
            assert not (directory / 'recovery-journal-reserve.bin').exists()
            for reserve in receipt['recoveryReserves']:
                if reserve['purpose'] == 'recovery':
                    info = pathlib.Path(reserve['path']).stat()
                    assert (str(info.st_dev), str(info.st_ino), info.st_size) == (reserve['device'], reserve['inode'], reserve['bytes'])
        else:
            assert events == [] and clone_calls == []
            assert not list(directory.glob('*reserve.bin'))
    else:
        assert events.index('reserved') < events.index('stopped') < events.index('quiescent') < events.index('launched')
        assert clone_calls == list(originals)
        assert read(manifest_path) == receipt['nextActive']
        assert (directory / 'previous-pair' / 'pair.json').exists()
        if manual_fault == 'launch-unknown':
            assert receipt['phase'] == 'held' and receipt['stoppedAt'] == 'launch-intent'
            assert not (directory / 'recovery-journal-reserve.bin').exists()
            assert (directory / 'recovery-reserve.bin').exists()
        else:
            assert receipt['phase'] == 'launched'
            if manual_fault == 'success': assert not list(directory.glob('*reserve.bin'))
            else:
                assert (directory / 'recovery-reserve.bin').exists()
                assert (receipt.get('recoveryReserveCleanup') == 'held') == (manual_fault == 'cleanup-held')
    previous_events = list(events)
    try: manual_install(plan_path, plan_hash, apply=True, clone_required=True)
    except RuntimeError: pass
    else: raise AssertionError('The same manual operation replayed')
    assert events == previous_events
print(json.dumps({'case': manual_fault, 'passed': True}))
`;

// The legacy app runs as PIDs 123 (main) and 124 (backend) until the helper stops both.
const identityBootstrapSetup = String.raw`
from types import SimpleNamespace
bootstrap_case = sys.argv[3]
shutil.rmtree(tx)
def package(app, identifier, source, tree):
    (app / 'Contents/Info.plist').write_bytes(plistlib.dumps({'CFBundleIdentifier': identifier,
        'CFBundleExecutable': 'Jones', 'CFBundleShortVersionString': expected['version']}))
    metadata = json.dumps({'version': expected['version'], 'startupGateProtocol': 1,
        'jonesSource': {'repository': 'Jones-Systems/Jones-Code', 'sha': source, 'tree': tree}}).encode()
    header = json.dumps({'files': {'package.json': {'offset': '0', 'size': len(metadata)}}}).encode()
    (app / 'Contents/Resources/app.asar').write_bytes(
        struct.pack('<IIII', 4, len(header) + 8, len(header) + 4, len(header)) + header + metadata)
    return app_digest(app)
expected = dict(expected, bundleIdentifier=LEGACY_BUNDLE_ID,
                appDigest=package(previous_app, LEGACY_BUNDLE_ID, expected['sourceSha'], expected['sourceTree']))
durable(manifest_path, expected)
signed_digest = package(candidate_app, PRODUCTION_BUNDLE_ID, staged['sourceSha'], staged['sourceTree'])
proofs = [{'pid': pid, 'startSec': 100, 'startUsec': 0, 'executable': expected['executablePath']} for pid in (123, 124)]
plan = {'protocol': 1, 'restart': 'ordinary', 'expectedManifestSha256': digest(manifest_path), 'installed': expected,
        'identityBootstrap': {'from': LEGACY_BUNDLE_ID, 'to': PRODUCTION_BUNDLE_ID},
        'candidate': dict({key: staged[key] for key in ('version', 'sourceSha', 'sourceTree', 'appPath', 'executablePath')},
                          bundleIdentifier=PRODUCTION_BUNDLE_ID, appDigest=signed_digest),
        'artifact': {'path': str(payload), 'sha256': digest(payload)}, 'processes': proofs}
def written_plan(value, name='bootstrap-plan.json'):
    path = root / name
    durable(path, value, True)
    return path, digest(path)
plan_path, plan_hash = written_plan(plan)
fixture_run = subprocess.run
def native_command(argv, **kwargs):
    if argv[0] == '/usr/sbin/lsof':
        assert argv[argv.index('-p') + 1] == '124'
        return SimpleNamespace(returncode=0, stdout='p124\nf20\nn*:4001\nf21\nn127.0.0.1:3777\nf22\nn127.0.0.1:80\n', stderr='')
    if argv[0] in ('/usr/bin/codesign', '/usr/bin/xcrun', '/usr/sbin/spctl'):
        return SimpleNamespace(returncode=int(bootstrap_case == 'unsigned' and '/candidate.app' in argv[-1]), stdout='', stderr='')
    return fixture_run(argv, **kwargs)
subprocess.run = native_command
old_app_stopped = lambda: 'stop:2' in events
sampled_identity = kernel_process_identity
def tracked_identity(pid):
    if pid not in (123, 124): return sampled_identity(pid)
    if old_app_stopped(): raise KernelProcessError('process-exited', 'proc_pidinfo', 3)
    return dict(proofs[pid - 123])
kernel_process_identity = tracked_identity
def discover_installed_processes(active):
    if old_app_stopped(): return {'status': 'desktop-down', 'processes': []}
    return {'status': 'running', 'processes': [dict(proofs[0], role='main', ppid=1), dict(proofs[1], role='backend', ppid=123)]}
warm_root = manifest_path.parent / 'jones-updates' / 'transactions'
aside_root = manifest_path.parent / 'jones-identity-bootstrap'
# The synthetic launch, stop and authority probes above follow the transaction the bootstrap creates.
native_bootstrap_intent = bootstrap_intent
def observed_bootstrap_intent(*args):
    global intent, staged, tx, transaction_id
    intent = native_bootstrap_intent(*args)
    staged, transaction_id = intent['staged'], intent['transactionId']
    tx = warm_root / transaction_id
    return intent
bootstrap_intent = observed_bootstrap_intent
def database_value(path=database):
    with sqlite3.connect(path) as db: return db.execute('SELECT value FROM identity').fetchone()[0]
def refuses(message, action):
    try: action()
    except RuntimeError as error: assert message in str(error), str(error)
    else: raise AssertionError('Accepted: ' + message)
def assert_previous_app(record):
    assert read(manifest_path) == expected
    assert app_digest(previous_app) == expected['appDigest']
    assert not existing_previous_bundles(expected)
    assert not previous_app.with_name(previous_app.name + '.jones-incoming-' + record.name).exists()
    assert database_value() == 'previous-state'
    assert (home / 'settings.json').read_text() == '{"fixture":"previous-settings"}'
    assert record.parent == aside_root and read(record / 'journal.json')['phase'] == 'rolled-back'
    assert list(warm_root.iterdir()) == []
`;

describe("Jones native helper", { concurrent: true }, () => {
  it.each([
    ["launched", "success"],
    ["refused", "success"],
    ["unsigned", "success"],
    ["rolled-back", "trial-mismatch"],
    ["not-started", "storage-refused"],
    ["owner-stop", "success"],
    ["held", "untracked-launch"],
    ["held-unstaged", "untracked-launch"],
    ["crashed-swap", "success"],
  ])("switches once from the legacy to the signed app identity: %s", async (outcome, fault) => {
    const f = await fixture();
    try {
      const runtime = activationScenario.split("\nif fault in ('interrupted-trial'")[0];
      const scenario = String.raw`
apply = lambda: manual_install(plan_path, plan_hash, apply=True, bootstrap=True)
run_here = lambda control=None: identity_bootstrap(plan, plan_path, plan_hash, expected, False, control)
if bootstrap_case == 'refused':
    # The flag and the plan must agree, and an ordinary install still refuses the change.
    ordinary = {key: value for key, value in plan.items() if key != 'identityBootstrap'}
    ordinary_path, ordinary_hash = written_plan(ordinary, 'ordinary-plan.json')
    refuses('must match --allow-identity-bootstrap', lambda: manual_install(plan_path, plan_hash))
    refuses('must match --allow-identity-bootstrap', lambda: manual_install(ordinary_path, ordinary_hash, bootstrap=True))
    refuses('bundle identity differs', lambda: manual_install(ordinary_path, ordinary_hash))
    drifted_path, drifted_hash = written_plan(dict(plan, installed=dict(expected, sourceSha='9' * 40)), 'drifted-plan.json')
    refuses('', lambda: manual_install(drifted_path, drifted_hash, bootstrap=True))
    assert list(warm_root.iterdir()) == [] and read(manifest_path) == expected
    # A failure after the transaction exists is never reported as a refusal.
    def activate(*args, **kwargs): raise RuntimeError('Synthetic lost outcome')
    lost = apply()
    record, = warm_root.iterdir()
    assert lost['status'] == 'held' and lost['transactionId'] == record.name, lost
elif bootstrap_case == 'unsigned':
    refuses('', lambda: manual_install(plan_path, plan_hash, bootstrap=True))
    refuses('', apply)
    assert list(warm_root.iterdir()) == [] and read(manifest_path) == expected
    assert app_digest(previous_app) == expected['appDigest']
elif bootstrap_case == 'launched':
    inspected = manual_install(plan_path, plan_hash, bootstrap=True)
    assert inspected['status'] == 'ready' and inspected['identityBootstrap'] == plan['identityBootstrap']
    assert list(warm_root.iterdir()) == []
    result = apply()
    assert result['status'] == 'launched' and result['sourceSha'] == plan['candidate']['sourceSha'], result
    record, = warm_root.iterdir()
    journal = read(record / 'journal.json')
    assert journal['phase'] == 'resumed' and journal['intent']['listener'] == 'http://127.0.0.1:3777'
    assert warm_intent_shape(journal['intent']) and not (record / 'continuation.json').exists()
    active = read(manifest_path)
    assert active['bundleIdentifier'] == PRODUCTION_BUNDLE_ID and active['appDigest'] == signed_digest
    for key in ('home', 'databasePath', 'profile', 'environmentId', 'appPath'): assert active[key] == expected[key]
    assert app_digest(previous_app) == signed_digest and database_value() == 'advanced-state'
    # The previous app and database stay together as the recovery pair.
    assert app_digest(result['previousBundle']) == expected['appDigest']
    assert database_value(pathlib.Path(result['pairedState']) / 'state.sqlite') == 'previous-state'
    refuses('was committed', lambda: restore_identity_bootstrap(record.name))
    # Cleanup accounts for this record, but for no other update without its preparation.
    assert set(warm_retention_inventory()[1]) == {record.name}
    (record / 'prepare-intent.json').write_text('{}')
    refuses('Incomplete or unknown warm recovery records', warm_retention_inventory)
    (record / 'prepare-intent.json').unlink()
    ordinary = dict(journal['intent'], staged=dict(journal['intent']['staged'], bundleIdentifier=LEGACY_BUNDLE_ID))
    durable(record / 'intent.json', ordinary); durable(record / 'journal.json', dict(journal, intent=ordinary))
    refuses('Incomplete or unknown warm recovery records', warm_retention_inventory)
elif bootstrap_case in ('rolled-back', 'not-started'):
    result = apply()
    assert result['status'] == 'rolled-back', result
    assert result['relaunch'] == ('started' if bootstrap_case == 'rolled-back' else 'not-needed'), result
    record = pathlib.Path(result['recordPath'])
    assert_previous_app(record)
    if bootstrap_case == 'rolled-back':
        assert database_value(record / 'advanced-state' / 'state.sqlite') == 'advanced-state'
    # The same verified plan can be tried again.
    assert manual_install(plan_path, plan_hash, bootstrap=True)['status'] == 'ready'
elif bootstrap_case == 'owner-stop':
    result = run_here({'stopped': True})
    assert result['status'] == 'rolled-back' and result['relaunch'] == 'started', result
    assert 'Owner requested migration stop' in result['message']
    assert 'candidate-launch' not in events and events.count('restart-previous') == 1
    assert_previous_app(pathlib.Path(result['recordPath']))
elif bootstrap_case in ('held', 'held-unstaged'):
    result = run_here()
    assert result['status'] == 'held' and result['phase'] == 'trial', result
    assert 'restart-previous' not in events and read(manifest_path) == expected
    assert app_digest(previous_app) == signed_digest and database_value() == 'advanced-state'
    down = discover_installed_processes
    discover_installed_processes = lambda active: {'status': 'running', 'processes': []}
    refuses('Quit Jones Code', lambda: restore_identity_bootstrap(transaction_id))
    discover_installed_processes = down
    if bootstrap_case == 'held-unstaged':
        shutil.rmtree(candidate_app)
        incoming = previous_app.with_name(previous_app.name + '.jones-incoming-' + transaction_id)
        staged = dict(staged, appPath=str(incoming), executablePath=str(incoming / 'Contents/MacOS/Jones'))
    restored = restore_identity_bootstrap(transaction_id)
    assert restored['status'] == 'restored' and restored['relaunch'] == 'started', restored
    assert_previous_app(pathlib.Path(restored['recordPath']))
    assert database_value(aside_root / transaction_id / 'advanced-state' / 'state.sqlite') == 'advanced-state'
else:
    fixture_rename = os.rename
    def crash_before_install(source, target):
        if '.jones-incoming-' in pathlib.Path(source).name: os._exit(9)
        return fixture_rename(source, target)
    child = os.fork()
    if child == 0:
        os.rename = crash_before_install
        try: run_here()
        finally: os._exit(1)
    assert os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]) == 9
    record, = warm_root.iterdir()
    crashed = read(record / 'journal.json')
    assert crashed['phase'] == 'swap-intent' and not previous_app.exists()
    shutil.rmtree(MigrationTrial(crashed['intent'], 1).directory)
    events.append('stop:2')
    restored = restore_identity_bootstrap(record.name)
    assert restored['status'] == 'restored' and 'authority-fence' not in events, restored
    assert_previous_app(pathlib.Path(restored['recordPath']))
`;
      await runPython(
        [helperDefinitions, runtime, identityBootstrapSetup, scenario].join("\n"),
        [f.directory, fault, outcome],
        { encoding: "utf8", timeout: 20_000, maxBuffer: 1024 * 1024 },
      );
    } finally {
      await f.cleanup();
    }
  });

  it.each(["root-link", "wrapper-link", "marker-link", "shared-root", "cross-volume"])(
    "refuses an unsafe rollback destination before staging for %s",
    async (fault) => {
      const f = await fixture();
      try {
        const definitions = jonesNativeHelperSource.split(
          "\nparser = argparse.ArgumentParser()",
        )[0];
        const setup = activationScenario.split("\nevents = []")[0];
        const scenario = String.raw`
mode = sys.argv[3]
outside = root / 'outside'
outside.mkdir()
sentinel = outside / 'untouched'
sentinel.write_text('preserved')
if mode == 'root-link': rollback_root.symlink_to(outside)
else:
    rollback_root.mkdir(mode=0o700)
    if mode == 'wrapper-link': runtime_previous.parent.symlink_to(outside)
    if mode == 'marker-link': (rollback_root / '.metadata_never_index').symlink_to(sentinel)
    if mode == 'shared-root': rollback_root.chmod(0o770)
if mode == 'cross-volume':
    native_stat = pathlib.Path.stat
    def app_volume(path, *args, **kwargs):
        info = native_stat(path, *args, **kwargs)
        if path != previous_app.parent: return info
        fields = list(info); fields[2] += 1
        return os.stat_result(fields)
    pathlib.Path.stat = app_volume
def forbidden(*args): raise AssertionError('An unsafe rollback destination reached staging')
clone_tree = forbidden
try: prepare_bundle(expected, staged, transaction_id)
except RuntimeError as error:
    if mode == 'cross-volume': assert 'same volume' in str(error)
else: raise AssertionError('An unsafe rollback destination was accepted')
assert list(outside.iterdir()) == [sentinel] and sentinel.read_text() == 'preserved'
assert app_digest(previous_app) == expected['appDigest']
`;
        await runPython(`${definitions}\n${setup}\n${scenario}`, [f.directory, "success", fault], {
          encoding: "utf8",
          timeout: 10_000,
        });
      } finally {
        await f.cleanup();
      }
    },
  );

  it("seeds equivalent private records and restores real durability before activation", async () => {
    const f = await fixture();
    try {
      const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];
      const setup = activationScenario.split("\nevents = []")[0];
      const observe = String.raw`
fsync_calls = []
real_fsync = os.fsync
def observed_fsync(descriptor):
    fsync_calls.append(descriptor)
    return real_fsync(descriptor)
os.fsync = observed_fsync
`;
      const scenario = String.raw`
assert fsync_calls == [], 'Unobserved fixture records repeated durable disk flushes'
assert os.fsync is observed_fsync, 'Fixture seeding did not restore real durability'
records = [manifest_path, pathlib.Path(staged['receiptPath']), selection_path, attempt_path,
           tx / 'prepare-intent.json', tx / 'prepare-dispatched.json', tx / 'continuation.json', tx / 'intent.json']
for index, path in enumerate(records):
    reference = root / 'reference' / str(index) / path.name
    durable(reference, read(path), True)
    assert path.read_bytes() == reference.read_bytes()
    assert stat.S_IMODE(path.stat().st_mode) == stat.S_IMODE(reference.stat().st_mode) == 0o600
    assert path.stat().st_nlink == reference.stat().st_nlink == 1
assert len(fsync_calls) == 2 * len(records), 'Real durable publication lost its file or parent flush'
before = manifest_path.read_bytes()
try: seed_record(manifest_path, {'must': 'not overwrite'}, True)
except FileExistsError: pass
else: raise AssertionError('Fixture seeding replaced an exclusive record')
assert manifest_path.read_bytes() == before
assert os.fsync is observed_fsync, 'Failed fixture seeding did not restore real durability'
assert len(fsync_calls) == 2 * len(records)
assert not list(manifest_path.parent.glob(manifest_path.name + '.*'))
`;
      await runPython(
        `${definitions}\n${observe}\n${setup}\n${scenario}`,
        [f.directory, "success"],
        {
          encoding: "utf8",
          timeout: 10000,
          maxBuffer: 1024 * 1024,
        },
      );
    } finally {
      await f.cleanup();
    }
  });

  it("releases reserves across successful generations while protecting the current recovery pair", async () => {
    const f = await fixture();
    try {
      const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];
      const runtime = activationScenario.split("\nif fault in ('interrupted-trial'")[0];
      const scenario = String.raw`
${historicalWarmFixture}
with open(manifest_path.with_name('jones-activation.lock'), 'w+') as retention_lock:
    retention_lock.write('jones-activation-lock-v1\n'); retention_lock.flush()
    fcntl.flock(retention_lock, fcntl.LOCK_EX)
    retention_exclusion_held = True
    retention_exclusion_descriptor = retention_lock.fileno()
    try:
        generations = []
        for generation in range(3):
            if generation:
                expected = read(manifest_path)
                transaction_id = str(generation) * 64
                tx = tx.parent / transaction_id
                staged = dict(staged, handle=str(generation + 3) * 64, sourceSha=str(generation + 3) * 40, sourceTree=str(generation + 6) * 40)
                candidate = dict(candidate, source=staged['sourceSha'], tree=staged['sourceTree'], installedSource=expected['sourceSha'])
                durable(staged['receiptPath'], {'app': staged, 'candidate': candidate,
                    'artifact': {'candidate': candidate, 'payloadPath': str(payload), 'receipt': {'sha256': digest(payload)}}})
                selection = dict(selection, currentVersion=expected['version'], installedSource=expected['sourceSha'], active=expected, app=staged)
                selection_path = selection_path.with_name(expected['sourceSha'] + '-' + transaction_id + '.json')
                durable(selection_path, selection, True)
                selection_digest = digest(selection_path)
                attempt_key = hashlib.sha256((str(selection_path) + '\n' + selection_digest).encode()).hexdigest()
                durable(attempt_path.parent / (attempt_key + '.json'), {'protocol': 1, 'transactionId': transaction_id, 'stagedHandle': staged['handle'], 'selectionPath': str(selection_path), 'selectionSha256': selection_digest, 'expected': expected}, True)
                result = selection_command('claim-preparation', expected, staged['handle'], str(selection_path), selection_digest, transaction_id=transaction_id)
                assert result['status'] == 'preparation-claimed', result
                claim = read(tx / 'prepare-intent.json')
                durable(tx / 'prepare-dispatched.json', claim, True)
                durable(tx / 'continuation.json', dict(claim, prepared=True), True)
                intent = dict(intent, transactionId=transaction_id, expected=expected, staged=staged, continuationReceipt=str(tx / 'continuation.json'))
                durable(tx / 'activation-request.json', intent, True)
                result = selection_command('claim-activation', expected, staged['handle'], str(selection_path), selection_digest, str(tx / 'activation-request.json'), transaction_id)
                assert result['status'] == 'claimed', result
                events.clear()
            activate(tx / 'intent.json')
            journal = read(tx / 'journal.json')
            assert journal['phase'] == 'resumed', journal
            assert all(not pathlib.Path(reserve['path']).exists() for reserve in journal['recoveryReserves']), 'Successful activation retained recovery reserves'
            assert (tx / 'previous-pair' / 'state.sqlite').exists()
            assert pathlib.Path(journal['previousBundle']).is_dir()
            generations.append(tx)
            active = read(manifest_path)
            assert retirement_command('inspect-retirement', active, transaction_id)['reason'] == 'protected-recovery-parent'
            if generation:
                assert retirement_command('inspect-retirement', active, generations[-2].name)['reason'] == 'protected-recovery-parent'
                assert (generations[-2] / 'previous-pair' / 'state.sqlite').exists()
        acquire_writer_exclusion = native_exclusion
        # All three successful generations form a transitive recovery chain.
        for retained in generations:
            assert retained.name in install_retention_plan()['snapshot']['warmKeep']
            inspected = retirement_command('inspect-retirement', active, retained.name)
            assert inspected['reason'] == 'protected-recovery-parent', inspected
            assert (retained / 'previous-pair' / 'state.sqlite').exists()
        obsolete = historical_warm('8' * 64, dict(expected, generation='historical', transactionId='bootstrap'), generations[0])
        assert obsolete.name not in install_retention_plan()['snapshot']['warmKeep']
        inspected = retirement_command('inspect-retirement', active, obsolete.name)
        assert inspected['status'] == 'ready', inspected
        retired = retirement_command('retire-transaction', active, obsolete.name, inspected['planSha256'])
        assert retired['status'] == 'retired', retired
        assert not (obsolete / 'previous-pair' / 'state.sqlite').exists()
        assert all((generation / 'previous-pair' / 'state.sqlite').exists() for generation in generations)
    finally: retention_exclusion_held = False
`;
      await runPython(`${definitions}\n${runtime}\n${scenario}`, [f.directory, "success"], {
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
      });
    } finally {
      await f.cleanup();
    }
  });

  it.each([
    "separate-app-volume",
    "claim-protocol3",
    "changed-reserve",
    "cleanup-record-failed",
    "resumed-sync-failed",
  ])(
    "releases successful reserves only after durable resume with exact ownership: %s",
    async (boundary) => {
      const f = await fixture();
      try {
        const definitions = jonesNativeHelperSource.split(
          "\nparser = argparse.ArgumentParser()",
        )[0];
        const runtime = activationScenario.split("\nif fault in ('interrupted-trial'")[0];
        const scenario = String.raw`
boundary = sys.argv[3]
if boundary == 'claim-protocol3':
    claim = dict(claim, preparationClaimProtocol=3)
    durable(tx / 'prepare-intent.json', claim)
    durable(tx / 'prepare-dispatched.json', claim)
    durable(tx / 'continuation.json', dict(claim, prepared=True))
native_reserve = reserve_recovery_capacity
def reserve_on_app_volume(active, transaction, storage):
    original_stat = pathlib.Path.stat
    def app_volume(path, *args, **kwargs):
        info = original_stat(path, *args, **kwargs)
        if path == pathlib.Path(active['appPath']).parent:
            values = list(info); values[2] += 1
            return os.stat_result(values)
        return info
    pathlib.Path.stat = app_volume
    try: return native_reserve(active, transaction, storage)
    finally: pathlib.Path.stat = original_stat
reserve_recovery_capacity = reserve_on_app_volume
recorded_durable = durable
def durable(path, value, exclusive=False):
    if pathlib.Path(path) == tx / 'journal.json' and value.get('phase') == 'resumed':
        if boundary == 'cleanup-record-failed' and value.get('recoveryReserveCleanup') == 'held':
            raise OSError('Cleanup evidence could not be recorded')
        assert all(pathlib.Path(reserve['path']).exists() for reserve in value['recoveryReserves'])
        if boundary in ('changed-reserve', 'cleanup-record-failed') and not (root / 'owned-reserve-retained').exists():
            path_to_replace = pathlib.Path(value['recoveryReserves'][-1]['path'])
            path_to_replace.rename(root / 'owned-reserve-retained')
            path_to_replace.write_bytes(b'unowned reserve')
        if boundary == 'resumed-sync-failed': raise OSError('Resume journal was not durably recorded')
    return recorded_durable(path, value, exclusive)
try: activate(tx / 'intent.json')
except OSError as error:
    assert boundary == 'cleanup-record-failed' and str(error) == 'Cleanup evidence could not be recorded'
journal = read(tx / 'journal.json')
assert len(journal['recoveryReserves']) == 3
assert read(manifest_path)['transactionId'] == transaction_id
assert (tx / 'previous-pair' / 'state.sqlite').exists()
assert pathlib.Path(journal['previousBundle']).is_dir()
assert 'restart-previous' not in events
if boundary in ('separate-app-volume', 'claim-protocol3'):
    assert journal['phase'] == 'resumed'
    assert all(not pathlib.Path(reserve['path']).exists() for reserve in journal['recoveryReserves'])
else:
    assert journal['phase'] == ('blocked' if boundary == 'resumed-sync-failed' else 'resumed'), journal
    assert all(pathlib.Path(reserve['path']).exists() for reserve in journal['recoveryReserves'] if reserve['purpose'] == 'recovery')
    if boundary in ('changed-reserve', 'cleanup-record-failed'):
        assert pathlib.Path(journal['recoveryReserves'][-1]['path']).read_bytes() == b'unowned reserve'
        assert (root / 'owned-reserve-retained').exists()
        if boundary == 'changed-reserve':
            assert journal['recoveryReserveCleanup'] == 'held'
            assert 'cleanup' in journal['message']
        else: assert 'recoveryReserveCleanup' not in journal
`;
        await runPython(
          `${definitions}\n${runtime}\n${scenario}`,
          [f.directory, "success", boundary],
          {
            encoding: "utf8",
            timeout: 10_000,
            maxBuffer: 1024 * 1024,
          },
        );
      } finally {
        await f.cleanup();
      }
    },
  );

  it("withdraws a dispatched preparation through the actual helper lock and retires its exact proof", async () => {
    const f = await fixture();
    try {
      const [definitions, parser] = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      );
      await NodeFSP.writeFile(
        NodePath.join(f.directory, "withdraw-helper.py"),
        `${definitions}\nsys.platform = 'darwin'\nbundle_identity = lambda active: None\nlaunch_services_available = lambda: True\nparser = argparse.ArgumentParser()${parser}`,
      );
      const setup = activationScenario.split("\nevents = []")[0];
      const scenario = String.raw`
request = tx / 'activation-request.json'; os.rename(tx / 'intent.json', request)
for name in ('prepare-intent.json', 'prepare-dispatched.json', 'continuation.json'): (tx / name).unlink()
command = [sys.executable, str(root / 'withdraw-helper.py'), '--manifest', str(manifest_path),
    '--staged-handle', staged['handle'], '--selection', str(selection_path), '--selection-sha256', selection_digest]
def run(*arguments):
    result = subprocess.run(command + list(arguments), capture_output=True, text=True, timeout=5)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)
claimed = run('--claim-preparation', staged['handle'], '--transaction', transaction_id, '--withdrawable')
assert claimed['status'] == 'preparation-claimed', claimed
claim = read(tx / 'prepare-intent.json')
assert claim['preparationClaimProtocol'] == 3
claim_sha = digest(tx / 'prepare-intent.json')
durable(tx / 'prepare-dispatched.json', claim, True)
arguments = ('--withdraw-preparation', transaction_id, '--claim-sha256', claim_sha)
with open(manifest_path.with_name('jones-activation.lock'), 'r+') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    assert run(*arguments)['reason'] == 'busy'
    assert not (tx / 'preparation-withdrawal.json').exists()
withdrawn = run(*arguments)
assert withdrawn['status'] == 'withdrawn', withdrawn
assert withdrawn == run(*arguments)
proof_path = tx / 'preparation-withdrawal.json'
proof = read(proof_path)
assert proof == {'protocol': 1, 'withdrawalProtocol': 1, 'transactionId': transaction_id, 'claimSha256': claim_sha, 'claim': claim, 'expected': expected, 'evidence': 'withdrawal-protocol'}
assert withdrawn['proofPath'] == str(proof_path) and withdrawn['proofSha256'] == digest(proof_path)
durable(tx / 'continuation.json', dict(claim, prepared=True), True)
assert run('--claim-activation', str(request))['reason'] == 'preparation-withdrawn'
assert not (tx / 'intent.json').exists() and not (tx / 'journal.json').exists()
inspected = run('--inspect-preparation', transaction_id)
assert inspected['status'] == 'ready' and inspected['evidence'] == 'withdrawn', inspected
retired = run('--retire-preparation', transaction_id, '--plan-sha256', inspected['planSha256'])
assert retired['status'] == 'retired', retired
assert not tx.exists()
assert run('--claim-preparation', staged['handle'], '--transaction', transaction_id, '--withdrawable')['reason'] == 'preparation-withdrawn'
assert run('--claim-activation', str(request))['reason'] == 'preparation-withdrawn'
assert read(pathlib.Path(retired['retiredPath']) / 'preparation-withdrawal.json') == proof
`;
      await runPython(`${definitions}\n${setup}\n${scenario}`, [f.directory, "withdraw"], {
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
      });
    } finally {
      await f.cleanup();
    }
  });

  it.each([
    "undispatched",
    "dispatched",
    "prepared",
    "accepted-intent",
    "accepted-journal",
    "legacy",
    "wrong-claim",
    "wrong-selection",
    "wrong-environment",
    "unknown-record",
    "dispatch-mismatch",
    "request-mismatch",
    "requester-mismatch",
    "failure-mismatch",
    "proof-mismatch",
    "proof-boolean",
    "lost-publication",
    "lost-readback",
    "failed-sync",
  ])("keeps preparation withdrawal bound and fail-closed for %s", async (fault) => {
    const f = await fixture();
    try {
      const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];
      const setup = activationScenario.split("\nevents = []")[0];
      const scenario = String.raw`
os.rename(tx / 'intent.json', tx / 'activation-request.json')
claim = dict(claim, preparationClaimProtocol=2 if fault == 'legacy' else 3)
durable(tx / 'prepare-intent.json', claim)
durable(tx / 'prepare-dispatched.json', claim)
durable(tx / 'continuation.json', dict(claim, prepared=True))
claim_sha = digest(tx / 'prepare-intent.json')
supplied_sha, supplied_selection, supplied_active = claim_sha, selection_digest, expected
if fault in ('undispatched', 'dispatched'): (tx / 'continuation.json').unlink()
if fault == 'undispatched': (tx / 'prepare-dispatched.json').unlink()
if fault == 'accepted-intent': durable(tx / 'intent.json', intent, True)
if fault == 'accepted-journal': durable(tx / 'journal.json', {'intent': intent, 'phase': 'intent'}, True)
if fault == 'wrong-claim': supplied_sha = '0' * 64
if fault == 'wrong-selection': supplied_selection = '0' * 64
if fault == 'wrong-environment': supplied_active = dict(expected, environmentId='unbound-environment')
if fault == 'unknown-record': durable(tx / 'unknown.json', {}, True)
if fault == 'dispatch-mismatch': durable(tx / 'prepare-dispatched.json', dict(claim, home='unbound-home'))
if fault == 'request-mismatch': durable(tx / 'activation-request.json', dict(intent, transactionId='0' * 64))
if fault == 'requester-mismatch': durable(tx / 'prepare-request.json', {'protocol': 1, 'transactionId': transaction_id, 'stagedHandle': staged['handle'], 'claimSha256': '0' * 64, 'processes': intent['processes']}, True)
if fault == 'failure-mismatch': durable(tx / 'prepare-failure.json', {'protocol': True, 'reason': 'unbound'}, True)
proof_path = tx / 'preparation-withdrawal.json'
if fault in ('proof-mismatch', 'proof-boolean'):
    proof = preparation_withdrawal_record(expected, transaction_id, claim, claim_sha)
    if fault == 'proof-mismatch': proof['claimSha256'] = '0' * 64
    else: proof['claim'] = dict(claim, protocol=True)
    durable(proof_path, proof, True)
before = {path.name: path.read_bytes() for path in tx.iterdir()}
original_durable, original_read, original_sync = durable, bounded_native_json, sync_parent
def interrupted_durable(path, value, exclusive=False):
    original_durable(path, value, exclusive)
    if pathlib.Path(path) == proof_path: raise OSError('Withdrawal publication response lost')
def interrupted_read(path, *args):
    if pathlib.Path(path) == proof_path: raise OSError('Withdrawal readback unavailable')
    return original_read(path, *args)
def interrupted_sync(path):
    if pathlib.Path(path) == proof_path: raise OSError('Withdrawal sync unavailable')
    return original_sync(path)
if fault == 'lost-publication': durable = interrupted_durable
if fault == 'lost-readback': bounded_native_json = interrupted_read
if fault == 'failed-sync': sync_parent = interrupted_sync
def withdraw(): return withdrawal_command(supplied_active, transaction_id, staged['handle'], str(selection_path), supplied_selection, supplied_sha)
outcome = withdraw()
durable, bounded_native_json, sync_parent = original_durable, original_read, original_sync
if fault in ('lost-publication', 'lost-readback', 'failed-sync'):
    assert outcome['status'] == 'uncertain', outcome
    assert proof_path.exists() and not (tx / 'intent.json').exists()
    assert selection_command('claim-activation', expected, staged['handle'], str(selection_path), selection_digest, str(tx / 'activation-request.json'), transaction_id)['reason'] == 'preparation-withdrawn'
    outcome = withdraw()
if fault in ('undispatched', 'dispatched', 'prepared', 'lost-publication', 'lost-readback', 'failed-sync'):
    assert outcome['status'] == 'withdrawn', outcome
    assert outcome == withdraw()
    assert digest(proof_path) == outcome['proofSha256']
    assert not (tx / 'intent.json').exists() and not (tx / 'journal.json').exists()
else:
    assert outcome['status'] == 'refused', outcome
    if fault == 'legacy': assert outcome['reason'] == 'legacy-withdrawal-unsafe'
    assert {path.name: path.read_bytes() for path in tx.iterdir()} == before
assert selection_path.exists() and attempt_path.exists()
assert (profile / 'opaque').read_text() == 'same-host-profile'
`;
      await runPython(`${definitions}\n${setup}\n${scenario}`, [f.directory, fault], {
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
      });
    } finally {
      await f.cleanup();
    }
  });

  it.each(["withdrawal-first", "activation-first"])(
    "serializes withdrawal and activation under the actual lock: %s",
    async (order) => {
      const f = await fixture();
      try {
        const [definitions, parser] = jonesNativeHelperSource.split(
          "\nparser = argparse.ArgumentParser()",
        );
        const barrier = String.raw`
sys.platform = 'darwin'
bundle_identity = lambda active: None
launch_services_available = lambda: True
original_durable = durable
def durable(path, value, exclusive=False):
    root = pathlib.Path(__file__).parent
    if pathlib.Path(path).name == (root / 'barrier-record').read_text():
        (root / 'entered').write_text('entered')
        deadline = time.monotonic() + 5
        while not (root / 'released').exists():
            if time.monotonic() >= deadline: raise RuntimeError('Fixture barrier timed out')
            time.sleep(0.01)
    return original_durable(path, value, exclusive)
`;
        await NodeFSP.writeFile(
          NodePath.join(f.directory, "racing-helper.py"),
          `${definitions}\n${barrier}\nparser = argparse.ArgumentParser()${parser}`,
        );
        const setup = activationScenario.split("\nevents = []")[0];
        const scenario = String.raw`
request = tx / 'activation-request.json'; os.rename(tx / 'intent.json', request)
claim = dict(claim, preparationClaimProtocol=3)
durable(tx / 'prepare-intent.json', claim)
durable(tx / 'prepare-dispatched.json', claim)
durable(tx / 'continuation.json', dict(claim, prepared=True))
command = [sys.executable, str(root / 'racing-helper.py'), '--manifest', str(manifest_path),
    '--staged-handle', staged['handle'], '--selection', str(selection_path), '--selection-sha256', selection_digest]
withdraw = ['--withdraw-preparation', transaction_id, '--claim-sha256', digest(tx / 'prepare-intent.json')]
claim_activation = ['--claim-activation', str(request)]
first, second = (withdraw, claim_activation) if fault == 'withdrawal-first' else (claim_activation, withdraw)
(root / 'barrier-record').write_text('preparation-withdrawal.json' if fault == 'withdrawal-first' else 'intent.json')
child = subprocess.Popen(command + first, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
try:
    deadline = time.monotonic() + 5
    while not (root / 'entered').exists():
        if child.poll() is not None: raise AssertionError(child.communicate())
        if time.monotonic() >= deadline: raise AssertionError('First operation did not enter barrier')
        time.sleep(0.01)
    competing = subprocess.run(command + second, capture_output=True, text=True, timeout=5)
    assert competing.returncode == 0, competing.stderr
    assert json.loads(competing.stdout)['reason'] == 'busy'
    assert not (tx / 'intent.json').exists() and not (tx / 'preparation-withdrawal.json').exists()
    (root / 'released').write_text('released')
    output, error = child.communicate(timeout=5)
    assert child.returncode == 0, error
    assert json.loads(output)['status'] == ('withdrawn' if fault == 'withdrawal-first' else 'claimed')
    after = subprocess.run(command + second, capture_output=True, text=True, timeout=5)
    assert after.returncode == 0, after.stderr
    assert json.loads(after.stdout)['status'] == 'refused'
    assert (tx / 'intent.json').exists() != (tx / 'preparation-withdrawal.json').exists()
    if fault == 'withdrawal-first':
        durable(tx / 'intent.json', intent, True)
        try: activate(tx / 'intent.json')
        except SelectionRefused as error: assert error.reason == 'preparation-withdrawn'
        else: raise AssertionError('Direct activation bypassed withdrawal')
        assert not (tx / 'journal.json').exists()
finally:
    if child.poll() is None: child.kill()
    child.wait(timeout=5)
`;
        await runPython(`${definitions}\n${setup}\n${scenario}`, [f.directory, order], {
          encoding: "utf8",
          timeout: 20_000,
          maxBuffer: 1024 * 1024,
        });
      } finally {
        await f.cleanup();
      }
    },
  );

  it.each([
    "success",
    "default",
    "journal-hash",
    "intent-hash",
    "live",
    "identity-unknown",
    "previous",
    "previous-pair",
    "trial-descriptor.json",
    "trial-receipt.json",
    "commit-grant.json",
    "resume-dispatched.json",
    "advanced-state",
    "advanced-state-authority-guard.json",
    "retirement-intent.json",
    "extra",
    "journal-extra",
    "incoming",
    "old-app",
    "unknown-transaction",
    "unknown-path",
    "claim",
    "lease-busy",
    "revalidate",
    "durability",
    "durability-lost",
    "reserve-drift",
  ])("requires exact pre-swap recovery evidence for %s", async (mode) => {
    const f = await fixture();
    try {
      const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];
      const setup = activationScenario.split("\nevents = []")[0];
      const scenario = String.raw`
mode = sys.argv[3]
(home / 'environment-id').write_text(expected['environmentId'])
for path, scope in native_writer_lease_paths(expected): initialize_native_lease(path, scope)
incoming, previous = prepare_bundle(expected, staged, transaction_id)
seed_record(tx / 'activation-request.json', intent, True)
seed_record(tx / 'prepare-request.json', {'protocol': 1, 'transactionId': transaction_id, 'stagedHandle': staged['handle'], 'claimSha256': digest(tx / 'prepare-intent.json'), 'processes': intent['processes']}, True)
seed_record(tx / 'prepare-failure.json', {'protocol': 1, 'reason': 'TIMEOUT'}, True)
reserve_path = tx / 'recovery-reserve.bin'
reserve_path.write_bytes(bytes(4096))
reserve_info = reserve_path.stat()
reserves = [{'path': str(reserve_path), 'bytes': reserve_info.st_size, 'device': str(reserve_info.st_dev), 'inode': str(reserve_info.st_ino), 'purpose': 'recovery'}, {'path': str(tx / 'recovery-journal-reserve.bin'), 'bytes': 4096, 'device': '0', 'inode': '0', 'purpose': 'journal'}]
seed_record(tx / 'journal.json', {'intent': intent, 'phase': 'blocked', 'message': 'Untrusted diagnostic text', 'incomingBundle': str(incoming), 'previousBundle': str(previous), 'recoveryReserves': reserves}, True)
bound = {'transactionId': transaction_id, 'journalSha256': digest(tx / 'journal.json'), 'intentSha256': digest(tx / 'intent.json')}
if mode in ('journal-hash', 'intent-hash'): bound['journalSha256' if mode == 'journal-hash' else 'intentSha256'] = '0' * 64
if mode == 'unknown-transaction': bound['transactionId'] = '0' * 64
if mode == 'unknown-path': bound['transactionId'] = '../' + transaction_id
if mode == 'previous': previous.mkdir(parents=True, mode=0o700)
if mode == 'reserve-drift': reserve_path.write_bytes(bytes(8192))
if mode == 'incoming': (incoming / 'Contents/MacOS/Jones').write_text('changed')
if mode == 'old-app': (previous_app / 'Contents/MacOS/Jones').write_text('changed')
if mode == 'claim': durable(tx / 'prepare-dispatched.json', dict(claim, stagedHandle='0' * 64))
if mode == 'journal-extra':
    durable(tx / 'journal.json', dict(read(tx / 'journal.json'), candidateWriter={'pid': 321, 'identity': 'unknown'}))
    bound['journalSha256'] = digest(tx / 'journal.json')
if mode in ('previous-pair', 'advanced-state'): (tx / mode).mkdir()
elif mode in ('trial-descriptor.json', 'trial-receipt.json', 'commit-grant.json', 'resume-dispatched.json', 'advanced-state-authority-guard.json', 'retirement-intent.json', 'extra'):
    seed_record(tx / mode, {'unknown': True}, True)
request = manifest_path.parent / 'pre-swap-request.json'
seed_record(request, dict({'manifestSha256': digest(manifest_path), 'observed': expected}, **({} if mode == 'default' else {'preSwapPreparationRecovery': bound})), True)
before_manifest, before_state, before_journal = manifest_path.read_bytes(), database.read_bytes(), (tx / 'journal.json').read_bytes()
bundle_identity = lambda active, stable=True: None
process_identity = lambda pid: 'owned-native-process' if mode == 'live' else None
if mode == 'identity-unknown':
    def process_identity(pid): raise RuntimeError('Uncertain process inspection')
quiescence = []
prove_quiescence = lambda active: quiescence.append('checked')
native_acquire = acquire_writer_exclusion
leases = []
def acquire_writer_exclusion(active, initialize=True):
    assert initialize is False, 'Recovery must not initialize lease databases'
    if mode == 'lease-busy': raise RuntimeError('Busy writer lease')
    held = native_acquire(active, initialize)
    leases.extend(held)
    if mode == 'revalidate': native_durable(tx / 'intent.json', dict(intent, listener='changed'))
    return held
native_durable = durable
writes = []
def durable(path, value, exclusive=False):
    assert pathlib.Path(path) == tx / 'journal.json', 'Recovery wrote outside the journal'
    assert leases and all(connection.in_transaction for connection in leases)
    assert len(quiescence) >= 2
    writes.append(str(path))
    if mode == 'durability': raise OSError('Synthetic journal publication failure')
    result = native_durable(path, value, exclusive)
    if mode == 'durability-lost': raise OSError('Synthetic lost durable acknowledgment')
    return result
result = reconcile_running(request, digest(request))
assert manifest_path.read_bytes() == before_manifest
assert database.read_bytes() == before_state
for connection in leases:
    try: connection.execute('SELECT 1')
    except sqlite3.ProgrammingError: pass
    else: raise AssertionError('Writer exclusion leaked')
if mode == 'success':
    assert result['status'] == 'reconciled', result
    journal = read(tx / 'journal.json')
    assert journal['phase'] == 'rolled-back' and journal['intent'] == intent
    assert journal['preSwapPreparationRecovery'] == bound
    assert writes == [str(tx / 'journal.json')]
    assert incoming.exists() and not previous.exists()
    assert not (tx / 'previous-pair').exists()
    assert reconcile_running(request, digest(request))['status'] == 'reconciled'
elif mode in ('durability', 'durability-lost'):
    assert result == {'protocol': 1, 'status': 'uncertain', 'reason': 'journal-publication-unknown'}, result
    assert writes == [str(tx / 'journal.json')]
    if mode == 'durability': assert (tx / 'journal.json').read_bytes() == before_journal
    else:
        assert read(tx / 'journal.json')['phase'] == 'rolled-back'
        assert reconcile_running(request, digest(request))['status'] == 'reconciled'
else:
    assert result['status'] == 'refused', result
    assert (tx / 'journal.json').read_bytes() == before_journal
    assert writes == []
`;
      await runPython(
        definitions + "\n" + setup + "\n" + scenario,
        [f.directory, "success", mode],
        {
          encoding: "utf8",
          timeout: 10000,
        },
      );
    } finally {
      await f.cleanup();
    }
  });

  it("re-adopts a stale manifest from independently observed bundle metadata and preserves one preimage", async () => {
    const f = await fixture();
    try {
      const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];
      const scenario = String.raw`
root = pathlib.Path(sys.argv[1])
app, state, profile = root / 'Jones.app', root / 'userdata', root / 'profile'
(app / 'Contents/MacOS').mkdir(parents=True)
(app / 'Contents/Resources').mkdir()
state.mkdir(); profile.mkdir()
(app / 'Contents/MacOS/Jones').write_text('synthetic app')
with open(app / 'Contents/Info.plist', 'wb') as stream:
    plistlib.dump({'CFBundleIdentifier': 'com.jones.code', 'CFBundleExecutable': 'Jones', 'CFBundleShortVersionString': '1.2.3'}, stream)
payload = json.dumps({'version': '1.2.3', 'jonesSource': {'repository': 'Jones-Systems/Jones-Code', 'sha': 'a' * 40, 'tree': 'b' * 40}}).encode()
header = json.dumps({'files': {'package.json': {'offset': '0', 'size': len(payload)}}}).encode()
(app / 'Contents/Resources/app.asar').write_bytes(struct.pack('<IIII', 4, len(header) + 8, len(header) + 4, len(header)) + header + payload)
(state / 'statev2.sqlite').write_bytes(b'synthetic state')
(state / 'environment-id').write_text('same-environment')
observed = {'protocol': 1, 'owner': 'desktop', 'generation': 'observed', 'transactionId': 'bootstrap',
            'home': str(root), 'databasePath': str(state / 'statev2.sqlite'), 'profile': str(profile),
            'environmentId': 'same-environment', 'appPath': str(app), 'executablePath': str(app / 'Contents/MacOS/Jones'),
            'version': '1.2.3', 'sourceSha': 'a' * 40, 'sourceTree': 'b' * 40, 'bundleIdentifier': 'com.jones.code'}
manifest_path = root / 'runtime' / 'jones-active-install.json'
stale = dict(observed, sourceSha='c' * 40)
durable(manifest_path, stale, True)
request = manifest_path.parent / 'running.json'
durable(request, {'manifestSha256': digest(manifest_path), 'observed': observed}, True)
result = reconcile_running(request, digest(request))
assert result['status'] == 'reconciled', result
assert read(manifest_path) == observed
assert read(manifest_path.with_name(manifest_path.name + '.superseded')) == stale
assert (state / 'statev2.sqlite').read_bytes() == b'synthetic state'
assert reconcile_running(request, digest(request)) == {'protocol': 1, 'status': 'refused', 'reason': 'running-changed'}
`;
      await runPython(definitions + "\n" + scenario, [f.directory], {
        encoding: "utf8",
        timeout: 10000,
      });
    } finally {
      await f.cleanup();
    }
  });

  it.each([
    "old",
    "target",
    "busy",
    "restore",
    "changed",
    "uncommitted-target",
    "trial-old",
    "restored",
    "fenced",
  ])(
    "resolves an abandoned activation from the observed %s app under the helper lock",
    async (fault) => {
      const f = await fixture();
      try {
        const definitions = jonesNativeHelperSource.split(
          "\nparser = argparse.ArgumentParser()",
        )[0];
        const setup = activationScenario.split("\nif fault in ('interrupted-trial'")[0];
        const parser =
          "parser = argparse.ArgumentParser()" +
          jonesNativeHelperSource.split("parser = argparse.ArgumentParser()")[1];
        const scenario = String.raw`
import contextlib, io
mode = sys.argv[3]
observed = expected
if mode in ('target', 'uncommitted-target'):
    incoming, previous = prepare_bundle(expected, staged, transaction_id)
    swap_bundle(expected, incoming, previous)
    observed = dict(expected, generation=transaction_id, transactionId=transaction_id,
                    **{key: staged[key] for key in ('version', 'sourceSha', 'sourceTree', 'appDigest')})
if mode == 'target':
    native_durable(manifest_path, observed)
    durable(tx / 'journal.json', {'intent': intent, 'phase': 'committed'}, True)
if mode == 'trial-old': durable(tx / 'journal.json', {'intent': intent, 'phase': 'trial'}, True)
if mode == 'restore': durable(tx / 'advanced-state-authority-guard.json', {'protocol': 1}, True)
if mode in ('restored', 'fenced'):
    namespace = 't3-native:11111111-1111-4111-8111-111111111111'
    guard = {'kind': 'fenced', 'environmentId': expected['environmentId'], 'authorityNamespace': namespace, 'storeGeneration': 3}
    native_durable(tx / 'advanced-state-authority-guard.json', {'protocol': 1, 'guard': guard}, True)
    native_durable(tx / 'advanced-state' / 'retained.json', {'protocol': 1, 'previous': expected}, True)
    native_durable(tx / 'journal.json', {'intent': intent, 'phase': 'rollback-intent'}, True)
    authority = root / 'authority-override'
    os.environ['T3CODE_NATIVE_AUTHORITY_STATE_DIR'] = '  ' + str(authority) + '  '
    native_durable(authority / 'native-store-authority-v1.json', {'state': 'active' if mode == 'restored' else 'fenced', 'transition_id': None,
                    'authority_namespace': namespace, 'store_generation': 4 if mode == 'restored' else 3}, True)
if mode == 'changed': (previous_app / 'Contents/MacOS/Jones').write_text('unrecognized-app')
request_path = manifest_path.parent / 'running.json'
durable(request_path, {'manifestSha256': digest(manifest_path), 'observed': observed}, True)
request_digest = digest(request_path)
(home / 'environment-id').write_text(expected['environmentId'])
before = manifest_path.read_bytes()
bundle_identity = lambda active: None
sys.platform = 'darwin'
sys.argv = ['helper', '--manifest', str(manifest_path), '--reconcile-running', str(request_path), '--plan-sha256', request_digest]
held = None
if mode == 'busy':
    held = open(manifest_path.with_name('jones-activation.lock'), 'w+')
    held.write('jones-activation-lock-v1\n'); held.flush()
    fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
output = io.StringIO()
try:
    with contextlib.redirect_stdout(output):
        try: exec(${JSON.stringify(parser)})
        except SystemExit as error: assert error.code == 0
finally:
    if held is not None: held.close()
result = json.loads(output.getvalue())
if mode in ('old', 'target', 'restored'):
    assert result['status'] == 'reconciled', result
    journal = read(tx / 'journal.json')
    assert journal['intent'] == intent
    assert journal['phase'] == ('resumed' if mode == 'target' else 'rolled-back')
    assert read(manifest_path) == observed
    assert not (tx / 'commit-grant.json').exists(), 'Recovery must not replay the startup handshake'
    assert reconcile_running(request_path, request_digest)['status'] == 'reconciled'
else:
    assert result['status'] == 'refused', result
    assert result['reason'] == {'busy': 'busy', 'restore': 'restore-incomplete', 'changed': 'running-changed', 'uncommitted-target': 'activation-incomplete', 'trial-old': 'activation-incomplete', 'fenced': 'restore-incomplete'}[mode]
    assert manifest_path.read_bytes() == before
    assert (tx / 'journal.json').exists() == (mode in ('trial-old', 'fenced'))
`;
        await runPython(
          definitions + "\n" + setup + "\n" + scenario,
          [f.directory, "success", fault],
          {
            encoding: "utf8",
            timeout: 10000,
          },
        );
      } finally {
        await f.cleanup();
      }
    },
  );

  it.each([
    "fenced",
    "absent",
    "advanced",
    "absent-advance",
    "wrong-source",
    "wrong-version",
    "digest-drift",
    "binary-link",
    "binary-mode",
    "nonzero",
    "malformed",
    "trailing",
    "oversized",
    "bad-guard",
    "bad-generation",
    "timeout",
  ])(
    "binds the authority subprocess to the verified candidate and handles %s once",
    async (fault) => {
      const f = await fixture();
      try {
        const nativeFunctions = jonesNativeHelperSource.split(
          "\nparser = argparse.ArgumentParser()",
        )[0];
        const scenario = String.raw`
root, fault = pathlib.Path(sys.argv[1]), sys.argv[2]
app = root / 'Candidate.app'
(app / 'Contents/MacOS').mkdir(parents=True)
(app / 'Contents/Resources').mkdir()
for directory in (app, app / 'Contents', app / 'Contents/MacOS', app / 'Contents/Resources'): directory.chmod(0o700)
executable = app / 'Contents/MacOS/Jones'
executable.write_text('synthetic executable'); executable.chmod(0o700)
candidate = {'appPath': str(app), 'executablePath': str(executable), 'version': '1.2.3',
             'sourceSha': 'a' * 40, 'sourceTree': 'b' * 40, 'bundleIdentifier': 'com.jones.code'}
with open(app / 'Contents/Info.plist', 'wb') as stream:
    plistlib.dump({'CFBundleIdentifier': 'com.jones.code', 'CFBundleExecutable': 'Jones', 'CFBundleShortVersionString': '1.2.3'}, stream)
payload = json.dumps({'version': '1.2.3', 'jonesSource': {'repository': 'Jones-Systems/Jones-Code', 'sha': 'a' * 40, 'tree': 'b' * 40}}).encode()
header = json.dumps({'files': {'package.json': {'offset': '0', 'size': len(payload)}}}).encode()
(app / 'Contents/Resources/app.asar').write_bytes(struct.pack('<IIII', 4, len(header) + 8, len(header) + 4, len(header)) + header + payload)
(app / 'Contents/Resources/app.asar').chmod(0o600)
candidate['appDigest'] = app_digest(app)
expected = {'home': str(root), 'databasePath': str(root / 'userdata/state.sqlite'), 'environmentId': 'synthetic-environment'}
guard = {'kind': 'fenced', 'environmentId': expected['environmentId'], 'authorityNamespace': 't3-native:11111111-1111-4111-8111-111111111111', 'storeGeneration': 2, 'transitionId': '22222222-2222-4222-8222-222222222222', 'recordSha256': 'c' * 64}
operation = 'advance' if fault in ('advanced', 'absent-advance', 'bad-generation') else 'fence'
if fault == 'absent-advance': guard = {'kind': 'absent'}
if fault == 'wrong-source': candidate['sourceSha'] = 'd' * 40
if fault == 'wrong-version': candidate['version'] = 'other'
if fault == 'digest-drift': executable.write_text('changed bytes')
if fault == 'binary-mode': executable.chmod(0o777); candidate['appDigest'] = app_digest(app)
if fault == 'binary-link':
    target = app / 'Contents/MacOS/Other'; target.write_text('other'); target.chmod(0o700)
    executable.unlink(); executable.symlink_to(target); candidate['appDigest'] = app_digest(app)
calls = []
os.environ['T3CODE_JONES_TRIAL_DESCRIPTOR'] = 'must-not-reach-transition'
def child(command, **kwargs):
    calls.append(command)
    assert command == [str(executable), str(app / 'Contents/Resources/app.asar/apps/server/dist/bin.mjs'), '__jones-native-authority-transition']
    request = json.loads(kwargs['input'])
    assert request['candidate'] == {key: candidate[key] for key in ('version', 'sourceSha', 'sourceTree')}
    assert request['baseDir'] == expected['home'] and request['operation'] == operation
    assert kwargs['env']['ELECTRON_RUN_AS_NODE'] == '1' and 'T3CODE_JONES_TRIAL_DESCRIPTOR' not in kwargs['env']
    if fault == 'timeout': raise subprocess.TimeoutExpired(command, 30)
    response = {'protocol': 1, 'operation': 'fence', 'guard': {'kind': 'absent'} if fault == 'absent' else guard}
    if operation == 'advance':
        assert request['guard'] == guard
        response = {'protocol': 1, 'operation': 'advance', 'state': 'absent'} if guard == {'kind': 'absent'} else {'protocol': 1, 'operation': 'advance', 'state': 'advanced', 'authorityNamespace': guard['authorityNamespace'], 'storeGeneration': 99 if fault == 'bad-generation' else 3}
    if fault == 'bad-guard': response['guard'] = dict(guard, recordSha256='-' * 64)
    raw = json.dumps(response).encode()
    if fault == 'malformed': raw = b'{'
    if fault == 'trailing': raw += b' trailing'
    if fault == 'oversized': raw = b' ' * 16385
    return type('Result', (), {'returncode': 1 if fault == 'nonzero' else 0, 'stdout': raw})()
subprocess.run = child
try: result = native_authority_transition(expected, candidate, operation, guard if operation == 'advance' else None)
except RuntimeError:
    assert fault not in ('fenced', 'absent', 'advanced', 'absent-advance')
else:
    assert fault in ('fenced', 'absent', 'advanced', 'absent-advance')
    assert result == ({'kind': 'absent'} if fault == 'absent' else guard) if operation == 'fence' else result['state'] in ('advanced', 'absent')
assert len(calls) == (0 if fault in ('wrong-source', 'wrong-version', 'digest-drift', 'binary-link', 'binary-mode') else 1)
`;
        await runPython(nativeFunctions + "\n" + scenario, [f.directory, fault], {
          encoding: "utf8",
          maxBuffer: 1024 * 1024,
          timeout: 10000,
        });
      } finally {
        await f.cleanup();
      }
    },
  );

  it("launches the exact bundle once through LaunchServices with an explicit environment", async () => {
    const nativeFunctions = jonesNativeHelperSource.split(
      "\nparser = argparse.ArgumentParser()",
    )[0];
    const scenario = String.raw`
manifest_path = pathlib.Path('/synthetic/jones-active-install.json')
active = {'home': '/synthetic', 'profile': '/synthetic-profile', 'generation': 'new-generation',
          'appPath': '/synthetic/Jones.app', 'executablePath': '/synthetic/Jones.app/Contents/MacOS/Jones'}
for name in ('JONES_AMBIENT_SENTINEL', 'ELECTRON_RUN_AS_NODE', 'T3CODE_JONES_TRIAL_DESCRIPTOR',
             'T3CODE_JONES_COLD_CHANNEL_FD', 'T3CODE_JONES_COLD_TRIAL_DESCRIPTOR', 'T3CODE_OTLP_HEADERS',
             'T3CODE_PORT', 'T3CODE_TAILSCALE_SERVE', 'T3CODE_HOST', 'T3CODE_DISABLE_AUTO_UPDATE'):
    os.environ[name] = 'must-not-be-forwarded'
os.environ['T3CODE_NATIVE_AUTHORITY_STATE_DIR'] = '/synthetic/authority'
calls, direct = [], []
def capture(command, **kwargs):
    calls.append((command, kwargs))
    return type('Result', (), {'returncode': 0, 'stdout': json.dumps({'protocol': 1, 'status': 'launched',
        'pid': 456, 'bundlePath': active['appPath'], 'executablePath': active['executablePath']}).encode('ascii')})()
def direct_launch(*args, **kwargs):
    direct.append((args, kwargs))
    return type('Child', (), {'pid': 456})()
subprocess.run = capture
subprocess.Popen = direct_launch
proof = {'pid': 456, 'startSec': 100, 'startUsec': 2, 'executable': '/synthetic/ResolvedJonesImage'}
kernel_process_sample = lambda pid: (dict(proof), 1)
def forbidden_legacy(*args, **kwargs): raise AssertionError('New launch used legacy process inspection')
process_identity = process_start = forbidden_legacy
os.path.samefile = lambda left, right: left == proof['executable'] and right == active['executablePath']
read = lambda path: {'listener': 'http://127.0.0.1:3777'}
for descriptor in (None, pathlib.Path('/synthetic/trial.json')):
    calls.clear()
    proof = launch(active, descriptor)
    assert direct == [], 'Direct exec inherits the invoker privacy attribution and ambient environment'
    assert len(calls) == 1
    command, options = calls[0]
    assert command[:4] == ['/usr/bin/osascript', '-l', 'JavaScript', '-e'] and len(command) == 6
    wanted = {'T3CODE_HOME': active['home'], 'T3CODE_DESKTOP_USER_DATA_DIR': active['profile'],
              'T3CODE_JONES_ACTIVE_MANIFEST': str(manifest_path), 'T3CODE_JONES_ACTIVE_GENERATION': active['generation'],
              'T3CODE_NATIVE_AUTHORITY_STATE_DIR': '/synthetic/authority'}
    if descriptor:
        wanted.update(T3CODE_JONES_TRIAL_DESCRIPTOR=str(descriptor), T3CODE_PORT='3777')
    assert json.loads(command[5]) == {'appPath': active['appPath'], 'environment': wanted}
    assert options['env'] == dict({'PATH': '/usr/bin:/bin:/usr/sbin:/sbin'},
        **{name: os.environ[name] for name in ('HOME', 'TMPDIR', 'USER', 'LOGNAME') if name in os.environ})
    assert options['stdin'] == subprocess.DEVNULL and options['stdout'] == subprocess.PIPE
    assert options['stderr'] == subprocess.DEVNULL and options['timeout'] == 30
    assert proof == {'pid': 456, 'startSec': 100, 'startUsec': 2, 'executable': '/synthetic/ResolvedJonesImage'}
del os.environ['T3CODE_NATIVE_AUTHORITY_STATE_DIR']
launch(active)
assert 'T3CODE_NATIVE_AUTHORITY_STATE_DIR' not in json.loads(calls[-1][0][5])['environment']
`;
    await runPython(nativeFunctions + "\n" + scenario, [], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 10000,
    });
  });

  it("rolls back with homogeneous kernel candidate and backend proofs without legacy inspection", async () => {
    const f = await fixture();
    try {
      const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];
      const runtime = activationScenario.split("\nif fault in ('interrupted-trial'")[0];
      const scenario = String.raw`
candidate_proof = {'pid': 456, 'startSec': 100, 'startUsec': 0, 'executable': str(previous_app / 'Contents/MacOS/Jones')}
backend_proof = {'pid': 654, 'startSec': 101, 'startUsec': 0, 'executable': '/synthetic/backend'}
launch_fixture = launch
def kernel_launch(active, descriptor=None):
    launch_fixture(active, descriptor)
    return dict(candidate_proof, pid=789) if descriptor is None else dict(candidate_proof)
launch = kernel_launch
def forbidden_legacy(*args, **kwargs): raise AssertionError('New candidate rollback used legacy inspection')
process_identity = process_start = forbidden_legacy
bound = False
def sample(pid):
    global bound
    events.append('identity:' + str(pid))
    if pid == 654: bound = True; return dict(backend_proof), 456
    return dict(candidate_proof), 1
kernel_process_sample = sample
kernel_process_identity = lambda pid: sample(pid)[0]
original_binding = same_binding
same_binding = lambda left, right: False if bound and left == right == expected else original_binding(left, right)
stopped = []
def capture_stop(proofs):
    if 'candidate-launch' in events:
        assert valid_kernel_processes(proofs), proofs
        stopped.append(proofs)
    events.append('stop:' + str(len(proofs)))
stop_exact = capture_stop
activate(tx / 'intent.json')
journal = read(tx / 'journal.json')
assert journal['phase'] == 'rolled-back', journal
assert 'Active manifest changed before commit' in journal['message']
assert stopped == [[candidate_proof, backend_proof]], stopped
assert journal['candidateWriter'] == candidate_proof and journal['backendWriter'] == backend_proof
assert journal['trialReceipt']['backendProcess'] == {'pid': 654, 'identity': 'tracked-native-backend'}
assert read(manifest_path) == expected
`;
      await runPython(`${definitions}\n${runtime}\n${scenario}`, [f.directory, "success"], {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        timeout: 10000,
      });
    } finally {
      await f.cleanup();
    }
  });

  it.each([
    "backend-parent",
    "backend-before-candidate",
    "changed-backend",
    "dead-backend",
    "candidate-gone",
    "invalid-backend",
    "missing-backendProcess",
    "kernel-receipt",
    "binding-eperm",
    "binding-recovery-eperm",
    "relaunch-eperm",
  ])(
    "refuses unbound trial writers and retains separate kernel diagnostics for %s",
    async (fault) => {
      const f = await fixture();
      try {
        const definitions = jonesNativeHelperSource.split(
          "\nparser = argparse.ArgumentParser()",
        )[0];
        const runtime = activationScenario.split("\nif fault in ('interrupted-trial'")[0];
        const scenario = String.raw`
stops = []
fixture_stop = stop_exact
def observed_stop(proofs):
    if 'candidate-launch' in events: stops.extend(proofs)
    return fixture_stop(proofs)
stop_exact = observed_stop
activate(tx / 'intent.json')
journal = read(tx / 'journal.json')
assert journal['phase'] == ('blocked' if fault == 'binding-recovery-eperm' else 'rolled-back'), journal
assert all(proof['pid'] != 654 for proof in stops), stops
assert 'backendWriter' not in journal
assert not (tx / 'commit-grant.json').exists() and read(manifest_path) == expected
if fault in ('invalid-backend', 'missing-backendProcess', 'kernel-receipt'):
    assert 'identity:654' not in events
if fault in ('backend-parent', 'backend-before-candidate', 'changed-backend', 'kernel-receipt'):
    assert 'Candidate did not prove the exact backend process.' in journal['message']
if fault == 'dead-backend': assert 'Candidate backend stopped before commit.' in journal['message']
if fault == 'candidate-gone': assert 'Candidate app stopped.' in journal['message']
if fault in ('binding-eperm', 'binding-recovery-eperm'):
    assert journal['diagnostics'] == {'error': 'process-inspection-failed', 'call': 'proc_pidinfo', 'errno': 1}
if fault == 'binding-recovery-eperm':
    assert journal['recoveryDiagnostics'] == {'error': 'process-inspection-failed', 'call': 'proc_pidpath', 'errno': 1}
    assert 'restart-previous' not in events
if fault == 'relaunch-eperm':
    assert journal['relaunch'] == 'failed'
    assert journal['relaunchDiagnostics'] == {'error': 'process-inspection-failed', 'call': 'proc_pidpath', 'errno': 1}
    assert 'Candidate trial identity does not match install intent.' in journal['message']
`;
        await runPython(`${definitions}\n${runtime}\n${scenario}`, [f.directory, fault], {
          encoding: "utf8",
          maxBuffer: 1024 * 1024,
          timeout: 10000,
        });
      } finally {
        await f.cleanup();
      }
    },
  );

  it("rejects unproved LaunchServices outcomes after one attempt without direct fallback", async () => {
    const nativeFunctions = jonesNativeHelperSource.split(
      "\nparser = argparse.ArgumentParser()",
    )[0];
    const scenario = String.raw`
manifest_path = pathlib.Path('/synthetic/jones-active-install.json')
active = {'home': '/synthetic', 'profile': '/synthetic-profile', 'generation': 'previous',
          'appPath': '/synthetic/Old Jones.app', 'executablePath': '/synthetic/Old Jones.app/Contents/MacOS/Jones'}
good = {'protocol': 1, 'status': 'launched', 'pid': 456,
        'bundlePath': active['appPath'], 'executablePath': active['executablePath']}
cases = ['timeout', 'os-error', 'nonzero', 'oversized', 'non-ascii', 'malformed', 'list', 'protocol-missing',
         'protocol-wrong', 'protocol-boolean', 'failed', 'unavailable', 'pid-zero', 'pid-negative', 'pid-boolean',
         'pid-string', 'pid-missing', 'bundle-missing', 'bundle-wrong', 'executable-missing', 'executable-wrong',
         'exited', 'identity-wrong', 'identity-prefix', 'identity-io', 'identity-eperm']
for fault in cases:
    calls, direct, observed = [], [], []
    def capture(command, **kwargs):
        calls.append(command)
        if fault == 'timeout': raise subprocess.TimeoutExpired(command, 30)
        if fault == 'os-error': raise OSError('must-not-leak-environment-or-command')
        reply = dict(good)
        if fault == 'protocol-missing': reply.pop('protocol')
        if fault == 'protocol-wrong': reply['protocol'] = 2
        if fault == 'protocol-boolean': reply['protocol'] = True
        if fault in ('failed', 'unavailable'): reply = {'protocol': 1, 'status': fault, 'domain': 'NSOSStatusErrorDomain', 'code': -10810}
        if fault.startswith('pid-'):
            reply['pid'] = {'pid-zero': 0, 'pid-negative': -1, 'pid-boolean': True, 'pid-string': '456', 'pid-missing': None}[fault]
        if fault == 'bundle-missing': reply.pop('bundlePath')
        if fault == 'bundle-wrong': reply['bundlePath'] = '/substituted.app'
        if fault == 'executable-missing': reply.pop('executablePath')
        if fault == 'executable-wrong': reply['executablePath'] = '/substituted/Jones'
        raw = json.dumps(reply).encode('ascii')
        if fault == 'oversized': raw = b' ' * 16385
        if fault == 'non-ascii': raw = b'\xff'
        if fault == 'malformed': raw = b'{'
        if fault == 'list': raw = b'[]'
        return type('Result', (), {'returncode': 1 if fault == 'nonzero' else 0, 'stdout': raw})()
    def direct_launch(*args, **kwargs):
        direct.append(args)
        raise AssertionError('Direct fallback attempted')
    def identity(pid):
        observed.append(pid)
        if fault == 'exited': raise KernelProcessError('process-exited', 'proc_pidinfo', 3)
        if fault == 'identity-eperm': raise KernelProcessError('process-inspection-failed', 'proc_pidpath', 1)
        path = '/some/other/app' if fault == 'identity-wrong' else active['executablePath'] + '-substituted'
        return {'pid': pid, 'startSec': 100, 'startUsec': 0, 'executable': path}, 1
    def samefile(left, right):
        if fault == 'identity-io': raise FileNotFoundError('Synthetic image disappeared')
        return left == right
    os.path.samefile = samefile
    subprocess.run, subprocess.Popen, kernel_process_sample = capture, direct_launch, identity
    try: launch(active)
    except RuntimeError as error:
        assert 'must-not-leak' not in str(error) and '/usr/bin/osascript' not in str(error)
        if fault == 'identity-eperm': assert error.diagnostic == {'error': 'process-inspection-failed', 'call': 'proc_pidpath', 'errno': 1}
    else: raise AssertionError('Unproved launch accepted: ' + fault)
    assert len(calls) == 1 and direct == [], fault
    assert observed == ([456] if fault in ('exited', 'identity-wrong', 'identity-prefix', 'identity-io', 'identity-eperm') else []), fault
`;
    await runPython(nativeFunctions + "\n" + scenario, [], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 10000,
    });
  });

  it("admits launch support only for the exact availability reply", async () => {
    const nativeFunctions = jonesNativeHelperSource.split(
      "\nparser = argparse.ArgumentParser()",
    )[0];
    const scenario = String.raw`
replies = [{'protocol': 1, 'status': 'available'}, {'protocol': True, 'status': 'available'},
           {'protocol': 2, 'status': 'available'}, {'protocol': 1, 'status': 'available', 'extra': True},
           {'protocol': 1, 'status': 'unavailable'}, {'protocol': 1, 'status': 'launched'}, {}, [], None]
for reply in replies:
    calls = []
    def capture(command, **kwargs):
        calls.append(command)
        assert json.loads(command[5]) == {'probe': True}
        return type('Result', (), {'returncode': 0, 'stdout': json.dumps(reply).encode('ascii')})()
    subprocess.run = capture
    assert launch_services_available() is (reply is replies[0]), reply
    assert len(calls) == 1
calls = []
def unavailable(command, **kwargs):
    calls.append(command)
    raise OSError('Synthetic unavailable osascript')
subprocess.run = unavailable
assert launch_services_available() is False and len(calls) == 1
`;
    await runPython(nativeFunctions + "\n" + scenario, [], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 10000,
    });
  });

  it("keeps the validated LaunchServices script parseable through the raw materializer", async () => {
    const nativeFunctions = jonesNativeHelperSource.split(
      "\nparser = argparse.ArgumentParser()",
    )[0];
    const script = JSON.parse(
      await runPython(nativeFunctions + "\nprint(json.dumps(LAUNCH_SERVICES_SCRIPT))", [], {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        timeout: 10000,
      }),
    ) as string;
    expect(script).not.toContain("`");
    expect(script).not.toContain("${");
    expect(() => new Function(script)).not.toThrow();
  });

  it("rejects strict flags in older parsers and non-manual actions before any effect", async () => {
    const f = await fixture();
    try {
      const flag = "parser.add_argument('--require-clone', action='store_true')\n";
      const guard =
        "if args.require_clone and not (args.inspect_manual_install or args.manual_install): parser.error('--require-clone requires a manual installation action')\n";
      expect(jonesNativeHelperSource.split(flag)).toHaveLength(2);
      expect(jonesNativeHelperSource.split(guard)).toHaveLength(2);
      const older = jonesNativeHelperSource.replace(flag, "").replace(guard, "");
      const manifest = NodePath.join(f.directory, "runtime", "absent.json");
      for (const [source, arguments_, message] of [
        [
          older,
          [
            "--inspect-manual-install",
            "plan.json",
            "--plan-sha256",
            "0".repeat(64),
            "--require-clone",
          ],
          "unrecognized arguments: --require-clone",
        ],
        [
          jonesNativeHelperSource,
          ["--require-clone", "--launch"],
          "--require-clone requires a manual installation action",
        ],
      ] as const) {
        const result = await spawnAsync(
          "python3",
          ["-I", "-", "--manifest", manifest, ...arguments_],
          { input: source, encoding: "utf8", timeout: 10_000 },
        );
        expect(result.status).toBe(2);
        expect(result.stderr).toContain(message);
        expect(await NodeFSP.readdir(f.directory)).toEqual([]);
      }
    } finally {
      await f.cleanup();
    }
  });

  it.each([
    "success",
    "flag-only",
    "plan-only",
    "unknown-policy",
    "clonefile-unavailable",
    "cross-volume",
    "enotsup",
    "exdev",
    "enospc-shm",
    "enospc-settings",
    "reserve-denied",
    "low-space",
    "launch-unknown",
    "cleanup-held",
    "cleanup-record-failed",
  ])("runs clone-required manual installation with %s", async (fault) => {
    const f = await fixture();
    try {
      const nativeFunctions = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      )[0];
      const setup = activationScenario.split("\nevents = []")[0];
      const result = JSON.parse(
        await runPython(
          nativeFunctions +
            "\n" +
            setup +
            "\n" +
            manualInstallSetup +
            "\n" +
            cloneRequiredManualScenario,
          [f.directory, "success", fault],
          { encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 10_000 },
        ),
      ) as { passed: boolean };
      expect(result.passed).toBe(true);
    } finally {
      await f.cleanup();
    }
  });

  it("preserves nested bundle modes, files and internal links under umask 077", async () => {
    const f = await fixture();
    try {
      const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];
      const scenario = String.raw`
root = pathlib.Path(sys.argv[1])
source, copied = root / 'stage.app', root / 'copied.app'
bin_dir = source / 'Contents' / 'MacOS'
bin_dir.mkdir(parents=True)
(source / 'Contents').chmod(0o755)
bin_dir.chmod(0o751)
binary = bin_dir / 'Jones'
binary.write_bytes(b'synthetic executable')
binary.chmod(0o755)
(source / 'entry').symlink_to('Contents/MacOS/Jones')
before = app_digest(source)
mask = os.umask(0o077)
try: clone_tree(source, copied)
finally: os.umask(mask)
assert app_digest(source) == before == app_digest(copied)
assert os.readlink(copied / 'entry') == 'Contents/MacOS/Jones'
`;
      await runPython(definitions + "\n" + scenario, [f.directory], {
        encoding: "utf8",
        timeout: 10000,
      });
    } finally {
      await f.cleanup();
    }
  });

  it.each([
    "response-lost",
    "interrupted-witness",
    "full-retry",
    "auto-clear",
    "planless",
    "copy-mode",
    "arbitrary-message",
    "relaunched-writes",
    "pair-mtime",
    "incoming-content",
    "incoming-executable-mode",
    "receipt-phase",
    "changed-plan-bytes",
    "replaced-plan-inode",
    "stable-drift",
    "manifest-drift",
    "symlink-witness",
    "foreign-witness",
    "forged-marker",
    "pair-sidecar",
    "reserve-inode",
    "swapped-generation",
    "live-database-unreadable",
    "writer-active",
    "writer-inspection-failed",
    "stale-proof",
  ])("classifies and settles a paired pre-swap abort from invariants: %s", async (fault) => {
    const f = await fixture();
    try {
      const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];
      const setup = activationScenario.split("\nevents = []")[0];
      const scenario = String.raw`
import errno
copy_mode = manual_fault == 'copy-mode'
expected = dict(installed)
durable(manifest_path, expected)
plan['expectedManifestSha256'] = digest(manifest_path)
(candidate_app / 'Contents').chmod(0o755)
candidate['appDigest'] = app_digest(candidate_app)
captured = {'pid': 123, 'startSec': 100, 'startUsec': 42, 'executable': expected['executablePath']}
plan['processes'] = [captured]
if not copy_mode: plan['stateRecovery'] = 'clone-required'
durable(plan_path, plan, True)
wal = pathlib.Path(str(database) + '-wal')
wal.write_bytes(b'previous-wal')
def exited(pid):
    assert pid == captured['pid']
    raise KernelProcessError('process-exited', 'proc_pidinfo', errno.ESRCH)
kernel_process_identity = exited
stop_exact = lambda proofs: None
prove_quiescence = lambda active: None
def fixture_clone(source, target, flags):
    assert flags == 1
    shutil.copy2(os.fsdecode(source), os.fsdecode(target))
    return 0
darwin_clonefile = lambda: fixture_clone
def historical_umask_copy(source, target):
    shutil.copytree(source, target, symlinks=True)
    (target / 'Contents').chmod(0o700)
qualified_copy, qualified_swap = clone_tree, swap_bundle
clone_tree = historical_umask_copy
def forbidden(*args): raise AssertionError('Settlement crossed the bundle-swap boundary')
swap_bundle = launch = forbidden
activation_lock = manifest_path.with_name('jones-activation.lock').open('x+')
activation_lock.write('jones-activation-lock-v1\n')
activation_lock.flush()
fcntl.flock(activation_lock, fcntl.LOCK_EX)
retention_exclusion_descriptor, retention_exclusion_held = activation_lock.fileno(), True
try: manual_install(plan_path, digest(plan_path), apply=True, clone_required=not copy_mode)
except RuntimeError as error: assert str(error) == 'Staged app integrity changed during bundle preparation.', str(error)
else: raise AssertionError('Historical copy should have failed before swap')
directory, = (manifest_path.parent / 'jones-manual-installs').iterdir()
identifier = directory.name
receipt_path, marker = directory / 'receipt.json', directory / 'aborted-before-swap.json'
pair = directory / 'previous-pair'
incoming = previous_app.with_name(previous_app.name + '.jones-incoming-' + identifier)
retained = runtime_previous
reserve = directory / 'recovery-reserve.bin'
receipt = read(receipt_path)
assert receipt['phase'] == 'held' and receipt['stoppedAt'] == 'paired'
assert reserve.is_file() != copy_mode and not (directory / 'recovery-journal-reserve.bin').exists()
assert ('recoveryReserves' in receipt) != copy_mode and receipt['stateRecovery'] == ('clone-or-copy' if copy_mode else 'clone-required')
assert (pair / 'state.sqlite-wal').read_bytes() == wal.read_bytes()
assert not (pair / 'state.sqlite-shm').exists() and not retained.exists() and incoming.is_dir()
if manual_fault == 'arbitrary-message':
    # The failure text is a diagnostic, never a recovery key.
    durable(receipt_path, dict(receipt, message='Synthetic unrelated failure: EIO while copying Frameworks'))
    receipt = read(receipt_path)
if manual_fault == 'relaunched-writes':
    # The old app was started again; its own writes never make a pre-swap abort ambiguous.
    with sqlite3.connect(database) as db: db.execute("INSERT INTO identity VALUES ('relaunched-old-app')")
    (home / 'settings.json').write_text('{"fixture":"relaunched-settings"}')
live = {p: digest(p) for p in [manifest_path, receipt_path, database, wal, home / 'settings.json']}
installed_digest = app_digest(previous_app)
def inspect(): return manual_settlement(identifier, plan_path)
def refused(action):
    try: action()
    except (RuntimeError, SelectionRefused, OSError): return
    raise AssertionError('Accepted changed settlement evidence: ' + manual_fault)
def preflight(): return manual_install(plan_path, digest(plan_path), clone_required=not copy_mode)
# Unsettled, the abort blocks database retirement and Laptop startup admission,
# but the read-only classifier proves it abort-clean for the doctor and preflight.
refused(lambda: database_admission(read(manifest_path)))
assert manual_classify(directory)['class'] == 'abort-clean', manual_classify(directory)
pending = preflight()
assert pending['status'] == 'ready' and pending['pendingSettlements'] == [{'transactionId': identifier, 'stoppedAt': 'paired'}]
assert not marker.exists() and not list(directory.glob('manual-settlement-proof-*')) and pair.is_dir() and incoming.is_dir()
result = inspect()
proof = result['proofSha256']
witness = directory / ('manual-settlement-proof-' + proof + '.json')
assert result == {'status': 'ready', 'proofSha256': proof, 'transactionId': identifier, 'stoppedAt': 'paired'} and not marker.exists()
settles = manual_fault in ('response-lost', 'interrupted-witness', 'full-retry', 'auto-clear', 'planless', 'copy-mode',
    'arbitrary-message', 'relaunched-writes', 'pair-mtime', 'incoming-content', 'incoming-executable-mode')
if settles:
    if manual_fault in ('pair-mtime', 'incoming-content', 'incoming-executable-mode'):
        if manual_fault == 'pair-mtime':
            paired_db = pair / 'state.sqlite'
            info = paired_db.stat()
            os.utime(paired_db, ns=(info.st_atime_ns, info.st_mtime_ns - 2_000_000_000))
        if manual_fault == 'incoming-content': (incoming / 'Contents/MacOS/Jones').write_text('tampered payload')
        if manual_fault == 'incoming-executable-mode':
            executable = incoming / 'Contents/MacOS/Jones'
            executable.chmod(stat.S_IMODE(executable.stat().st_mode) ^ 0o100)
        # The inspected proof binds exact artifacts: a change needs a fresh proof.
        refused(lambda: manual_settlement(identifier, plan_path, proof))
        assert not marker.exists()
        proof = inspect()['proofSha256']
        witness = directory / ('manual-settlement-proof-' + proof + '.json')
    if manual_fault == 'interrupted-witness':
        link = os.link
        def crash_before_commit(source, target, **kwargs):
            if target == marker: raise OSError('Synthetic interruption before the commit link')
            return link(source, target, **kwargs)
        os.link = crash_before_commit
        try: refused(lambda: manual_settlement(identifier, plan_path, proof))
        finally: os.link = link
        assert not marker.exists() and witness.is_file() and not manual_aborted_before_swap(directory)
        # A crash while writing a witness may leave an exact short prefix. It admits
        # nothing by itself; the preflight reproves the invariants before settling.
        with witness.open('r+b') as stream: stream.truncate(witness.stat().st_size // 2)
        assert preflight()['pendingSettlements'] == [{'transactionId': identifier, 'stoppedAt': 'paired'}]
        assert not marker.exists() and pair.is_dir()
    if manual_fault == 'response-lost':
        sync = sync_parent
        def lose_response(path):
            sync(path)
            if path == marker: raise OSError('Synthetic interruption after durable commit')
        sync_parent = lose_response
        try: refused(lambda: manual_settlement(identifier, plan_path, proof))
        finally: sync_parent = sync
        # Committed before the release: the artifacts wait for the retry.
        assert marker.samefile(witness) and manual_aborted_before_swap(directory) and pair.is_dir()
        state = manual_classify(directory)
        assert state['class'] == 'abort-clean' and state['reason'] == 'release-pending', state
    if manual_fault in ('full-retry', 'auto-clear'):
        if manual_fault == 'full-retry': assert manual_settlement(identifier, plan_path, proof)['status'] == 'settled'
        clone_tree, swap_bundle = qualified_copy, qualified_swap
        launches = []
        def launch(active):
            assert active['sourceSha'] == candidate['sourceSha'] and active['generation'] != identifier
            launches.append(dict(active))
            return dict(captured, pid=456)
        mask = os.umask(0o077)
        try: outcome = manual_install(plan_path, digest(plan_path), apply=True, clone_required=not copy_mode)
        finally: os.umask(mask)
        assert outcome['status'] == 'launched' and launches == [read(manifest_path)]
        new_receipt = pathlib.Path(outcome['receiptPath'])
        assert new_receipt.parent != directory and read(new_receipt)['phase'] == 'launched'
        assert app_digest(previous_app) == candidate['appDigest'] and app_digest(retained) == installed['appDigest']
    elif manual_fault == 'planless':
        settled = manual_settle_abort(directory, 'install-doctor')
        assert settled == {'status': 'settled', 'proofSha256': settled['proofSha256'], 'transactionId': identifier,
                           'recoveryReserves': 'released', 'stateArtifacts': 'released'}, settled
    else:
        settled = manual_settlement(identifier, plan_path, proof)
        assert settled == {'status': 'settled', 'proofSha256': proof, 'transactionId': identifier,
                           'recoveryReserves': 'released', 'stateArtifacts': 'released'}, settled
    record = json.loads(marker.read_bytes())
    witness = directory / ('manual-settlement-proof-' + record['proofSha256'] + '.json')
    assert record['proof'].get('settledBy') == {'planless': 'install-doctor', 'auto-clear': 'manual-install-preflight'}.get(manual_fault)
    # The receipt and both commit names remain as the audit record; capacity,
    # the unswapped candidate copy and the stale state pair are released.
    assert marker.is_file() and marker.samefile(witness) and marker.stat().st_nlink == 2
    assert sorted(p.name for p in directory.iterdir()) == sorted(['receipt.json', marker.name, witness.name])
    assert not reserve.exists() and not pair.exists() and not incoming.exists()
    assert all(digest(path) == sha for path, sha in live.items() if manual_fault not in ('full-retry', 'auto-clear') or path != manifest_path)
    if manual_fault not in ('full-retry', 'auto-clear'):
        assert app_digest(previous_app) == installed_digest and not retained.exists()
    assert manual_aborted_before_swap(directory) and manual_classify(directory)['class'] == 'settled'
    committed_marker = marker.read_bytes()
    assert manual_settlement(identifier, plan_path, record['proofSha256'])['status'] == 'settled'
    assert manual_settlement(identifier, plan_path)['status'] == 'settled' and marker.read_bytes() == committed_marker
    # A settled paired abort no longer blocks database retirement or later installs.
    database_admission(read(manifest_path))
    if manual_fault not in ('full-retry', 'auto-clear'): assert preflight()['pendingSettlements'] == []
    if manual_fault == 'response-lost':
        durable(receipt_path, dict(receipt, phase='launched'))
        try: trusted = manual_aborted_before_swap(directory)
        except (RuntimeError, SelectionRefused, OSError): trusted = False
        assert not trusted, 'Terminal marker still trusted a replaced held receipt'
        refused(lambda: manual_install(plan_path, digest(plan_path), clone_required=True))
else:
    if manual_fault == 'receipt-phase': durable(receipt_path, dict(receipt, stoppedAt='swap-intent'))
    if manual_fault == 'changed-plan-bytes': plan_path.write_bytes(plan_path.read_bytes() + b'\n')
    if manual_fault == 'replaced-plan-inode':
        original_plan = root / 'first-plan-inode'
        plan_path.rename(original_plan)
        shutil.copy2(original_plan, plan_path)
        assert digest(plan_path) == receipt['planSha256']
    if manual_fault == 'stable-drift': (previous_app / 'Contents/MacOS/Jones').write_bytes(b'changed installed executable')
    if manual_fault == 'manifest-drift': durable(manifest_path, dict(expected, generation='other'))
    if manual_fault == 'symlink-witness': witness.symlink_to(root / 'absent-witness-target')
    if manual_fault == 'foreign-witness':
        (directory / ('manual-settlement-proof-' + 'f' * 64 + '.json')).write_bytes(b'foreign proof')
    if manual_fault == 'forged-marker':
        # A byte-identical regular second copy cannot substitute for the atomic commit link.
        def separate_marker(source, target, **kwargs):
            if target == marker: return shutil.copyfile(source, target)
            return link(source, target, **kwargs)
        link = os.link
        os.link = separate_marker
        try: refused(lambda: manual_settlement(identifier, plan_path, proof))
        finally: os.link = link
        assert marker.read_bytes() == witness.read_bytes() and not marker.samefile(witness)
    if manual_fault == 'pair-sidecar': (pair / 'state.sqlite-shm').write_bytes(b'unexpected')
    if manual_fault == 'reserve-inode':
        reserve.rename(root / 'original-reserve')
        shutil.copy2(root / 'original-reserve', reserve)
    if manual_fault == 'swapped-generation':
        retained.parent.mkdir(mode=0o700)
        retained.mkdir()
    if manual_fault == 'live-database-unreadable': database.write_bytes(b'not a database')
    if manual_fault == 'writer-active': kernel_process_identity = lambda pid: captured
    if manual_fault == 'writer-inspection-failed':
        def kernel_process_identity(pid): raise KernelProcessError('process-inspection-failed', 'proc_pidpath', errno.EPERM)
    if manual_fault == 'stale-proof': proof = '0' * 64
    elif manual_fault == 'replaced-plan-inode': assert inspect()['proofSha256'] != proof
    else: refused(inspect)
    refused(lambda: manual_settlement(identifier, plan_path, proof))
    assert marker.exists() == (manual_fault == 'forged-marker')
    if manual_fault != 'manifest-drift': assert digest(manifest_path) == live[manifest_path]
    assert not (root / 'absent-witness-target').exists()
    # Fail-closed holds: the doctor and preflight preserve every artifact and name the invariant.
    reasons = {'receipt-phase': 'mid-swap', 'stable-drift': 'installed-app-changed', 'manifest-drift': 'manifest-changed',
               'forged-marker': 'witness-unknown', 'pair-sidecar': 'pair-inventory-changed', 'reserve-inode': 'reserve-changed',
               'swapped-generation': 'previous-bundle-present', 'live-database-unreadable': 'database-integrity-unavailable'}
    if manual_fault in reasons:
        state = manual_classify(directory)
        assert state['class'] == 'hold' and state['reason'] == reasons[manual_fault], state
        refused(lambda: manual_settle_abort(directory, 'install-doctor'))
        refused(preflight)
        assert pair.is_dir() and incoming.is_dir() and reserve.exists() and marker.exists() == (manual_fault == 'forged-marker')
activation_lock.close()
`;
      await runPython(
        definitions + "\n" + setup + "\n" + manualInstallSetup + "\n" + scenario,
        [f.directory, "success", fault],
        { encoding: "utf8", timeout: 20000 },
      );
    } finally {
      await f.cleanup();
    }
  });

  it.each([
    "success",
    "legacy-receipt",
    "clone-or-copy",
    "response-lost",
    "release-interrupted",
    "active-changed",
    "installed-app-changed",
    "backup-present",
    "incoming-present",
    "pair-present",
    "partial-pair",
    "arbitrary-message",
    "planless",
    "stopped-at-paired",
    "stopped-at-swap-intent",
    "phase-not-held",
    "reserve-replaced",
    "reserve-missing",
    "journal-reserve-present",
    "unknown-file",
    "reserve-ownership-uncertain",
    "writer-alive",
    "changed-plan-bytes",
    "maintenance",
    "stale-proof",
  ])("classifies and settles a preparing pre-swap abort from invariants: %s", async (fault) => {
    const f = await fixture();
    try {
      const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];
      const setup = activationScenario.split("\nevents = []")[0];
      const scenario = String.raw`
import errno
from types import SimpleNamespace
clone_required = manual_fault != 'clone-or-copy'
expected = dict(installed)
durable(manifest_path, expected)
plan['expectedManifestSha256'] = digest(manifest_path)
captured = {'pid': 123, 'startSec': 100, 'startUsec': 42, 'executable': expected['executablePath']}
plan['processes'] = [captured]
if clone_required: plan['stateRecovery'] = 'clone-required'
durable(plan_path, plan, True)
running = {'captured': True}
def kernel_identity(pid):
    assert pid == captured['pid']
    if running['captured']: return captured
    raise KernelProcessError('process-exited', 'proc_pidinfo', errno.ESRCH)
kernel_process_identity = kernel_identity
def stop(proofs):
    assert proofs == [captured]
    running['captured'] = False
stop_exact = stop
def fixture_clone(source, target, flags):
    shutil.copy2(os.fsdecode(source), os.fsdecode(target))
    return 0
darwin_clonefile = lambda: fixture_clone
def forbidden(*args, **kwargs): raise AssertionError('A preparing hold crossed into pairing, copying or swapping')
pair_state = prepare_bundle = swap_bundle = launch = forbidden
# A Chromium helper still maps a profile file after the captured app exits, as on the Laptop.
lsof_calls = []
native_run = subprocess.run
helper_mapping = 'p4242\ncJones Code Helper\nftxt\na \ntREG\nn' + str(profile / 'GPUCache' / 'data_0') + '\n'
def observed_lsof(command, *args, **kwargs):
    if command[0] != '/usr/sbin/lsof': return native_run(command, *args, **kwargs)
    lsof_calls.append(command)
    return SimpleNamespace(returncode=0, stdout=helper_mapping, stderr='')
subprocess.run = observed_lsof
clock = [1000.0]
time.monotonic = lambda: clock[0]
time.sleep = lambda delay: clock.__setitem__(0, clock[0] + delay)
activation_lock = manifest_path.with_name('jones-activation.lock').open('x+')
activation_lock.write('jones-activation-lock-v1\n')
activation_lock.flush()
fcntl.flock(activation_lock, fcntl.LOCK_EX)
retention_exclusion_descriptor, retention_exclusion_held = activation_lock.fileno(), True
manifest_bytes, installed_digest = manifest_path.read_bytes(), app_digest(previous_app)
uncertain = manual_fault == 'reserve-ownership-uncertain'
native_release = release_recovery_reserve
def journal_release_fails(reserves, purpose=None):
    if purpose == 'journal': raise OSError('Synthetic journal reserve release failure')
    return native_release(reserves, purpose)
if uncertain: release_recovery_reserve = journal_release_fails
try: manual_install(plan_path, digest(plan_path), apply=True, clone_required=clone_required)
except QuiescenceError as error: assert str(error) == 'Native descriptor access is unknown; recovery held.', str(error)
else: raise AssertionError('The mapped helper descriptor was accepted')
release_recovery_reserve = native_release
assert len(lsof_calls) > 1, 'Quiescence did not recheck the exiting helper'
directory, = (manifest_path.parent / 'jones-manual-installs').iterdir()
identifier = directory.name
receipt_path, marker = directory / 'receipt.json', directory / 'aborted-before-swap.json'
reserve = directory / 'recovery-reserve.bin'
stable = previous_app
previous = runtime_previous
incoming = stable.with_name(stable.name + '.jones-incoming-' + identifier)
receipt = read(receipt_path)
assert receipt['phase'] == 'held' and receipt['stoppedAt'] == 'preparing'
assert receipt['message'] == 'Native descriptor access is unknown; recovery held.' + ('; recovery reserve ownership uncertain' if uncertain else '')
assert receipt['diagnostics'] == {'error': 'descriptor-access-unknown', 'call': 'lsof', 'attempts': len(lsof_calls), 'descriptorCount': 1,
    'descriptors': 'pid=4242 command=Jones Code Helper fd=txt type=REG access=blank path=GPUCache'}, receipt['diagnostics']
if clone_required:
    assert [item['purpose'] for item in receipt['recoveryReserves']] == ['journal', 'recovery']
    # A failed journal release leaves its exact recorded inode; settlement releases it.
    assert sorted(p.name for p in directory.iterdir()) == sorted(['receipt.json', 'recovery-reserve.bin'] + (['recovery-journal-reserve.bin'] if uncertain else []))
else:
    assert 'recoveryReserves' not in receipt and sorted(p.name for p in directory.iterdir()) == ['receipt.json']
assert manifest_path.read_bytes() == manifest_bytes and app_digest(previous_app) == installed_digest
assert not previous.exists() and not incoming.exists() and not (directory / 'previous-pair').exists()
if manual_fault == 'legacy-receipt':
    # The Laptop's hold predates descriptor diagnostics.
    durable(receipt_path, {key: value for key, value in receipt.items() if key != 'diagnostics'})
    receipt = read(receipt_path)
# In-app updates use the same manual gate as Laptop startup inspection.
handle = '9' * 64
startup_selection = manifest_path.parent / 'jones-updates' / 'staging' / (expected['sourceSha'] + '-' + handle + '.json')
durable(startup_selection, {'schema': 1, 'source': 'jones-actions', 'home': expected['home'], 'profile': expected['profile'],
    'currentVersion': expected['version'], 'installedSource': expected['sourceSha'], 'active': expected, 'app': {'handle': handle}})
def startup(): return inspect_laptop_startup(handle, startup_selection, digest(startup_selection), digest(manifest_path))
def refused(action):
    try: action()
    except (RuntimeError, SelectionRefused, OSError): return
    raise AssertionError('Accepted unproved preparing settlement: ' + manual_fault)
def blocked():
    assert startup()['reason'] == 'manual-install-pending'
    refused(lambda: database_admission(read(manifest_path)))
blocked()
# The read-only classifier proves the abort clean regardless of its failure text;
# the next manual preflight reports it for settlement instead of deadlocking.
assert manual_classify(directory)['class'] == 'abort-clean', manual_classify(directory)
assert manual_install_plan(plan_path, digest(plan_path), clone_required)[3] == [{'transactionId': identifier, 'stoppedAt': 'preparing'}]
receipt_digest = digest(receipt_path)
reserve_identity = (reserve.stat().st_dev, reserve.stat().st_ino) if clone_required else None
calls_before = len(lsof_calls)
if manual_fault == 'active-changed': durable(manifest_path, dict(expected, generation='other'))
if manual_fault == 'installed-app-changed': (previous_app / 'Contents/MacOS/Jones').write_bytes(b'changed installed executable')
if manual_fault == 'backup-present': shutil.copytree(previous_app, previous, symlinks=True)
if manual_fault == 'incoming-present': shutil.copytree(candidate_app, incoming, symlinks=True)
if manual_fault in ('pair-present', 'partial-pair'): (directory / 'previous-pair').mkdir(mode=0o700)
# A pairing failure can leave a partial copy of live state; it is a stale copy, never the live state.
if manual_fault == 'partial-pair': shutil.copy2(database, directory / 'previous-pair' / 'state.sqlite')
if manual_fault == 'arbitrary-message':
    durable(receipt_path, dict(receipt, message='Synthetic: unrelated helper text'))
    receipt_digest = digest(receipt_path)
if manual_fault == 'stopped-at-paired': durable(receipt_path, dict(receipt, stoppedAt='paired'))
if manual_fault == 'stopped-at-swap-intent': durable(receipt_path, dict(receipt, stoppedAt='swap-intent'))
if manual_fault == 'phase-not-held': durable(receipt_path, dict(receipt, phase='preparing'))
if manual_fault == 'reserve-replaced':
    reserve.rename(root / 'original-reserve')
    shutil.copy2(root / 'original-reserve', reserve)
if manual_fault == 'reserve-missing': reserve.unlink()
if manual_fault == 'journal-reserve-present': (directory / 'recovery-journal-reserve.bin').write_bytes(b'unknown')
if manual_fault == 'unknown-file': (directory / 'manual-install.log').write_bytes(b'unknown')
if manual_fault == 'writer-alive': running['captured'] = True
if manual_fault == 'changed-plan-bytes': plan_path.write_bytes(plan_path.read_bytes() + b'\n')
if manual_fault == 'maintenance': (manifest_path.parent / 'jones-maintenance').mkdir()
settles = manual_fault in ('success', 'legacy-receipt', 'clone-or-copy', 'response-lost', 'release-interrupted', 'stale-proof',
    'pair-present', 'partial-pair', 'arbitrary-message', 'reserve-ownership-uncertain', 'planless')
if not settles:
    refused(lambda: manual_settlement(identifier, plan_path))
    refused(lambda: manual_settlement(identifier, plan_path, '0' * 64))
    assert not marker.exists() and not list(directory.glob('manual-settlement-proof-*'))
    if manual_fault not in ('stopped-at-paired', 'stopped-at-swap-intent', 'phase-not-held'):
        assert digest(receipt_path) == receipt_digest
    if manual_fault not in ('reserve-replaced', 'reserve-missing'):
        assert (reserve.stat().st_dev, reserve.stat().st_ino) == reserve_identity
    # Without the original plan the doctor cannot see writers or plan bytes; every
    # other invariant failure is a hold the doctor and preflight also preserve.
    if manual_fault not in ('writer-alive', 'changed-plan-bytes'):
        state = manual_classify(directory)
        assert state['class'] == 'hold', state
        refused(lambda: manual_settle_abort(directory, 'install-doctor'))
        if manual_fault != 'maintenance': refused(lambda: manual_install_plan(plan_path, digest(plan_path), clone_required))
    try: trusted = manual_aborted_before_swap(directory)
    except (RuntimeError, SelectionRefused, OSError): trusted = False
    assert not trusted
elif manual_fault == 'planless':
    settled = manual_settle_abort(directory, 'install-doctor')
    proof = settled['proofSha256']
    assert settled == {'status': 'settled', 'proofSha256': proof, 'transactionId': identifier, 'recoveryReserves': 'released', 'stateArtifacts': 'released'}, settled
    witness = directory / ('manual-settlement-proof-' + proof + '.json')
    assert marker.samefile(witness) and not reserve.exists()
    assert sorted(p.name for p in directory.iterdir()) == sorted(['receipt.json', marker.name, witness.name])
    assert digest(receipt_path) == receipt_digest and manual_classify(directory)['class'] == 'settled'
    # The original plan still names a doctor settlement by its digest.
    assert manual_settlement(identifier, plan_path)['status'] == 'settled'
    assert manual_install(plan_path, digest(plan_path), clone_required=clone_required)['pendingSettlements'] == []
    assert startup()['status'] == 'settled'
    database_admission(read(manifest_path))
else:
    result = manual_settlement(identifier, plan_path)
    proof = result['proofSha256']
    assert result == {'status': 'ready', 'proofSha256': proof, 'transactionId': identifier, 'stoppedAt': 'preparing'}
    # The relaunched app may hold the same files: settlement never relies on quiescence.
    assert len(lsof_calls) == calls_before
    assert not marker.exists() and (reserve.exists() == clone_required)
    witness = directory / ('manual-settlement-proof-' + proof + '.json')
    if manual_fault == 'stale-proof':
        refused(lambda: manual_settlement(identifier, plan_path, '0' * 64))
        assert not marker.exists() and reserve.exists()
        blocked()
    else:
        if manual_fault == 'response-lost':
            sync = sync_parent
            def lose_response(path):
                sync(path)
                if path == marker: raise OSError('Synthetic interruption after durable commit')
            sync_parent = lose_response
            try: refused(lambda: manual_settlement(identifier, plan_path, proof))
            finally: sync_parent = sync
            assert marker.samefile(witness) and reserve.exists() and manual_aborted_before_swap(directory)
        if manual_fault == 'release-interrupted':
            release = release_recovery_reserve
            def interrupted(*args, **kwargs): raise OSError('Synthetic interruption before reserve release')
            release_recovery_reserve = interrupted
            try: refused(lambda: manual_settlement(identifier, plan_path, proof))
            finally: release_recovery_reserve = release
            assert marker.samefile(witness) and reserve.exists() and manual_aborted_before_swap(directory)
        settled = manual_settlement(identifier, plan_path, proof)
        assert settled == {'status': 'settled', 'proofSha256': proof, 'transactionId': identifier, 'recoveryReserves': 'released', 'stateArtifacts': 'released'}, settled
        assert marker.is_file() and marker.samefile(witness) and marker.stat().st_nlink == 2
        assert not reserve.exists() and sorted(p.name for p in directory.iterdir()) == sorted(['receipt.json', marker.name, witness.name])
        # The failure receipt is retained unchanged for audit history.
        assert digest(receipt_path) == receipt_digest and read(receipt_path)['stoppedAt'] == 'preparing'
        assert manual_aborted_before_swap(directory)
        committed_marker = marker.read_bytes()
        assert manual_settlement(identifier, plan_path, proof)['status'] == 'settled'
        assert manual_settlement(identifier, plan_path)['status'] == 'settled' and marker.read_bytes() == committed_marker
        # Settlement unblocks the manual route, startup inspection and database admission.
        assert manual_install(plan_path, digest(plan_path), clone_required=clone_required)['status'] == 'ready'
        assert startup()['status'] == 'settled'
        database_admission(read(manifest_path))
        assert manifest_path.read_bytes() == manifest_bytes and app_digest(previous_app) == installed_digest
        assert not previous.exists() and not incoming.exists()
        # A reappeared reserve or a replaced receipt is no longer trusted.
        if manual_fault == 'success':
            (directory / 'recovery-reserve.bin').write_bytes(b'reappeared')
            refused(lambda: manual_abort_record(directory))
            refused(lambda: manual_install_plan(plan_path, digest(plan_path), clone_required))
            assert startup()['status'] == 'refused'
            refused(lambda: database_admission(read(manifest_path)))
            (directory / 'recovery-reserve.bin').unlink()
            assert manual_aborted_before_swap(directory)
            durable(receipt_path, dict(read(receipt_path), message='replaced'))
            refused(lambda: manual_abort_record(directory))
            refused(lambda: manual_install_plan(plan_path, digest(plan_path), clone_required))
activation_lock.close()
`;
      await runPython(
        definitions + "\n" + setup + "\n" + manualInstallSetup + "\n" + scenario,
        [f.directory, "success", fault],
        { encoding: "utf8", timeout: 20000 },
      );
    } finally {
      await f.cleanup();
    }
  });

  it.each([
    "cleanup-held",
    "launch-intent",
    "legacy-bundle",
    "admission-unproved",
    "rollback-pair-missing",
    "rollback-bundle-changed",
    "installed-app-changed",
    "database-corrupt",
    "reserve-replaced",
    "swap-intent",
  ])("rolls a verified admitted manual install forward only from invariants: %s", async (fault) => {
    const f = await fixture();
    try {
      const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];
      const setup = activationScenario.split("\nevents = []")[0];
      const scenario = String.raw`
import errno
expected = dict(installed)
durable(manifest_path, expected)
plan['expectedManifestSha256'] = digest(manifest_path)
captured = {'pid': 123, 'startSec': 100, 'startUsec': 42, 'executable': expected['executablePath']}
plan.update(stateRecovery='clone-required', processes=[captured])
durable(plan_path, plan, True)
def exited(pid): raise KernelProcessError('process-exited', 'proc_pidinfo', errno.ESRCH)
kernel_process_identity = exited
stop_exact = lambda proofs: None
prove_quiescence = lambda active: None
def fixture_clone(source, target, flags):
    shutil.copy2(os.fsdecode(source), os.fsdecode(target))
    return 0
darwin_clonefile = lambda: fixture_clone
admitted = manual_fault != 'cleanup-held' and manual_fault != 'installed-app-changed' and manual_fault != 'reserve-replaced'
native_release = release_recovery_reserve
def cleanup_fails(reserves, purpose=None):
    if purpose is None: raise OSError('Synthetic reserve cleanup failure')
    return native_release(reserves, purpose)
def launch(active):
    if admitted: raise RuntimeError('Synthetic launch response lost')
    return dict(captured, pid=456, executable=active['executablePath'])
if not admitted: release_recovery_reserve = cleanup_fails
activation_lock = manifest_path.with_name('jones-activation.lock').open('x+')
activation_lock.write('jones-activation-lock-v1\n')
activation_lock.flush()
fcntl.flock(activation_lock, fcntl.LOCK_EX)
retention_exclusion_descriptor, retention_exclusion_held = activation_lock.fileno(), True
try: outcome = manual_install(plan_path, digest(plan_path), apply=True, clone_required=True)
except RuntimeError as error: assert admitted and str(error) == 'Synthetic launch response lost', str(error)
else: assert not admitted and outcome['status'] == 'launched'
release_recovery_reserve = native_release
directory, = (manifest_path.parent / 'jones-manual-installs').iterdir()
receipt_path, reserve = directory / 'receipt.json', directory / 'recovery-reserve.bin'
receipt = read(receipt_path)
if admitted: assert receipt['phase'] == 'held' and receipt['stoppedAt'] == 'launch-intent'
else: assert receipt['phase'] == 'launched' and receipt['recoveryReserveCleanup'] == 'held'
assert read(manifest_path) == receipt['nextActive'] and reserve.is_file()
retained = runtime_previous
if manual_fault == 'legacy-bundle':
    retained = previous_app.with_name(previous_app.name + '.jones-previous-' + expected['generation'])
    runtime_previous.rename(retained)
    runtime_previous.parent.rmdir()
    receipt['previousBundle'] = str(retained)
    durable(receipt_path, receipt)
def refused(action):
    try: action()
    except (RuntimeError, SelectionRefused, OSError): return
    raise AssertionError('Accepted an unverified roll-forward: ' + manual_fault)
# Held cleanup blocks database retirement until it is reconciled.
refused(lambda: database_admission(read(manifest_path)))
if manual_fault == 'admission-unproved': durable(manifest_path, expected)
if manual_fault == 'rollback-pair-missing': (directory / 'previous-pair' / 'settings.json').unlink()
if manual_fault == 'rollback-bundle-changed': (retained / 'Contents/MacOS/Jones').write_text('changed rollback bundle')
if manual_fault == 'installed-app-changed': (previous_app / 'Contents/MacOS/Jones').write_text('changed live bundle')
if manual_fault == 'database-corrupt': database.write_bytes(b'not a database')
if manual_fault == 'reserve-replaced':
    reserve.rename(root / 'original-reserve')
    shutil.copy2(root / 'original-reserve', reserve)
if manual_fault == 'swap-intent':
    durable(receipt_path, dict(receipt, stoppedAt='swap-intent'))
    receipt = read(receipt_path)
state = manual_classify(directory)
reasons = {'admission-unproved': 'admission-unproved', 'rollback-pair-missing': 'rollback-pair-missing',
           'rollback-bundle-changed': 'rollback-bundle-changed', 'installed-app-changed': 'installed-app-changed',
           'database-corrupt': 'database-integrity-unavailable', 'reserve-replaced': 'reserve-changed', 'swap-intent': 'mid-swap'}
if manual_fault in reasons:
    assert state['class'] == 'hold' and state['reason'] == reasons[manual_fault], state
    receipt_bytes, reserve_identity = receipt_path.read_bytes(), (reserve.stat().st_dev, reserve.stat().st_ino)
    refused(lambda: manual_roll_forward(directory))
    report = install_doctor(fix=True)
    entry, = [item for item in report['transactions'] if item['store'] == 'manual']
    assert report['status'] == 'held' and entry['class'] == 'hold' and entry.get('fix') is None, report
    assert receipt_path.read_bytes() == receipt_bytes and (reserve.stat().st_dev, reserve.stat().st_ino) == reserve_identity
    refused(lambda: database_admission(read(manifest_path)))
else:
    assert state['class'] == 'roll-forward' and state['reason'] == 'admitted-target-verified', state
    assert install_doctor()['status'] == 'fixable'
    report = install_doctor(fix=True)
    entry, = [item for item in report['transactions'] if item['store'] == 'manual']
    assert entry['fix'] == {'status': 'rolled-forward', 'transactionId': directory.name, 'from': receipt['stoppedAt'] if admitted else 'launched', 'recoveryReserves': 'released'}, entry
    assert entry['class'] == 'clean' and report['status'] == 'clean', report
    updated = read(receipt_path)
    assert updated['phase'] == 'launched' and updated['recoveryReserveCleanup'] == 'released'
    assert updated.get('rolledForwardFrom') == ('launch-intent' if admitted else None)
    assert not list(directory.glob('*reserve.bin'))
    # The last verified rollback pair and bundle are retained.
    assert (directory / 'previous-pair' / 'pair.json').is_file() and app_digest(retained) == installed['appDigest']
    assert read(manifest_path) == receipt['nextActive']
    database_admission(read(manifest_path))
    assert install_doctor()['status'] == 'clean'
activation_lock.close()
`;
      await runPython(
        definitions + "\n" + setup + "\n" + manualInstallSetup + "\n" + scenario,
        [f.directory, "success", fault],
        { encoding: "utf8", timeout: 20000 },
      );
    } finally {
      await f.cleanup();
    }
  });

  it.each([
    "success",
    "current-verified",
    "current-app-changed",
    "reserve-replaced",
    "database-corrupt",
  ])(
    "rolls a resumed warm activation's held reserve cleanup forward only when verified: %s",
    async (fault) => {
      const f = await fixture();
      try {
        const definitions = jonesNativeHelperSource.split(
          "\nparser = argparse.ArgumentParser()",
        )[0];
        const setup = activationScenario.split("\nevents = []")[0];
        const scenario = String.raw`
warm_fault = sys.argv[3]
reserves = [dict(allocate_recovery_file(tx / 'recovery-journal-reserve.bin', 4096), purpose='journal'),
            dict(allocate_recovery_file(tx / 'recovery-reserve.bin', 8192), purpose='recovery')]
seed_record(tx / 'journal.json', {'intent': intent, 'phase': 'resumed', 'recoveryReserves': reserves, 'recoveryReserveCleanup': 'held',
    'message': 'Update resumed; recovery reserve cleanup is held for reconciliation.'}, True)
if warm_fault in ('current-verified', 'current-app-changed'):
    # The resumed transaction is the active generation running the staged app.
    shutil.rmtree(previous_app)
    shutil.copytree(candidate_app, previous_app, symlinks=True)
    if warm_fault == 'current-app-changed': (previous_app / 'Contents/MacOS/Jones').write_text('drifted')
    durable(manifest_path, dict(expected, generation=transaction_id, transactionId=transaction_id, appDigest=staged['appDigest'],
                                sourceSha=staged['sourceSha'], sourceTree=staged['sourceTree']))
if warm_fault == 'reserve-replaced':
    (tx / 'recovery-reserve.bin').rename(root / 'original-reserve')
    shutil.copy2(root / 'original-reserve', tx / 'recovery-reserve.bin')
if warm_fault == 'database-corrupt': database.write_bytes(b'not a database')
bundle_identity = lambda active, stable=True: None
activation_lock = manifest_path.with_name('jones-activation.lock').open('x+')
activation_lock.write('jones-activation-lock-v1\n')
activation_lock.flush()
fcntl.flock(activation_lock, fcntl.LOCK_EX)
retention_exclusion_descriptor, retention_exclusion_held = activation_lock.fileno(), True
journal_bytes = (tx / 'journal.json').read_bytes()
state = warm_classify(tx)
holds = {'current-app-changed': 'installed-app-changed', 'reserve-replaced': 'reserve-changed', 'database-corrupt': 'database-integrity-unavailable'}
if warm_fault in holds:
    assert state['class'] == 'hold' and state['reason'] == holds[warm_fault], state
    report = install_doctor(fix=True)
    assert report['status'] == 'held' and all('fix' not in entry for entry in report['transactions']), report
    assert (tx / 'journal.json').read_bytes() == journal_bytes and (tx / 'recovery-reserve.bin').exists()
else:
    assert state == {'store': 'warm', 'transactionId': transaction_id, 'phase': 'resumed', 'class': 'roll-forward', 'reason': 'resumed-target-verified',
                     'diagnostic': 'Update resumed; recovery reserve cleanup is held for reconciliation.'}, state
    report = install_doctor(fix=True)
    entry, = report['transactions']
    assert entry['fix'] == {'status': 'rolled-forward', 'transactionId': transaction_id, 'recoveryReserves': 'released'} and entry['class'] == 'clean', entry
    journal = read(tx / 'journal.json')
    assert journal['recoveryReserveCleanup'] == 'released' and journal['phase'] == 'resumed'
    assert not (tx / 'recovery-reserve.bin').exists() and not (tx / 'recovery-journal-reserve.bin').exists()
    # Startup inspection and database retirement no longer see the warm hold.
    inspect_selection_transactions(read(manifest_path), startup=False)
    assert install_doctor()['status'] == 'clean'
activation_lock.close()
`;
        await runPython(
          definitions + "\n" + setup + "\n" + scenario,
          [f.directory, "success", fault],
          {
            encoding: "utf8",
            timeout: 20000,
          },
        );
      } finally {
        await f.cleanup();
      }
    },
  );

  it("assigns Desktop roles by exact kernel lineage and refuses incomplete manual plans before any effect", async () => {
    const f = await fixture();
    try {
      const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];
      const scenario = String.raw`
app = '/Applications/Jones Code.app'
exe = app + '/Contents/MacOS/Jones Code'
active = {'appPath': app, 'executablePath': exe}
def proof(pid, executable=exe): return {'pid': pid, 'startSec': 1000 + pid, 'startUsec': 7, 'executable': executable}
table = {}
os.path.realpath = lambda path: path
kernel_user_pids = lambda: sorted(table)
def kernel_process_sample(pid):
    entry = table[pid]
    if isinstance(entry, KernelProcessError): raise entry
    return entry
helper_exe = app + '/Contents/Frameworks/Jones Code Helper (GPU).app/Contents/MacOS/Jones Code Helper (GPU)'
def running():
    table.clear()
    table.update({500: (proof(500), 1), 501: (proof(501), 500), 502: (proof(502, helper_exe), 500),
                  503: (proof(503, helper_exe), 502), 600: (proof(600), 77), 700: (proof(700, '/bin/zsh'), 1)})
running()
found = discover_installed_processes(active)
roles = {p['pid']: p['role'] for p in found['processes']}
assert found['status'] == 'running' and roles == {500: 'main', 501: 'backend', 502: 'helper', 503: 'helper', 600: 'external'}, found
# A process that exits during discovery is skipped; one that cannot be inspected fails closed.
table[800] = KernelProcessError('process-exited', 'proc_pidinfo')
assert discover_installed_processes(active)['status'] == 'running'
table[801] = KernelProcessError('process-inspection-failed', 'proc_pidpath', 1)
failed = discover_installed_processes(active)
assert failed['status'] == 'failed' and failed['reason'] == 'process-inspection-failed' and failed['uninspectable'] == [801]
running(); table[900] = (proof(900), 1)
assert discover_installed_processes(active)['reason'] == 'multiple-desktop-main'
table.clear(); table[700] = (proof(700, '/bin/zsh'), 1)
assert discover_installed_processes(active) == {'protocol': 1, 'operation': 'discover-processes', 'executable': exe, 'status': 'desktop-down', 'processes': []}
table.clear(); table.update({600: (proof(600), 77)})
assert discover_installed_processes(active)['status'] == 'incomplete'
# Preflight: dead captures, omitted Desktop main or backend, and failed discovery all refuse.
live = {}
kernel_process_identity = lambda pid: live[pid] if pid in live else (_ for _ in ()).throw(KernelProcessError('process-exited', 'proc_pidinfo'))
def refuses(proofs, message):
    try: manual_process_preflight(active, proofs)
    except RuntimeError as error:
        assert message in str(error), str(error)
        return
    raise AssertionError('Preflight accepted ' + message)
running()
live.update({500: proof(500), 501: proof(501)})
manual_process_preflight(active, [proof(500), proof(501)])
refuses([proof(501)], 'Running Jones Code processes 500 are not captured')
refuses([proof(500)], 'Running Jones Code processes 501 are not captured')
live.pop(501)
refuses([proof(500), proof(501)], 'Captured process 501 is no longer running')
live[501] = proof(501)
table.clear(); table.update({501: (proof(501), 77)})
refuses([proof(501)], 'does not capture a live Desktop main process')
table[801] = KernelProcessError('process-inspection-failed', 'proc_pidpath', 1)
refuses([proof(501)], 'process discovery failed (process-inspection-failed)')
`;
      await runPython(definitions + "\n" + scenario, [f.directory], {
        encoding: "utf8",
        timeout: 10000,
      });
    } finally {
      await f.cleanup();
    }
  });

  // The real helper refuses every action off macOS; in-process tests above cover the logic.
  it.skipIf(HostProcess.Platform.defaultValue() !== "darwin").each(["fixable", "held", "busy"])(
    "runs the headless install doctor through the real helper command: %s",
    async (mode) => {
      const f = await fixture();
      try {
        const definitions = jonesNativeHelperSource.split(
          "\nparser = argparse.ArgumentParser()",
        )[0];
        const setup = activationScenario.split("\nevents = []")[0];
        const helperPath = NodePath.join(f.directory, "helper.py");
        await NodeFSP.writeFile(helperPath, productionNativeHelperSource, { mode: 0o700 });
        const scenario = String.raw`
import errno
doctor_mode = sys.argv[3]
helper = sys.argv[4]
expected = dict(installed)
durable(manifest_path, expected)
plan['expectedManifestSha256'] = digest(manifest_path)
(candidate_app / 'Contents').chmod(0o755)
candidate['appDigest'] = app_digest(candidate_app)
plan.update(stateRecovery='clone-required', processes=[{'pid': 123, 'startSec': 100, 'startUsec': 42, 'executable': expected['executablePath']}])
durable(plan_path, plan, True)
kernel_process_identity = lambda pid: (_ for _ in ()).throw(KernelProcessError('process-exited', 'proc_pidinfo', errno.ESRCH))
stop_exact = lambda proofs: None
prove_quiescence = lambda active: None
def fixture_clone(source, target, flags):
    shutil.copy2(os.fsdecode(source), os.fsdecode(target))
    return 0
darwin_clonefile = lambda: fixture_clone
def historical_umask_copy(source, target):
    shutil.copytree(source, target, symlinks=True)
    (target / 'Contents').chmod(0o700)
clone_tree = historical_umask_copy
lock_path = manifest_path.with_name('jones-activation.lock')
activation_lock = lock_path.open('x+')
activation_lock.write('jones-activation-lock-v1\n')
activation_lock.flush()
fcntl.flock(activation_lock, fcntl.LOCK_EX)
retention_exclusion_descriptor, retention_exclusion_held = activation_lock.fileno(), True
try: manual_install(plan_path, digest(plan_path), apply=True, clone_required=True)
except RuntimeError: pass
directory, = (manifest_path.parent / 'jones-manual-installs').iterdir()
pair = directory / 'previous-pair'
if doctor_mode == 'held': (previous_app / 'Contents/MacOS/Jones').write_text('changed installed executable')
def doctor(*flags):
    result = subprocess.run([sys.executable, '-I', '-B', helper, '--manifest', str(manifest_path), '--install-doctor', *flags],
                            capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)
if doctor_mode == 'busy':
    report = doctor('--fix')
    assert report == {'protocol': 1, 'operation': 'install-doctor', 'mode': 'fix', 'status': 'refused', 'reason': 'busy', 'transactions': []}, report
    assert pair.is_dir()
else:
    activation_lock.close()
    report = doctor()
    manual, = [entry for entry in report['transactions'] if entry['store'] == 'manual']
    assert report['mode'] == 'inspect' and report['active']['sourceSha'] == expected['sourceSha']
    assert manual['stoppedAt'] == 'paired' and manual['diagnostic'] == 'Staged app integrity changed during bundle preparation.'
    if doctor_mode == 'held':
        assert report['status'] == 'held' and manual['class'] == 'hold' and manual['reason'] == 'installed-app-changed', report
        fixed = doctor('--fix')
        assert fixed['status'] == 'held' and all('fix' not in entry for entry in fixed['transactions']), fixed
        assert pair.is_dir() and (directory / 'recovery-reserve.bin').exists() and not (directory / 'aborted-before-swap.json').exists()
    else:
        assert report['status'] == 'fixable' and manual['class'] == 'abort-clean', report
        assert pair.is_dir() and not (directory / 'aborted-before-swap.json').exists()
        fixed = doctor('--fix')
        manual, = [entry for entry in fixed['transactions'] if entry['store'] == 'manual']
        assert fixed['status'] == 'clean' and manual['class'] == 'settled' and manual['fix']['status'] == 'settled', fixed
        assert not pair.exists() and not (directory / 'recovery-reserve.bin').exists()
        assert read(directory / 'aborted-before-swap.json')['proof']['settledBy'] == 'install-doctor'
        assert doctor()['status'] == 'clean'
    unsupported = subprocess.run([sys.executable, '-I', '-B', helper, '--manifest', str(manifest_path), '--inspect-install-retention', '--fix'], capture_output=True, text=True)
    assert unsupported.returncode == 2 and '--fix requires --install-doctor' in unsupported.stderr
    discovered = subprocess.run([sys.executable, '-I', '-B', helper, '--manifest', str(manifest_path), '--discover-processes'], capture_output=True, text=True, timeout=60)
    assert discovered.returncode == 0 and json.loads(discovered.stdout)['status'] == 'desktop-down', discovered
`;
        await runPython(
          definitions + "\n" + setup + "\n" + manualInstallSetup + "\n" + scenario,
          [f.directory, "success", mode, helperPath],
          { encoding: "utf8", timeout: 60000 },
        );
      } finally {
        await f.cleanup();
      }
    },
  );

  it.each([
    "success",
    "stale-admission",
    "wrong-bundle",
    "wrong-artifact",
    "missing-bundle-identity",
    "cold-state",
    "launch-unknown",
    "launch-unavailable",
  ])(
    "runs the controlled manual installation with %s and preserves the recovery pair",
    async (fault) => {
      const f = await fixture();
      try {
        const nativeFunctions = jonesNativeHelperSource.split(
          "\nparser = argparse.ArgumentParser()",
        )[0];
        const setup = activationScenario.split("\nevents = []")[0];
        const scenario = String.raw`
${manualInstallSetup}
if manual_fault == 'wrong-bundle': plan['installed']['sourceSha'] = '9' * 40
if manual_fault == 'wrong-artifact': plan['artifact']['sha256'] = '0' * 64
if manual_fault == 'missing-bundle-identity':
    plan['installed'].pop('bundleIdentifier'); plan['candidate'].pop('bundleIdentifier')
durable(plan_path, plan, True)
plan_hash = digest(plan_path)
if manual_fault == 'stale-admission': durable(manifest_path, dict(expected, generation='changed'))
if manual_fault == 'cold-state': (manifest_path.parent / 'jones-maintenance').mkdir()
events = []
process_identity = lambda pid: None
stop_exact = lambda proofs: events.append('stopped')
prove_quiescence = lambda active: events.append('quiescent')
original_manifest = manifest_path.read_bytes()
def manual_launch(active, descriptor=None):
    assert descriptor is None
    assert active == read(manifest_path)
    assert active['sourceSha'] == candidate['sourceSha']
    pair = next((manifest_path.parent / 'jones-manual-installs').glob('*/previous-pair'))
    assert (pair / 'state.sqlite').read_bytes() == database.read_bytes()
    assert not (pair / 'profile').exists()
    assert (profile / 'opaque').read_text() == 'same-host-profile'
    assert (pair / 'settings.json').read_text() == '{"fixture":"previous-settings"}'
    events.append('launched')
    if manual_fault == 'launch-unknown':
        with sqlite3.connect(database) as db: db.execute("UPDATE identity SET value='advanced-state'")
        (profile / 'opaque').write_text('advanced-profile')
        raise RuntimeError('Synthetic unknown launch effect')
    return {'pid': 456, 'startSec': 100, 'startUsec': 0, 'executable': active['executablePath']}
launch = manual_launch
manual_root = manifest_path.parent / 'jones-manual-installs'
if manual_fault in ('stale-admission', 'wrong-bundle', 'wrong-artifact', 'missing-bundle-identity', 'cold-state', 'launch-unavailable'):
    try: manual_install(plan_path, plan_hash, apply=True)
    except RuntimeError as error:
        if manual_fault == 'launch-unavailable': assert 'LaunchServices is unavailable' in str(error)
    else: raise AssertionError('A changed manual plan, cold state, or unavailable launcher was accepted')
    assert events == []
    assert not manual_root.exists()
    assert manifest_path.read_bytes() == original_manifest
    assert (previous_app / 'Contents/MacOS/Jones').read_text() == 'previous-executable'
else:
    if manual_fault == 'success':
        # Public identity capture and the manual result use the same closed proof.
        captured = {'pid': 123, 'startSec': 100, 'startUsec': 0, 'executable': expected['executablePath']}
        kernel_process_identity = lambda pid: dict(captured)
        kernel_plan = dict(plan, processes=[kernel_process_identity(123)])
        kernel_path = root / 'kernel-manual-plan.json'
        durable(kernel_path, kernel_plan, True)
        original_kernel_plan = kernel_path.read_bytes()
        assert manual_install(kernel_path, digest(kernel_path))['status'] == 'ready'
        assert kernel_path.read_bytes() == original_kernel_plan and not manual_root.exists()
    inspected = manual_install(plan_path, plan_hash)
    assert inspected['status'] == 'ready' and not manual_root.exists()
    try: result = manual_install(plan_path, plan_hash, apply=True)
    except RuntimeError:
        assert manual_fault == 'launch-unknown'
    else:
        assert manual_fault == 'success'
        assert result['status'] == 'launched' and result['readinessVerified'] is False
        assert result['automaticContinuationRequested'] is False
        assert valid_kernel_process(result['process']) and result['process']['pid'] == 456
    receipt = read(next(manual_root.glob('*/receipt.json')))
    assert receipt['originalManifest'].encode() == original_manifest
    assert receipt['installed']['sourceSha'] == '3' * 40
    assert receipt['phase'] == ('held' if manual_fault == 'launch-unknown' else 'launched')
    assert receipt['automaticContinuationRequested'] is False
    if manual_fault == 'success': assert receipt['process'] == result['process']
    assert read(manifest_path)['sourceSha'] == candidate['sourceSha']
    assert read(manifest_path)['transactionId'].startswith('manual-')
    assert (pathlib.Path(receipt['previousBundle']) / 'Contents/MacOS/Jones').read_text() == 'previous-executable'
    assert (previous_app / 'Contents/MacOS/Jones').read_text() == 'candidate-executable'
    assert events.index('stopped') < events.index('quiescent') < events.index('launched')
    assert not list(manual_root.glob('*/continuation.json'))
    assert list(tx.parent.iterdir()) == [tx]
    if manual_fault == 'launch-unknown':
        assert receipt['stoppedAt'] == 'launch-intent'
        assert (profile / 'opaque').read_text() == 'advanced-profile'
        with sqlite3.connect(database) as db:
            assert db.execute('SELECT value FROM identity').fetchone()[0] == 'advanced-state'
        with sqlite3.connect(pathlib.Path(receipt['pairedState']) / 'state.sqlite') as db:
            assert db.execute('SELECT value FROM identity').fetchone()[0] == 'previous-state'
    try: manual_install(plan_path, plan_hash, apply=True)
    except RuntimeError: pass
    else: raise AssertionError('The same manual operation replayed')
    assert events.count('launched') == 1
print(json.dumps({'case': manual_fault, 'passed': True}))
`;
        const result = JSON.parse(
          await runPython(
            nativeFunctions + "\n" + setup + "\n" + scenario,
            [f.directory, "success", fault],
            { encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 10000 },
          ),
        ) as { passed: boolean };
        expect(result.passed).toBe(true);
      } finally {
        await f.cleanup();
      }
    },
  );

  it.each(["intent-fsync", "receipt-fsync", "mount-inspect", "mount-delete"])(
    "holds retirement at the exact %s boundary before trusting evidence or deleting payload",
    async (fault) => {
      const f = await fixture();
      try {
        const nativeFunctions = jonesNativeHelperSource.split(
          "\nparser = argparse.ArgumentParser()",
        )[0];
        const runtime = activationScenario.split("\nif fault in ('interrupted-trial'")[0];
        const scenario = String.raw`
${historicalWarmFixture}
with open(manifest_path.with_name('jones-activation.lock'), 'w+') as retention_lock:
    retention_lock.write('jones-activation-lock-v1\n'); retention_lock.flush()
    fcntl.flock(retention_lock, fcntl.LOCK_EX)
    retention_exclusion_held = True
    retention_exclusion_descriptor = retention_lock.fileno()
    try:
        boundary_fault = sys.argv[3]
        activate(tx / 'intent.json')
        assert read(tx / 'journal.json')['phase'] == 'rolled-back'
        live_bindings = {path: path.read_bytes() for path in (selection_path, attempt_path)}
        live_transaction = tx
        tx = historical_warm('8' * 64, dict(expected, generation='historical', transactionId='bootstrap'), live_transaction)
        transaction_id = tx.name
        assert transaction_id not in install_retention_plan()['snapshot']['warmKeep']
        # Retirement still supports previously retained pairs with an Electron profile.
        legacy_pair = tx / 'previous-pair'
        shutil.copy2(database, legacy_pair / 'state.sqlite')
        clone_tree(profile, legacy_pair / 'profile', profile=True)
        legacy_marker = read(legacy_pair / 'pair.json')
        del legacy_marker['stateScope']; del legacy_marker['files']
        durable(legacy_pair / 'pair.json', legacy_marker)
        acquire_writer_exclusion = native_exclusion
        profile_payload = tx / 'previous-pair' / 'profile'
        before = {str(path): path.read_bytes() for path in tx.rglob('*') if path.is_file()}
        def changed_device(info):
            fields = list(info); fields[2] = info.st_dev + 1
            return os.stat_result(fields)
        if boundary_fault == 'mount-inspect':
            original_lstat = pathlib.Path.lstat
            def mounted_lstat(path, *args, **kwargs):
                info = original_lstat(path, *args, **kwargs)
                return changed_device(info) if path == profile_payload or path.is_relative_to(profile_payload) else info
            pathlib.Path.lstat = mounted_lstat
            try:
                outcome = retirement_command('inspect-retirement', expected, transaction_id)
                assert outcome['status'] == 'refused' and outcome['reason'] == 'unknown-payload-device', outcome
            finally: pathlib.Path.lstat = original_lstat
            assert not (tx / 'retirement-intent.json').exists()
        elif boundary_fault == 'mount-delete':
            _, plan = retirement_context(expected, transaction_id)
            target = next(target for target in plan['targets'] if target['path'] == str(profile_payload))
            target['parentDevice'] = str(int(target['parentDevice']) + 1)
            original_open, original_fstat = os.open, os.fstat
            parent_fd = None
            def mounted_open(path, *args, **kwargs):
                global parent_fd
                fd = original_open(path, *args, **kwargs)
                if path == profile_payload.parent: parent_fd = fd
                return fd
            def mounted_fstat(fd):
                info = original_fstat(fd)
                return changed_device(info) if fd == parent_fd else info
            os.open, os.fstat = mounted_open, mounted_fstat
            try:
                try: remove_retirement_payload(target)
                except SelectionRefused as error: assert error.reason == 'plan-changed'
                else: raise AssertionError('A different-device payload root was deleted')
            finally: os.open, os.fstat = original_open, original_fstat
        else:
            inspected = retirement_command('inspect-retirement', expected, transaction_id)
            assert inspected['status'] == 'ready', inspected
            marker = 'retirement-intent.json' if boundary_fault == 'intent-fsync' else 'retirement-receipt.json'
            original_link, original_fsync, original_sync_parent = os.link, os.fsync, sync_parent
            linked, failed_initial, replay_failure, syncing = False, False, False, None
            synced = []
            calls = []
            original_remove = remove_retirement_payload
            def observed_remove(target):
                calls.append(target['path'])
                return original_remove(target)
            remove_retirement_payload = observed_remove
            def observed_link(source, destination, *args, **kwargs):
                global linked
                result = original_link(source, destination, *args, **kwargs)
                if pathlib.Path(destination).name == marker: linked = True
                return result
            def failed_parent_fsync(fd):
                global failed_initial
                if stat.S_ISDIR(os.fstat(fd).st_mode):
                    if linked and not failed_initial:
                        failed_initial = True
                        raise OSError('Synthetic marker link succeeded but parent fsync failed')
                    if syncing == marker and replay_failure:
                        raise OSError('Synthetic retained marker parent fsync still fails')
                return original_fsync(fd)
            def observed_sync_parent(path):
                global syncing
                syncing = pathlib.Path(path).name
                try:
                    result = original_sync_parent(path)
                    synced.append(syncing)
                    return result
                finally: syncing = None
            os.link, os.fsync, sync_parent = observed_link, failed_parent_fsync, observed_sync_parent
            try:
                result = retirement_command('retire-transaction', expected, transaction_id, inspected['planSha256'])
                assert linked and failed_initial and (tx / marker).exists()
                assert result['status'] == 'uncertain', result
                if boundary_fault == 'intent-fsync': assert calls == []
                count = len(calls)
                replay_failure = True
                for operation in ('retire-transaction', 'inspect-retirement'):
                    result = retirement_command(operation, expected, transaction_id, inspected['planSha256'])
                    assert result['status'] == 'uncertain' and len(calls) == count, result
                replay_failure = False
                result = retirement_command('retire-transaction', expected, transaction_id, inspected['planSha256'])
                assert result['status'] == 'retired' and marker in synced, result
                if boundary_fault == 'receipt-fsync': assert len(calls) == count
            finally: os.link, os.fsync, sync_parent = original_link, original_fsync, original_sync_parent
        if boundary_fault.startswith('mount-'):
            assert {str(path): path.read_bytes() for path in tx.rglob('*') if path.is_file()} == before
        assert database.exists() and (profile / 'opaque').read_text() == 'advanced-profile'
        assert {path: path.read_bytes() for path in live_bindings} == live_bindings
    finally: retention_exclusion_held = False
`;
        await runPython(
          `${nativeFunctions}\n${runtime}\n${scenario}`,
          [f.directory, "trial-mismatch", fault],
          {
            encoding: "utf8",
            timeout: 10000,
            maxBuffer: 1024 * 1024,
          },
        );
      } finally {
        await f.cleanup();
      }
    },
  );

  it.each([
    "success",
    "internal-symlink",
    "wrong-plan",
    "active",
    "parent",
    "pending",
    "stage",
    "unknown-journal",
    "symlink-target",
    "changed-inode",
    "foreign-hardlink",
    "reference",
    "writer-busy",
    "partial",
    "partial-new-file",
    "partial-replacement",
    "lost-reply",
    "reserve",
    "reserve-owner",
  ])("retires only the inspected obsolete payload for %s", async (fault) => {
    const f = await fixture();
    try {
      const nativeFunctions = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      )[0];
      const runtime = activationScenario.split("\nif fault in ('interrupted-trial'")[0];
      const scenario = String.raw`
${historicalWarmFixture}
with open(manifest_path.with_name('jones-activation.lock'), 'w+') as retention_lock:
    retention_lock.write('jones-activation-lock-v1\n'); retention_lock.flush()
    fcntl.flock(retention_lock, fcntl.LOCK_EX)
    retention_exclusion_held = True
    retention_exclusion_descriptor = retention_lock.fileno()
    try:
        retirement_fault = sys.argv[3]
        activate(tx / 'intent.json')
        assert read(tx / 'journal.json')['phase'] == 'rolled-back'
        live_bindings = {path: path.read_bytes() for path in (selection_path, attempt_path)}
        live_transaction = tx
        # The journal still names the removed copy; neither cleanup may refuse over it.
        assert 'incomingBundle' in read(tx / 'journal.json') and not os.path.lexists(read(tx / 'journal.json')['incomingBundle'])
        if retirement_fault != 'stage':
            tx = historical_warm('8' * 64, dict(expected, generation='historical', transactionId='bootstrap'), live_transaction)
            transaction_id = tx.name
            assert transaction_id not in install_retention_plan()['snapshot']['warmKeep']
        # Retirement still supports previously retained pairs with an Electron profile.
        legacy_pair = tx / 'previous-pair'
        shutil.copy2(database, legacy_pair / 'state.sqlite')
        clone_tree(profile, legacy_pair / 'profile', profile=True)
        legacy_marker = read(legacy_pair / 'pair.json')
        del legacy_marker['stateScope']; del legacy_marker['files']
        durable(legacy_pair / 'pair.json', legacy_marker)
        acquire_writer_exclusion = native_exclusion
        journal = read(tx / 'journal.json')
        if retirement_fault in ('active', 'parent'):
            active = dict(expected, generation=transaction_id, transactionId=transaction_id)
            if retirement_fault == 'parent':
                next_id = '9' * 64
                next_tx = historical_warm(next_id, active, tx, phase='resumed')
                active = dict(expected, generation=next_id, transactionId=next_id)
            durable(manifest_path, active)
        else: active = expected
        if retirement_fault in ('pending', 'unknown-journal'):
            durable(tx / 'journal.json', dict(journal, phase='trial' if retirement_fault == 'pending' else 'unknown'))
        if retirement_fault == 'symlink-target':
            payload = tx / 'previous-pair' / 'profile'
            payload.rename(root / 'profile-retained')
            payload.symlink_to(profile)
        if retirement_fault == 'foreign-hardlink': os.link(tx / 'previous-pair' / 'state.sqlite', root / 'foreign-link')
        if retirement_fault == 'internal-symlink':
            (root / 'unrelated-payload').write_text('must survive')
            (tx / 'previous-pair' / 'profile' / 'external-link').symlink_to(root / 'unrelated-payload')
        if retirement_fault == 'reference':
            shared = pathlib.Path(journal['previousBundle'])
            other_tx = historical_warm('9' * 64, read(tx / 'intent.json')['expected'], tx)
            assert read(other_tx / 'journal.json')['previousBundle'] == str(shared)
        if retirement_fault in ('reserve', 'reserve-owner'):
            reserve = allocate_recovery_file(tx / 'recovery-reserve.bin', 16384)
            journal['recoveryReserves'] = [reserve]
            durable(tx / 'journal.json', journal)
            if retirement_fault == 'reserve-owner':
                pathlib.Path(reserve['path']).rename(root / 'original-reserve')
                pathlib.Path(reserve['path']).write_bytes(bytes(16384))
        metadata = [path for path in tx.rglob('*.json') if path.name not in SETTINGS]
        before = {str(path): path.read_bytes() for path in metadata}
        inspect = retirement_command('inspect-retirement', active, transaction_id)
        refusals = ('active', 'parent', 'pending', 'stage', 'unknown-journal', 'symlink-target', 'foreign-hardlink', 'reference', 'reserve-owner')
        if retirement_fault in refusals:
            reasons = {'active': 'protected-recovery-parent', 'parent': 'protected-recovery-parent',
                'pending': 'activation-pending', 'stage': 'protected-recovery-parent', 'unknown-journal': 'activation-pending',
                'symlink-target': 'unknown-payload-type', 'foreign-hardlink': 'unknown-payload-type',
                'reference': 'protected-reference', 'reserve-owner': 'unknown-reserve-owner'}
            assert inspect['status'] == 'refused' and inspect['reason'] == reasons[retirement_fault], inspect
            assert not (tx / 'retirement-intent.json').exists()
        else:
            assert inspect['status'] == 'ready' and inspect['targets'], inspect
            plan_sha = inspect['planSha256']
            if retirement_fault == 'wrong-plan': plan_sha = '0' * 64
            if retirement_fault == 'changed-inode':
                payload = pathlib.Path(inspect['targets'][0]['path'])
                payload.rename(root / 'replaced-payload')
                payload.write_bytes(b'changed')
            reader = None
            if retirement_fault == 'writer-busy':
                reader = sqlite3.connect(native_writer_lease_paths(active)[0][0], isolation_level=None)
                reader.execute('BEGIN'); reader.execute('SELECT scope FROM jones_native_writer_lease').fetchall()
            native_remove = remove_retirement_payload
            calls = []
            def observed_remove(target):
                calls.append(target['path'])
                native_remove(target)
                if retirement_fault.startswith('partial') and len(calls) == 1: raise OSError('Synthetic interruption after one approved payload')
            remove_retirement_payload = observed_remove
            original_durable = durable
            if retirement_fault == 'lost-reply':
                def durable(path, value, exclusive=False):
                    original_durable(path, value, exclusive)
                    if pathlib.Path(path).name == 'retirement-receipt.json': raise OSError('Synthetic completion response lost')
            try: result = retirement_command('retire-transaction', active, transaction_id, plan_sha)
            finally:
                if reader is not None: reader.close()
            if retirement_fault in ('wrong-plan', 'changed-inode', 'writer-busy'):
                assert result['status'] == 'refused' and calls == [], result
                assert not (tx / 'retirement-intent.json').exists()
            elif retirement_fault.startswith('partial'):
                assert result['status'] == 'uncertain', result
                try: inspect_selection_transactions(active)
                except SelectionRefused as error: assert error.reason == 'activation-pending'
                else: raise AssertionError('Unreconciled retirement admitted activation')
                if retirement_fault == 'partial-new-file': (tx / 'previous-pair' / 'profile' / 'new-file').write_text('unapproved')
                if retirement_fault == 'partial-replacement':
                    payload = tx / 'previous-pair' / 'profile' / 'opaque'
                    payload.rename(root / 'original-profile-payload'); payload.write_text('replacement')
                resume = retirement_command('inspect-retirement', active, transaction_id)
                if retirement_fault == 'partial':
                    assert resume['status'] == 'ready' and resume['reconciliation'] is True, resume
                    assert resume['planSha256'] == plan_sha
                    result = retirement_command('retire-transaction', active, transaction_id, plan_sha)
                    assert result['status'] == 'retired', result
                else:
                    assert resume['status'] == 'uncertain', resume
                    prior_calls = len(calls)
                    assert retirement_command('retire-transaction', active, transaction_id, plan_sha)['status'] == 'uncertain'
                    assert len(calls) == prior_calls
            elif retirement_fault == 'lost-reply':
                assert result['status'] == 'uncertain', result
                durable = original_durable
                count = len(calls)
                result = retirement_command('retire-transaction', active, transaction_id, plan_sha)
                assert result['status'] == 'retired' and len(calls) == count, result
            else:
                assert result['status'] == 'retired', result
                count = len(calls)
                assert retirement_command('retire-transaction', active, transaction_id, plan_sha)['status'] == 'retired'
                assert len(calls) == count
            if result['status'] == 'retired':
                assert all(not pathlib.Path(target['path']).exists() for target in inspect['targets'])
                assert retirement_command('inspect-retirement', active, transaction_id)['status'] == 'retired'
        assert {str(path): path.read_bytes() for path in metadata} == before
        assert database.exists() and (profile / 'opaque').read_text() == 'advanced-profile'
        assert previous_app.joinpath('Contents/MacOS/Jones').read_text() == 'previous-executable'
        assert read(staged['receiptPath'])['app'] == staged and candidate_app.exists()
        if retirement_fault == 'internal-symlink': assert (root / 'unrelated-payload').read_text() == 'must survive'
        assert {path: path.read_bytes() for path in live_bindings} == live_bindings
    finally: retention_exclusion_held = False
`;
      await runPython(
        `${nativeFunctions}\n${runtime}\n${scenario}`,
        [f.directory, "trial-mismatch", fault],
        {
          encoding: "utf8",
          timeout: 10000,
          maxBuffer: 1024 * 1024,
        },
      );
    } finally {
      await f.cleanup();
    }
  });

  it("takes a fresh SQLite and settings snapshot on a second attempt while preserving the rolled-back attempt", async () => {
    const f = await fixture();
    try {
      const nativeFunctions = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      )[0];
      const runtime = activationScenario.split("\nif fault in ('interrupted-trial'")[0];
      const scenario = String.raw`
activate(tx / 'intent.json')
assert read(tx / 'journal.json')['phase'] == 'rolled-back'
first = tx
retained = {str(path): digest(path) for path in first.rglob('*') if path.is_file()}
with sqlite3.connect(database) as db: db.execute("UPDATE identity SET value='intervening-state'")
(home / 'settings.json').write_text('intervening-settings')
(profile / 'opaque').write_text('intervening-profile')
transaction_id = 'c' * 64
tx = first.parent / transaction_id
selection_path = selection_path.with_name(expected['sourceSha'] + '-' + transaction_id + '.json')
durable(selection_path, selection, True)
selection_digest = digest(selection_path)
attempt_key = hashlib.sha256((str(selection_path) + '\n' + selection_digest).encode()).hexdigest()
durable(attempt_path.parent / (attempt_key + '.json'), {'protocol': 1, 'transactionId': transaction_id, 'stagedHandle': staged['handle'], 'selectionPath': str(selection_path), 'selectionSha256': selection_digest, 'expected': expected}, True)
result = selection_command('claim-preparation', expected, staged['handle'], str(selection_path), selection_digest, transaction_id=transaction_id)
assert result['status'] == 'preparation-claimed', result
claim = read(tx / 'prepare-intent.json')
durable(tx / 'prepare-dispatched.json', claim, True)
durable(tx / 'continuation.json', dict(claim, prepared=True), True)
intent = dict(intent, transactionId=transaction_id, continuationReceipt=str(tx / 'continuation.json'))
durable(tx / 'activation-request.json', intent, True)
result = selection_command('claim-activation', expected, staged['handle'], str(selection_path), selection_digest, str(tx / 'activation-request.json'), transaction_id)
assert result['status'] == 'claimed', result
events.clear()
fault = 'success'
activate(tx / 'intent.json')
assert read(tx / 'journal.json')['phase'] == 'resumed'
with sqlite3.connect(tx / 'previous-pair' / 'state.sqlite') as db:
    assert db.execute('SELECT value FROM identity').fetchone()[0] == 'intervening-state'
assert (tx / 'previous-pair' / 'settings.json').read_text() == 'intervening-settings'
assert not (tx / 'previous-pair' / 'profile').exists()
assert (profile / 'opaque').read_text() == 'advanced-profile'
assert {str(path): digest(path) for path in first.rglob('*') if path.is_file()} == retained
assert read(staged['receiptPath'])['app'] == staged
`;
      await runPython(
        `${nativeFunctions}\n${runtime}\n${scenario}`,
        [f.directory, "trial-mismatch"],
        {
          encoding: "utf8",
          timeout: 10000,
          maxBuffer: 1024 * 1024,
        },
      );
    } finally {
      await f.cleanup();
    }
  });

  it.each(["rolled-back", "resumed", "blocked", "wrong-active", "occupied-attempt", "lost-reply"])(
    "binds a fresh transaction to the immutable stage after %s",
    async (fault) => {
      const f = await fixture();
      try {
        const nativeFunctions = jonesNativeHelperSource.split(
          "\nparser = argparse.ArgumentParser()",
        )[0];
        const setup = activationScenario.split("\nevents = []")[0];
        const scenario = String.raw`
prior_intent = intent if fault != 'wrong-active' else dict(intent, expected=dict(expected, sourceSha='0' * 40))
durable(tx / 'intent.json', prior_intent)
prior_journal = {'intent': prior_intent, 'phase': fault if fault in ('resumed', 'blocked') else 'rolled-back'}
durable(tx / 'journal.json', prior_journal, True)
(tx / 'retained-evidence').write_text('previous attempt retained')
new_transaction = transaction_id if fault == 'occupied-attempt' else 'c' * 64
new_selection = selection_path.with_name(expected['sourceSha'] + '-' + 'd' * 64 + '.json')
durable(new_selection, selection, True)
new_digest = digest(new_selection)
key = hashlib.sha256((str(new_selection) + '\n' + new_digest).encode()).hexdigest()
attempt_record = {'protocol': 1, 'transactionId': new_transaction, 'stagedHandle': staged['handle'], 'selectionPath': str(new_selection), 'selectionSha256': new_digest, 'expected': expected}
durable(attempt_path.parent / (key + '.json'), attempt_record, True)
def retry(): return selection_command('claim-preparation', expected, staged['handle'], str(new_selection), new_digest, transaction_id=new_transaction)
result = retry()
if fault in ('rolled-back', 'lost-reply'):
    assert result['status'] == 'preparation-claimed' and result['transactionId'] != staged['handle'], result
    new_claim = read(tx.parent / new_transaction / 'prepare-intent.json')
    assert new_claim['transactionId'] == new_transaction and new_claim['stagedHandle'] == staged['handle']
    if fault == 'lost-reply':
        assert retry()['reason'] == 'activation-pending'
        assert read(attempt_path.parent / (key + '.json')) == attempt_record
else:
    assert result['status'] == 'refused', result
    if new_transaction != transaction_id: assert not (tx.parent / new_transaction).exists()
assert read(tx / 'journal.json') == prior_journal
assert (tx / 'retained-evidence').read_text() == 'previous attempt retained'
assert read(staged['receiptPath'])['app']['handle'] == staged['handle']
`;
        await runPython(`${nativeFunctions}\n${setup}\n${scenario}`, [f.directory, fault], {
          encoding: "utf8",
          timeout: 10000,
          maxBuffer: 1024 * 1024,
        });
      } finally {
        await f.cleanup();
      }
    },
  );

  it("physically reserves rollback capacity, preserves changed ownership, and removes only its failed allocation", async () => {
    const f = await fixture();
    try {
      const nativeFunctions = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      )[0];
      const scenario = String.raw`
root = pathlib.Path(sys.argv[1])
path = root / 'reserve.bin'
reserve = allocate_recovery_file(path, 16384)
assert path.stat().st_size == 16384 and path.stat().st_blocks * 512 >= 16384
assert reserve['inode'] == str(path.stat().st_ino)
try: allocate_recovery_file(path, 16384)
except FileExistsError: pass
else: raise AssertionError('Occupied reserve overwritten')
retained = root / 'retained.bin'; path.rename(retained); path.write_bytes(b'foreign')
try: release_recovery_reserve([reserve])
except RuntimeError as error: assert 'ownership changed' in str(error)
else: raise AssertionError('Foreign reserve deleted')
assert path.read_bytes() == b'foreign' and retained.stat().st_size == 16384
path.unlink(); retained.rename(path)
reserves = [reserve]; release_recovery_reserve(reserves)
assert reserves == [] and not path.exists()
original_fcntl = fcntl.fcntl
original_platform = sys.platform
sys.platform = 'darwin'
def fail_allocation(descriptor, operation, argument):
    os.write(descriptor, bytes(4096))
    raise OSError(28, 'Synthetic exhausted fixture volume')
fcntl.fcntl = fail_allocation
sibling = root / 'unrelated'; sibling.write_text('keep')
try:
    try: allocate_recovery_file(path, 16384)
    except OSError as error: assert error.errno == 28
    else: raise AssertionError('Partial allocation accepted')
finally:
    fcntl.fcntl = original_fcntl
    sys.platform = original_platform
assert not path.exists() and sibling.read_text() == 'keep'
`;
      await runPython(`${nativeFunctions}\n${scenario}`, [f.directory], {
        encoding: "utf8",
        timeout: 10000,
        maxBuffer: 1024 * 1024,
      });
    } finally {
      await f.cleanup();
    }
  });
  it.each([
    "claim-first",
    "discard-first",
    "existing-claim-mismatch",
    "legacy-backend",
    "claim-sync-failed",
  ])("serializes preparation admission for %s", async (fault) => {
    const f = await fixture();
    try {
      const nativeFunctions = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      )[0];
      const setup = activationScenario.split("\nevents = []")[0];
      const scenario = String.raw`

request = tx / 'activation-request.json'; os.rename(tx / 'intent.json', request)
for name in ('prepare-intent.json', 'prepare-dispatched.json', 'continuation.json'): (tx / name).unlink()
def run(operation, selection_hash=selection_digest):
    return selection_command(operation, expected, staged['handle'], str(selection_path), selection_hash, str(request), transaction_id if operation != 'discard-staged' else None)
if fault == 'discard-first':
    assert run('discard-staged')['status'] == 'discarded'
    assert run('claim-preparation') == {'protocol': 1, 'operation': 'claim-preparation', 'handle': staged['handle'], 'transactionId': transaction_id, 'status': 'refused', 'reason': 'selection-mismatch'}
    assert not (tx / 'prepare-intent.json').exists()
else:
    if fault == 'claim-sync-failed':
        original_durable = durable
        def durable(path, value, exclusive=False):
            original_durable(path, value, exclusive)
            if pathlib.Path(path).name == 'prepare-intent.json': raise OSError('Claim publication sync outcome unknown')
    result = run('claim-preparation')
    assert result['status'] == ('uncertain' if fault == 'claim-sync-failed' else 'preparation-claimed'), result
    assert read(tx / 'prepare-intent.json') == claim
    assert run('discard-staged')['reason'] == 'activation-pending'
    assert run('claim-preparation')['reason'] == 'activation-pending'
    if fault == 'existing-claim-mismatch':
        assert run('claim-preparation', '0' * 64)['reason'] == 'activation-pending'
    if fault == 'legacy-backend':
        legacy = {key: continuation[key] for key in ('protocol', 'transactionId', 'home', 'databasePath', 'profile', 'environmentId', 'prepared')}
        durable(tx / 'continuation.json', legacy, True)
        assert run('claim-activation')['status'] == 'refused'
        durable(tx / 'intent.json', intent, True)
        try: activate(tx / 'intent.json')
        except RuntimeError as error: assert 'not prepared' in str(error)
        else: raise AssertionError('Legacy backend preparation qualified')
        assert not (tx / 'journal.json').exists()
assert (profile / 'opaque').read_text() == 'same-host-profile'
`;
      await runPython(`${nativeFunctions}\n${setup}\n${scenario}`, [f.directory, fault], {
        encoding: "utf8",
        timeout: 10000,
        maxBuffer: 1024 * 1024,
      });
    } finally {
      await f.cleanup();
    }
  });

  it("holds the actual activation flock across the preparation scan and durable claim", async () => {
    const f = await fixture();
    try {
      const [nativeFunctions, parser] = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      );
      const pause = String.raw`
sys.platform = 'darwin'
bundle_identity = lambda active: None
original_durable = durable
def durable(path, value, exclusive=False):
    if pathlib.Path(path).name == 'prepare-intent.json':
        root = pathlib.Path(__file__).parent
        (root / 'claim-entered').write_text('entered')
        deadline = time.monotonic() + 5
        while not (root / 'claim-release').exists():
            if time.monotonic() >= deadline: raise RuntimeError('Fixture release timeout')
            time.sleep(0.01)
    return original_durable(path, value, exclusive)
`;
      await NodeFSP.writeFile(
        NodePath.join(f.directory, "interleaved-helper.py"),
        `${nativeFunctions}\n${pause}\nparser = argparse.ArgumentParser()${parser}`,
      );
      const setup = activationScenario.split("\nevents = []")[0];
      const scenario = String.raw`
for name in ('intent.json', 'prepare-intent.json', 'prepare-dispatched.json', 'continuation.json'): (tx / name).unlink()
command = ['python3', str(root / 'interleaved-helper.py'), '--manifest', str(manifest_path),
           '--selection', str(selection_path), '--selection-sha256', selection_digest]
child = subprocess.Popen(command + ['--claim-preparation', staged['handle'], '--transaction', transaction_id], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
try:
    deadline = time.monotonic() + 5
    while not (root / 'claim-entered').exists():
        if child.poll() is not None: raise AssertionError(child.communicate())
        if time.monotonic() >= deadline: raise AssertionError('Claim did not enter fixture barrier')
        time.sleep(0.01)
    competing = subprocess.run(command + ['--discard-staged', staged['handle']], capture_output=True, text=True, timeout=5)
    assert competing.returncode == 0, competing.stderr
    assert json.loads(competing.stdout)['reason'] == 'busy'
    assert selection_path.exists() and not (tx / 'prepare-intent.json').exists()
    (root / 'claim-release').write_text('released')
    output, error = child.communicate(timeout=5)
    assert child.returncode == 0, error
    assert json.loads(output)['status'] == 'preparation-claimed'
    after = subprocess.run(command + ['--discard-staged', staged['handle']], capture_output=True, text=True, timeout=5)
    assert json.loads(after.stdout)['reason'] == 'activation-pending'
    assert read(tx / 'prepare-intent.json') == claim and selection_path.exists()
finally:
    if child.poll() is None: child.kill()
    child.wait(timeout=5)
`;
      await runPython(`${nativeFunctions}\n${setup}\n${scenario}`, [f.directory, "interleaved"], {
        encoding: "utf8",
        timeout: 15000,
        maxBuffer: 1024 * 1024,
      });
    } finally {
      await f.cleanup();
    }
  });

  it("holds exclusive state/profile leases and refuses readers, changed inodes, or WAL mode", async () => {
    const f = await fixture();
    try {
      const nativeFunctions = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      )[0];
      const scenario = String.raw`
root = pathlib.Path(sys.argv[1])
profile = root / 'profile'; profile.mkdir()
expected = {'home': str(root), 'profile': str(profile)}
connections = acquire_writer_exclusion(expected)
paths = native_writer_lease_paths(expected)
try:
    for path, scope in paths:
        outsider = sqlite3.connect(path, timeout=0, isolation_level=None)
        try:
            try: outsider.execute('SELECT scope FROM jones_native_writer_lease').fetchall()
            except sqlite3.OperationalError as error: assert 'locked' in str(error)
            else: raise AssertionError('An exclusive native copy admitted a reader')
        finally: outsider.close()
finally: release_writer_exclusion(connections)
path, scope = paths[0]
reader = sqlite3.connect(path, isolation_level=None)
reader.execute('BEGIN'); reader.execute('SELECT scope FROM jones_native_writer_lease').fetchall()
try:
    try: acquire_writer_exclusion(expected)
    except sqlite3.OperationalError as error: assert 'locked' in str(error)
    else: raise AssertionError('A participating writer was ignored')
finally: reader.close()
connections = acquire_writer_exclusion(expected); release_writer_exclusion(connections)
connection = sqlite3.connect(path, isolation_level=None)
connection.execute('PRAGMA journal_mode=WAL'); connection.close()
try: acquire_writer_exclusion(expected)
except RuntimeError as error: assert 'rollback journal mode' in str(error)
else: raise AssertionError('WAL lease was accepted')
connection = sqlite3.connect(path, isolation_level=None)
connection.execute('PRAGMA journal_mode=DELETE'); connection.close()
old = path.with_name(path.name + '.retained')
path.rename(old); shutil.copy2(old, path)
try: acquire_writer_exclusion(expected)
except RuntimeError as error: assert 'inode changed' in str(error)
else: raise AssertionError('Replaced lease inode was accepted')
assert old.exists()
# A disk that fills between the lease and its witness must not hold a later attempt.
fresh = root / 'full-disk'; (fresh / 'profile').mkdir(parents=True)
expected = {'home': str(fresh), 'profile': str(fresh / 'profile')}
native_durable = durable
def durable(path, value, exclusive=False): raise OSError(28, 'synthetic full disk')
try: acquire_writer_exclusion(expected)
except OSError as error: assert error.errno == 28
else: raise AssertionError('A failed witness was accepted')
durable = native_durable
connections = acquire_writer_exclusion(expected); release_writer_exclusion(connections)
`;
      await runPython(`${nativeFunctions}\n${scenario}`, [f.directory], {
        encoding: "utf8",
        timeout: 10000,
        maxBuffer: 1024 * 1024,
      });
    } finally {
      await f.cleanup();
    }
  });

  it.each([
    "discard",
    "claim",
    "discard-before-claim",
    "wrong-selection",
    "wrong-request",
    "wrong-candidate",
    "wrong-continuation",
    "associated-preparation",
    "other-pending",
    "other-terminal",
    "unknown-journal",
    "discard-sync-failed",
    "claim-sync-failed",
    "launch-unavailable",
  ])("serializes the %s selection outcome without deleting retained artifacts", async (fault) => {
    const f = await fixture();
    try {
      const nativeFunctions = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      )[0];
      const setup = activationScenario.split("\nevents = []")[0];
      const scenario = String.raw`
launch_services_available = lambda: fault != 'launch-unavailable'
request = tx / 'activation-request.json'
os.rename(tx / 'intent.json', request)
def run(operation):
    return selection_command(operation, expected, staged['handle'], str(selection_path), selection_digest, str(request), transaction_id if operation != 'discard-staged' else None)
claiming = fault in ('claim', 'discard-before-claim', 'wrong-request', 'wrong-candidate', 'wrong-continuation', 'claim-sync-failed', 'launch-unavailable')
if not claiming or fault == 'discard-before-claim':
    for name in ('prepare-intent.json', 'prepare-dispatched.json', 'continuation.json'): (tx / name).unlink()
if fault == 'wrong-selection': selection_digest = '0' * 64
if fault == 'wrong-request':
    request = tx / 'other-request.json'; durable(request, intent, True)
if fault == 'wrong-candidate': durable(request, dict(intent, staged=dict(staged, sourceSha='0' * 40)))
if fault == 'wrong-continuation': durable(tx / 'continuation.json', dict(continuation, environmentId='wrong'))
if fault == 'associated-preparation': durable(tx / 'prepare-intent.json', claim, True)
if fault in ('other-pending', 'other-terminal', 'unknown-journal'):
    other = tx.parent / ('d' * 64); other.mkdir()
    prior = dict(intent, transactionId=other.name)
    durable(other / 'intent.json', prior, True)
    if fault == 'other-terminal': durable(other / 'journal.json', {'intent': prior, 'phase': 'rolled-back'}, True)
    if fault == 'unknown-journal': durable(other / 'journal.json', {'intent': prior, 'phase': 'unknown'}, True)
if fault == 'discard-before-claim':
    assert run('discard-staged')['status'] == 'discarded'
    durable(tx / 'prepare-intent.json', claim, True)
if fault == 'discard-sync-failed':
    def sync_parent(path): raise OSError('Synthetic parent sync failure after unlink')
if fault == 'claim-sync-failed':
    original_durable = durable
    def durable(path, value, exclusive=False):
        original_durable(path, value, exclusive)
        if pathlib.Path(path).name == 'intent.json': raise OSError('Synthetic claim sync failure after link')
outcome = run('claim-activation' if claiming else 'discard-staged')
if fault in ('discard', 'other-terminal'):
    assert outcome['status'] == 'discarded', outcome
    assert not selection_path.exists()
elif fault == 'claim':
    assert outcome == {'protocol': 1, 'operation': 'claim-activation', 'handle': staged['handle'], 'transactionId': transaction_id, 'status': 'claimed', 'intentPath': str(tx / 'intent.json')}
    assert read(tx / 'intent.json') == intent
    assert run('claim-activation')['reason'] == 'activation-pending'
    assert run('discard-staged')['reason'] == 'activation-pending'
    assert selection_path.exists()
elif fault in ('discard-sync-failed', 'claim-sync-failed'):
    assert outcome['status'] == 'uncertain', outcome
    assert (tx / 'intent.json').exists() == (fault == 'claim-sync-failed')
    assert selection_path.exists() == (fault == 'claim-sync-failed')
else:
    assert outcome['status'] == 'refused', outcome
    if fault == 'launch-unavailable': assert outcome['reason'] == 'launch-unavailable', outcome
    assert not (tx / 'intent.json').exists()
    assert selection_path.exists() == (fault != 'discard-before-claim')
assert (candidate_app / 'Contents/MacOS/Jones').read_text() == 'candidate-executable'
assert (previous_app / 'Contents/MacOS/Jones').read_text() == 'previous-executable'
assert payload.read_text() == 'synthetic-qualified-dmg'
assert (profile / 'opaque').read_text() == 'same-host-profile'
with sqlite3.connect(database) as db: assert db.execute('SELECT value FROM identity').fetchone()[0] == 'previous-state'
`;
      await runPython(`${nativeFunctions}\n${setup}\n${scenario}`, [f.directory, fault], {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        timeout: 10000,
      });
    } finally {
      await f.cleanup();
    }
  });

  const preparationOnlyScenario = String.raw`
# The retained laptop shape: the helper claim survived and no backend dispatch was recorded.
for name in ('intent.json', 'prepare-dispatched.json', 'continuation.json'): (tx / name).unlink()
for path, scope in native_writer_lease_paths(expected): initialize_native_lease(path, scope)
claim_bytes, attempt_bytes = (tx / 'prepare-intent.json').read_bytes(), attempt_path.read_bytes()
claim_sha = hashlib.sha256(claim_bytes).hexdigest()
retired = root / 'runtime' / 'jones-updates' / 'retired-preparations' / transaction_id
def held():
    assert (tx / 'prepare-intent.json').read_bytes() == claim_bytes
    assert attempt_path.read_bytes() == attempt_bytes
    assert not retired.exists()
def pending():
    assert selection_command('discard-staged', expected, staged['handle'], str(selection_path), selection_digest)['reason'] == 'activation-pending'
    assert selection_command('claim-preparation', expected, staged['handle'], str(selection_path), selection_digest, transaction_id='0' * 64)['reason'] == 'activation-pending'
def recovered(outcome, evidence):
    assert outcome['status'] == 'retired' and outcome['evidence'] == evidence, outcome
    assert not tx.exists() and outcome['retiredPath'] == str(retired)
    assert (retired / 'prepare-intent.json').read_bytes() == claim_bytes
    assert (retired / 'attempt-selection.json').read_bytes() == attempt_bytes and not attempt_path.exists()
    assert read(retired / 'preparation-retirement-receipt.json') == {'protocol': 1, 'transactionId': transaction_id, 'planSha256': outcome['planSha256'], 'status': 'retired', 'evidence': evidence}
    assert preparation_command('retire-preparation', expected, transaction_id, outcome['planSha256'])['status'] == 'retired'
    inspect_selection_transactions(expected)
    fresh = 'a' * 64
    durable(attempt_path, dict(read(retired / 'attempt-selection.json'), transactionId=fresh), True)
    assert selection_command('claim-preparation', expected, staged['handle'], str(selection_path), selection_digest, transaction_id=fresh)['status'] == 'preparation-claimed'
`;

  it.each([
    "writers-quiescent",
    "writer-busy",
    "writer-active",
    "no-evidence",
    "prepare-dispatched.json",
    "continuation.json",
    "activation-request.json",
    "intent.json",
    "journal.json",
    "late-dispatch",
    "plan-changed",
    "foreign-claim",
    "corrupt-claim",
    "unknown-record",
    "attempt-mismatch",
    "maintenance",
    "requester-alive",
    "requester-exited",
    "requester-reused",
    "backend-refused",
    "refusal-mismatch",
    "interrupted-before-commit",
    "interrupted-receipt",
  ])("retires a preparation-only claim only with proof for %s", async (fault) => {
    const f = await fixture();
    try {
      const nativeFunctions = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      )[0];
      const setup = activationScenario.split("\nevents = []")[0];
      const scenario = String.raw`
def synthetic_quiescence(active):
    if fault == 'writer-active': raise RuntimeError('Native state still has open writers; recovery held.')
prove_quiescence = synthetic_quiescence
identities, starts = {}, {}
process_identity = lambda pid: identities.get(pid)
process_start = lambda pid: starts.get(pid)
def inspect(quiescent=True): return preparation_command('inspect-preparation', expected, transaction_id, quiescent=quiescent)
def retire(plan, quiescent=True): return preparation_command('retire-preparation', expected, transaction_id, plan, quiescent)
pending()
if fault in ('prepare-dispatched.json', 'continuation.json', 'activation-request.json', 'intent.json', 'journal.json'):
    durable(tx / fault, claim, True)
    assert inspect()['reason'] == 'preparation-dispatched'
    held()
elif fault == 'writer-busy':
    lease = native_writer_lease_paths(expected)[0][0]
    holder = subprocess.Popen([sys.executable, '-c', "import sqlite3,sys; c=sqlite3.connect(sys.argv[1], isolation_level=None); c.execute('BEGIN'); c.execute('SELECT * FROM jones_native_writer_lease').fetchall(); print('held', flush=True); sys.stdin.read()", str(lease)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        assert holder.stdout.readline().strip() == 'held'
        assert inspect()['reason'] == 'writer-busy'
    finally:
        holder.stdin.close(); holder.wait(timeout=5)
    held()
elif fault == 'writer-active':
    assert inspect()['reason'] == 'writer-active'
    held()
elif fault == 'no-evidence':
    outcome = inspect(quiescent=False)
    assert outcome['status'] == 'refused' and outcome['reason'] == 'writer-unknown' and len(outcome['planSha256']) == 64, outcome
    assert retire(outcome['planSha256'], quiescent=False)['reason'] == 'writer-unknown'
    held()
elif fault == 'late-dispatch':
    plan = inspect()['planSha256']
    durable(tx / 'prepare-dispatched.json', claim, True)
    assert retire(plan)['reason'] == 'preparation-dispatched'
    held()
elif fault == 'plan-changed':
    plan = inspect()['planSha256']
    durable(tx / 'prepare-failure.json', {'protocol': 1, 'reason': 'recorded after inspection'}, True)
    outcome = retire(plan)
    assert outcome['status'] == 'refused' and outcome['reason'] == 'plan-changed', outcome
    held()
elif fault == 'foreign-claim':
    durable(tx / 'prepare-intent.json', dict(claim, environmentId='other-environment'))
    assert inspect()['reason'] == 'claim-mismatch'
    assert not retired.exists()
elif fault == 'corrupt-claim':
    (tx / 'prepare-intent.json').write_text('{"protocol": 1,')
    assert inspect()['reason'] == 'unknown-state'
    assert not retired.exists()
elif fault == 'unknown-record':
    durable(tx / 'unrecognized.json', {}, True)
    assert inspect()['reason'] == 'unknown-state'
    held()
elif fault == 'attempt-mismatch':
    durable(attempt_path, dict(read(attempt_path), transactionId='0' * 64))
    assert inspect()['reason'] == 'selection-mismatch'
    assert (tx / 'prepare-intent.json').read_bytes() == claim_bytes and not retired.exists()
elif fault == 'maintenance':
    (manifest_path.parent / 'jones-maintenance').mkdir()
    assert inspect()['reason'] == 'unknown-state'
    held()
elif fault.startswith('requester-'):
    identity = 'Sat Oct 18 10:00:00 2026 /Applications/Jones Code.app/Contents/MacOS/Jones Code'
    durable(tx / 'prepare-request.json', {'protocol': 1, 'transactionId': transaction_id, 'stagedHandle': staged['handle'], 'claimSha256': claim_sha, 'processes': [{'pid': 321, 'identity': identity}]}, True)
    if fault == 'requester-alive': identities[321] = identity
    if fault == 'requester-reused':
        identities[321] = 'Sun Oct 19 09:00:00 2026 /usr/bin/unrelated'
        starts[321] = ('S', 'Sun Oct 19 09:00:00 2026')
    outcome = inspect(quiescent=False)
    if fault == 'requester-alive':
        assert outcome['reason'] == 'writer-unknown', outcome
        held()
    else: recovered(retire(outcome['planSha256'], quiescent=False), 'requester-exited')
elif fault in ('backend-refused', 'refusal-mismatch'):
    durable(tx / 'prepare-refused.json', {'protocol': 1, 'transactionId': transaction_id, 'stagedHandle': staged['handle'], 'claimSha256': claim_sha if fault == 'backend-refused' else '0' * 64, 'reason': 'Native preparation was refused.'}, True)
    outcome = inspect(quiescent=False)
    if fault == 'refusal-mismatch':
        assert outcome['reason'] == 'unknown-state', outcome
        held()
    else: recovered(retire(outcome['planSha256'], quiescent=False), 'backend-refused')
elif fault == 'interrupted-before-commit':
    plan = inspect()['planSha256']
    native_rename = os.rename
    def interrupted(source, target):
        if pathlib.Path(source) == tx: raise OSError('Synthetic interruption before the commit rename')
        return native_rename(source, target)
    os.rename = interrupted
    assert retire(plan)['status'] == 'uncertain'
    os.rename = native_rename
    # Older readers still hold the claim; the recorded evidence finishes the same plan.
    assert (tx / 'preparation-retirement.json').exists() and not attempt_path.exists()
    pending()
    assert inspect(quiescent=False)['status'] == 'ready'
    recovered(retire(plan, quiescent=False), 'writers-quiescent')
elif fault == 'interrupted-receipt':
    plan = inspect()['planSha256']
    native_durable = durable
    def interrupted(path, value, exclusive=False):
        if pathlib.Path(path).name == 'preparation-retirement-receipt.json': raise OSError('Synthetic interruption after commit')
        return native_durable(path, value, exclusive)
    durable = interrupted
    assert retire(plan)['status'] == 'uncertain'
    durable = native_durable
    assert not tx.exists() and retired.exists()
    assert retire('0' * 64)['reason'] == 'plan-changed'
    recovered(retire(plan, quiescent=False), 'writers-quiescent')
else:
    outcome = inspect(quiescent=False)
    assert outcome['reason'] == 'writer-unknown'
    recovered(retire(inspect()['planSha256']), 'writers-quiescent')
assert (profile / 'opaque').read_text() == 'same-host-profile'
with sqlite3.connect(database) as db: assert db.execute('SELECT value FROM identity').fetchone()[0] == 'previous-state'
`;
      await runPython(
        `${nativeFunctions}\n${setup}\n${preparationOnlyScenario}\n${scenario}`,
        [f.directory, fault],
        { encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 10000 },
      );
    } finally {
      await f.cleanup();
    }
  });

  it("recovers the retained preparation claim through the operator command under the actual lock", async () => {
    const f = await fixture();
    try {
      const [nativeFunctions, parser] = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      );
      await NodeFSP.writeFile(
        NodePath.join(f.directory, "operator-helper.py"),
        // The fixture has no signed bundle or lsof-visible native writers.
        `${nativeFunctions}\nsys.platform = 'darwin'\nbundle_identity = lambda active: None\nprove_quiescence = lambda active: None\nparser = argparse.ArgumentParser()${parser}`,
      );
      const setup = activationScenario.split("\nevents = []")[0];
      const scenario = String.raw`
command = ['python3', str(root / 'operator-helper.py'), '--manifest', str(manifest_path)]
def run(*arguments):
    result = subprocess.run(command + list(arguments), capture_output=True, text=True, timeout=10)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)
pending()
assert run('--inspect-preparation', transaction_id)['reason'] == 'writer-unknown'
inspected = run('--inspect-preparation', transaction_id, '--quiescent')
assert inspected['status'] == 'ready' and inspected['evidence'] == 'writers-quiescent', inspected
assert inspected['records'] == {'prepare-intent.json': claim_sha} and inspected['attemptSelection'] == str(attempt_path)
with open(manifest_path.with_name('jones-activation.lock'), 'r+') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    assert run('--retire-preparation', transaction_id, '--plan-sha256', inspected['planSha256'], '--quiescent')['reason'] == 'busy'
held()
recovered(run('--retire-preparation', transaction_id, '--plan-sha256', inspected['planSha256'], '--quiescent'), 'writers-quiescent')
assert run('--discard-staged', staged['handle'], '--selection', str(selection_path), '--selection-sha256', selection_digest)['reason'] == 'activation-pending'
`;
      await runPython(
        `${nativeFunctions}\n${setup}\n${preparationOnlyScenario}\n${scenario}`,
        [f.directory, "operator"],
        { encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 20000 },
      );
    } finally {
      await f.cleanup();
    }
  });

  it("refuses a selection command while the actual activation lock is owned", async () => {
    const f = await fixture();
    try {
      const [nativeFunctions, parser] = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      );
      const helper = NodePath.join(f.directory, "synthetic-helper.py");
      await NodeFSP.writeFile(
        helper,
        `${nativeFunctions}\nsys.platform = 'darwin'\nbundle_identity = lambda active: None\nparser = argparse.ArgumentParser()${parser}`,
      );
      const scenario = String.raw`
root = pathlib.Path(sys.argv[1])
manifest = root / 'manifest.json'; manifest.write_text(json.dumps({'protocol': 1, 'owner': 'desktop'}))
lock_path = root / 'jones-activation.lock'
lock_path.write_text('jones-activation-lock-v1\n')
with open(lock_path, 'r+') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    result = subprocess.run(['python3', str(root / 'synthetic-helper.py'), '--manifest', str(manifest), '--discard-staged', 'f' * 64,
                             '--selection', str(root / 'selection.json'), '--selection-sha256', 'e' * 64], capture_output=True, text=True, timeout=5)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {'protocol': 1, 'operation': 'discard-staged', 'handle': 'f' * 64, 'status': 'refused', 'reason': 'busy'}
    for operation in ('inspect-retirement', 'retire-transaction'):
        result = subprocess.run(['python3', str(root / 'synthetic-helper.py'), '--manifest', str(manifest), '--' + operation, 'e' * 64,
                                 '--plan-sha256', 'd' * 64], capture_output=True, text=True, timeout=5)
        assert result.returncode == 0, result.stderr
        assert json.loads(result.stdout) == {'protocol': 1, 'operation': operation, 'transactionId': 'e' * 64, 'status': 'refused', 'reason': 'busy'}
assert sorted(path.name for path in root.iterdir()) == ['jones-activation.lock', 'manifest.json', 'synthetic-helper.py']
`;
      await runPython(`${nativeFunctions}\n${scenario}`, [f.directory], {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        timeout: 10000,
      });
    } finally {
      await f.cleanup();
    }
  });

  it.each(["success", "failure", "cancel"])(
    "removes only its captured synthetic fixture after %s",
    async (outcome) => {
      const sibling = await fixture();
      let owned: string | undefined;
      const failure = new Error("synthetic fixture failed");
      const signal = new AbortController();
      try {
        const run = async () => {
          const f = await fixture();
          owned = f.directory;
          try {
            await NodeFSP.writeFile(NodePath.join(f.directory, "synthetic-state"), "fixture");
            if (outcome === "failure") throw failure;
            if (outcome === "cancel") {
              signal.abort(failure);
              signal.signal.throwIfAborted();
            }
          } finally {
            await f.cleanup();
          }
        };
        if (outcome === "success") await run();
        else await expect(run()).rejects.toBe(failure);
        expect(owned).not.toBe(sibling.directory);
        await expect(NodeFSP.lstat(owned!)).rejects.toMatchObject({ code: "ENOENT" });
        expect((await NodeFSP.lstat(sibling.directory)).isDirectory()).toBe(true);
      } finally {
        await sibling.cleanup();
      }
    },
  );
  it.each([
    ["success", "resumed"],
    ["slow-migration", "resumed"],
    ["trial-timeout", "rolled-back"],
    ["trial-exit", "rolled-back"],
    ["extended-slow-migration", "resumed"],
    ["extended-trial-timeout", "rolled-back"],
    ["extended-trial-exit", "rolled-back"],
    ["control-extend", "resumed"],
    ["control-stop-waiting", "rolled-back"],
    ["control-stop-validated", "rolled-back"],
    ["control-stop-unknown", "blocked"],
    ["control-expire-validating", "rolled-back"],
    ["control-expire-launching", "rolled-back"],
    ["trial-mismatch", "rolled-back"],
    ["restart-refused", "rolled-back"],
    ["snapshot-restart-refused", "rolled-back"],
    ["authority-restore", "rolled-back"],
    ["authority-absent", "rolled-back"],
    ["authority-fence-lost", "blocked"],
    ["authority-guard-sync", "blocked"],
    ["authority-retention-sync", "blocked"],
    ["authority-advance-failed", "blocked"],
    ["authority-advance-lost", "blocked"],
    ["copy-partial", "rolled-back"],
    ["copy-occupied", "rolled-back"],
    ["copy-removal-failed", "rolled-back"],
    ["bundle-denied", "rolled-back"],
    ["bundle-second-rename-denied", "rolled-back"],
    ["retained-removed", "blocked"],
    ["retained-changed", "blocked"],
    ["rollback-first-rename-denied", "blocked"],
    ["rollback-second-rename-denied", "blocked"],
    ["stable-digest-changed", "blocked"],
    ["bootstrap-digest-unreadable", "blocked"],
    ["bootstrap-directory-unreadable", "blocked"],
    ["installed-signing-refused", "blocked"],
    ["legacy-receipt", "blocked"],
    ["gate-mismatch", "blocked"],
    ["gate-boolean", "blocked"],
    ["protocol-mismatch", "rolled-back"],
    ["tree-mismatch", "rolled-back"],
    ["version-mismatch", "rolled-back"],
    ["listener-mismatch", "rolled-back"],
    ["invalid-backend", "rolled-back"],
    ["dead-backend", "rolled-back"],
    ["changed-backend", "rolled-back"],
    ["missing-protocol", "rolled-back"],
    ["missing-startupGateProtocol", "blocked"],
    ["missing-transactionId", "rolled-back"],
    ["missing-stagedHandle", "rolled-back"],
    ["missing-home", "rolled-back"],
    ["missing-databasePath", "rolled-back"],
    ["missing-profile", "rolled-back"],
    ["missing-environmentId", "rolled-back"],
    ["missing-version", "rolled-back"],
    ["missing-sourceSha", "rolled-back"],
    ["missing-sourceTree", "rolled-back"],
    ["missing-listener", "rolled-back"],
    ["missing-resumeHeld", "rolled-back"],
    ["missing-backendProcess", "rolled-back"],
    ["candidate-stop", "blocked"],
    ["snapshot-failed", "rolled-back"],
    ["old-quiescence", "rolled-back"],
    ["storage-refused", "rolled-back"],
    ["reserve-denied", "rolled-back"],
    ["reserve-release-failed", "blocked"],
    ["recovery-space-missing", "blocked"],
    ["recovery-lease-busy", "blocked"],
    ["state-grew", "rolled-back"],
    ["resume-grant", "blocked"],
    ["commit-uncertain", "blocked"],
    ["untracked-launch", "blocked"],
    ["resume-dispatched", "blocked"],
    ["interrupted-trial", "blocked"],
    ["interrupted-rollback", "blocked"],
    ["interrupted-resume", "blocked"],
    ["stale-home", "refused"],
    ["candidate-gate-missing", "refused"],
    ["candidate-gate-wrong", "refused"],
    ["candidate-gate-boolean", "refused"],
  ])(
    "runs the actual helper's %s transaction with synthetic native process effects",
    async (fault, phase) => {
      const f = await fixture();
      try {
        const nativeFunctions = jonesNativeHelperSource.split(
          "\nparser = argparse.ArgumentParser()",
        )[0];
        const heldLaunch =
          fault === "authority-advance-lost"
            ? String.raw`
guard_file = tx / 'advanced-state-authority-guard.json'
guard = read(guard_file)['guard']
assert stat.S_IMODE(guard_file.stat().st_mode) == 0o600 and guard_file.stat().st_uid == os.getuid()
persisted = read(root / 'native-store-authority/native-store-authority-v1.json')
assert persisted['state'] == 'active' and persisted['transition_id'] is None
assert persisted['store_generation'] == guard['storeGeneration'] + 1
assert persisted['authority_namespace'] == guard['authorityNamespace']
assert (tx / 'advanced-state/retained.json').exists()
before = list(events)
activate(tx / 'intent.json')
assert events == before, 'An unresolved transition was replayed'
sys.platform = 'darwin'
sys.argv = ['helper', '--manifest', str(manifest_path), '--launch']
bundle_identity = lambda active: None
try:
    exec(${JSON.stringify("parser = argparse.ArgumentParser()" + jonesNativeHelperSource.split("parser = argparse.ArgumentParser()")[1])})
except SystemExit as error:
    assert 'reconciliation' in str(error)
else: raise AssertionError('Ordinary launch bypassed unresolved restore')
assert 'restart-previous' not in events
`
            : "";
        const functions =
          fault === "installed-signing-refused"
            ? productionNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0]
            : nativeFunctions;
        const result = JSON.parse(
          await runPython(
            `${functions}\n${activationScenario}\n${heldLaunch}`,
            [
              f.directory,
              fault!,
              process.execPath,
              new URL(
                "../../../../server/src/environment/nativeStoreAuthorityPersistence.ts",
                import.meta.url,
              ).href,
            ],
            { encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 10000 },
          ),
        ) as { phase: string };
        expect(result.phase).toBe(phase);
      } finally {
        await f.cleanup();
      }
    },
  );
  it("binds offline migration controls to a private live trial and caps exact replays", async () => {
    const f = await fixture();
    try {
      const setup = activationScenario.split("\nevents = []")[0];
      const scenario = String.raw`
import socket
clock = [0]
time.monotonic = lambda: clock[0]
trial = MigrationTrial(intent, migration_seconds('901'))
assert migration_seconds('1800') == 1800
def exchange(request, lost=False):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(1)
        client.connect(str(trial.path))
        client.sendall((json.dumps(request) if isinstance(request, dict) else request).encode() + b'\n')
        if lost: client.close()
        trial.poll()
        if lost: return
        data = client.recv(16384)
        return json.loads(data) if data else None
try:
    trial.bind()
    trial.start(time.monotonic())
    assert stat.S_IMODE(trial.directory.stat().st_mode) == 0o700
    assert stat.S_IMODE(trial.path.stat().st_mode) == 0o600
    status = dict(protocol=1, requestId='inspect', action='status')
    first = exchange(status)
    assert not first['checkpointReached'] and first['remainingSeconds'] == 901
    assert first['generation'] == expected['generation'] and first['profile'] == expected['profile']
    assert first['sourceSha'] == staged['sourceSha'] and first['stagedHandle'] == staged['handle']
    assert first['trialId'] != MigrationTrial(intent, 901).binding['trialId']
    target = {key: first[key] for key in ('trialId', 'transactionId', 'environmentId')}
    extend = dict(target, protocol=1, requestId='add', action='extend', seconds=899)
    for key in target:
        assert exchange(dict(extend, **{key:'other'}))['result'] == 'stale'
    for value in (0, -1, True, 1.0, '1', 1801):
        assert exchange(dict(extend, seconds=value))['result'] == 'invalid'
    assert exchange(dict(extend, extra=True))['result'] == 'invalid'
    assert exchange(dict(target, protocol=1, requestId='stop', action='stop', confirm=1))['result'] == 'invalid'
    assert exchange(json.dumps(extend)[:-1] + ', "seconds": 1}') is None
    assert exchange('not-json') is None
    clock[0] = 90
    checkpoint = exchange(status)
    assert checkpoint['checkpointReached'] and checkpoint['elapsedSeconds'] == 90 and checkpoint['remainingSeconds'] == 811
    exchange(extend, lost=True)
    replay = exchange(extend)
    assert replay['replayed'] and replay['budgetSeconds'] == 1800 and replay['remainingSeconds'] == 1710
    assert exchange(dict(extend, seconds=1))['result'] == 'conflict'
    assert exchange(dict(target, protocol=1, requestId='add', action='stop', confirm=True))['result'] == 'conflict'
    assert exchange(dict(extend, requestId='over', seconds=1))['result'] == 'limit'
    clock[0] = 1800
    assert exchange(dict(extend, requestId='late', seconds=1))['result'] == 'closed'
    assert exchange(dict(target, protocol=1, requestId='stop', action='stop', confirm=True))['result'] == 'closed'
    assert not trial.stopped
finally:
    trial.close()
assert not os.path.lexists(trial.path)
trial.directory.mkdir(mode=0o700)
try:
    trial.directory.chmod(0o755)
    try: MigrationTrial(intent, 901).bind()
    except RuntimeError: pass
    else: raise AssertionError('Unsafe socket directory was accepted')
finally: trial.directory.rmdir()
`;
      await runPython(`${helperDefinitions}\n${setup}\n${scenario}`, [f.directory, "success"], {
        encoding: "utf8",
        timeout: 10000,
      });
    } finally {
      await f.cleanup();
    }
  });
  it("pairs and restores without scanning database or profile contents", async () => {
    const f = await fixture();
    try {
      const nativeFunctions = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      )[0];
      const scenario = String.raw`
root = pathlib.Path(sys.argv[1])
home, profile = root / 'userdata', root / 'profile'
home.mkdir(); profile.mkdir()
database = home / 'state.sqlite'
with sqlite3.connect(database) as db:
    db.execute('CREATE TABLE identity (value TEXT)')
    db.execute("INSERT INTO identity VALUES ('previous')")
(profile / 'opaque').write_text('profile')
expected = {'databasePath': str(database), 'profile': str(profile)}
def forbidden(*args): raise RuntimeError('Exhaustive content scan is forbidden')
digest = forbidden
app_digest = forbidden
pair_state(expected, root / 'pair')
assert read(root / 'pair' / 'pair.json')['recovery']['method'] in ('clone', 'copy')
assert not (root / 'pair' / 'profile').exists()
assert (profile / 'opaque').read_text() == 'profile'
prove_quiescence = lambda active: None
native_authority_transition = lambda active, candidate, operation, guard=None: {'kind': 'absent'}
restore_pair(expected, root / 'pair', root / 'advanced', expected)
with sqlite3.connect(database) as db:
    assert db.execute('SELECT value FROM identity').fetchone()[0] == 'previous'
`;
      await runPython(`${nativeFunctions}\n${scenario}`, [f.directory], {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        timeout: 10000,
      });
    } finally {
      await f.cleanup();
    }
  });

  it("budgets full-copy recovery and refuses cross-volume or recursive roots before shutdown", async () => {
    const f = await fixture();
    try {
      const nativeFunctions = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      )[0];
      const scenario = String.raw`
root = pathlib.Path(sys.argv[1])
state, profile, tx, candidate, app = [root / name for name in ('state', 'profile', 'tx', 'candidate', 'installed.app')]
for path in (state, profile, tx, candidate, app): path.mkdir()
database = state / 'state.sqlite'
database.write_bytes(b'database')
pathlib.Path(str(database) + '-wal').write_bytes(b'wal')
pathlib.Path(str(database) + '-shm').write_bytes(b'shm')
(state / 'settings.json').write_bytes(b'settings')
(profile / 'opaque').write_bytes(b'profile')
(candidate / 'binary').write_bytes(b'candidate')
expected = {'databasePath': str(database), 'profile': str(profile), 'appPath': str(app)}
staged = {'appPath': str(candidate)}
space = type('Space', (), {'f_bavail': 1 << 50, 'f_frsize': 1})()
os.statvfs = lambda path: space
plan = storage_preflight(expected, staged, tx)
assert plan['stateBytes'] == 22
assert plan['candidateBytes'] == 9
assert plan['requiredBytes'] == 22 + 9 + RECOVERY_HEADROOM
RECOVERY_HEADROOM = 16384
reserves = reserve_recovery_capacity(expected, tx, plan)
assert sum(reserve['bytes'] for reserve in reserves) == RECOVERY_HEADROOM
release_recovery_reserve(reserves)
RECOVERY_HEADROOM = plan['headroomBytesPerVolume']
space.f_bavail = plan['requiredBytes'] - 1
try: storage_preflight(expected, staged, tx)
except RuntimeError as error:
    assert 'Insufficient free space' in str(error)
    assert 'live database 22 bytes, candidate app 9 bytes' in str(error)
    assert 'free at least 1 bytes. Installation held.' in str(error)
else: raise AssertionError('Low space was accepted because cloning might work')
budget = storage_budget(expected, staged, tx)
assert budget['liveDatabaseBytes'] == 22 and budget['candidateBytes'] == 9
assert budget['cloneRequiredBytes'] == 9 + RECOVERY_HEADROOM < budget['copyRequiredBytes']
assert 'not the full-copy fallback' in budget['warning']
space.f_bavail += 1
assert 'warning' not in storage_preflight(expected, staged, tx)
space.f_bavail = 1 << 50
assert 'warning' not in storage_budget(expected, staged, tx)
def volume(available, copy=100, clone=50):
    return {'role': 'candidate', 'availableBytes': available, 'copyRequiredBytes': copy, 'cloneRequiredBytes': clone}
tight_floor = 2 * 1000 + RECOVERY_HEADROOM
tight = storage_capacity_warning([(1, volume(tight_floor - 1))], 1000, 1)
assert 'Free space is tight on the candidate volume' in tight and 'twice the candidate app' in tight
assert storage_capacity_warning([(1, volume(tight_floor))], 1000, 1) is None
assert storage_capacity_warning([(2, volume(tight_floor - 1))], 1000, 1) is None
clone_only = storage_capacity_warning([(1, volume(60))], 10, 1)
assert 'covers clone-required recovery' in clone_only and 'If cloning is unavailable' in clone_only
assert 'A clone can grow' in storage_capacity_warning([(1, volume(60))], 10, 1, True)
below = storage_capacity_warning([(1, volume(40))], 10, 1)
assert below.startswith('Not enough free space on the candidate volume') and 'Free at least' in below
original_stat = pathlib.Path.stat
def other_volume(path, *args, **kwargs):
    info = original_stat(path, *args, **kwargs)
    if path == tx:
        values = list(info); values[2] += 1
        return os.stat_result(values)
    return info
pathlib.Path.stat = other_volume
try:
    try: storage_preflight(expected, staged, tx)
    except RuntimeError as error: assert 'same-volume recovery' in str(error)
    else: raise AssertionError('Cross-volume rollback was accepted')
finally: pathlib.Path.stat = original_stat
for unused_profile in (str(state), str(root)):
    storage_preflight(dict(expected, profile=unused_profile), staged, tx)
recursive = state / 'transaction'; recursive.mkdir()
try: storage_preflight(expected, staged, recursive)
except RuntimeError as error: assert 'own destination' in str(error)
else: raise AssertionError('Recursive database snapshot was accepted')
`;
      await runPython(`${nativeFunctions}\n${scenario}`, [f.directory], {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        timeout: 10000,
      });
    } finally {
      await f.cleanup();
    }
  });

  it("syncs restored sidecars and both rename parents before declaring the advanced pair retained", async () => {
    const f = await fixture();
    try {
      const nativeFunctions = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      )[0];
      const scenario = String.raw`
root = pathlib.Path(sys.argv[1])
state, profile, tx = [root / name for name in ('state', 'profile', 'tx')]
for path in (state, profile, tx): path.mkdir()
database = state / 'state.sqlite'
for suffix in ('', '-wal', '-shm'): pathlib.Path(str(database) + suffix).write_bytes(('old' + suffix).encode())
(profile / 'opaque').write_text('old profile')
expected = {'databasePath': str(database), 'profile': str(profile)}
pair_state(expected, tx / 'pair')
for suffix in ('', '-wal', '-shm'): pathlib.Path(str(database) + suffix).write_bytes(('advanced' + suffix).encode())
events, descriptors = [], {}
native_open, native_sync, native_durable = os.open, os.fsync, durable
def opened(path, flags, *args, **kwargs):
    fd = native_open(path, flags, *args, **kwargs)
    descriptors[fd] = str(path)
    return fd
def synced(fd):
    events.append(('sync', descriptors.get(fd)))
    return native_sync(fd)
def recorded(path, value, exclusive=False):
    if pathlib.Path(path).name == 'retained.json': events.append(('retained', str(path)))
    return native_durable(path, value, exclusive)
os.open, os.fsync, durable = opened, synced, recorded
prove_quiescence = lambda active: None
native_authority_transition = lambda active, candidate, operation, guard=None: {'kind': 'absent'}
restore_pair(expected, tx / 'pair', tx / 'advanced', expected)
retained = events.index(('retained', str(tx / 'advanced' / 'retained.json')))
for path in (database, pathlib.Path(str(database) + '-wal'), pathlib.Path(str(database) + '-shm'), state, tx / 'pair', tx, tx / 'advanced'):
    assert ('sync', str(path)) in events[:retained], (str(path), events)
for suffix in ('', '-wal', '-shm'):
    assert pathlib.Path(str(database) + suffix).read_bytes() == ('old' + suffix).encode()
    assert (tx / 'advanced' / (database.name + suffix)).read_bytes() == ('advanced' + suffix).encode()
`;
      await runPython(`${nativeFunctions}\n${scenario}`, [f.directory], {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        timeout: 10000,
      });
    } finally {
      await f.cleanup();
    }
  });

  it("copies the stopped DB and sidecars after a partial clone without opening SQLite", async () => {
    const f = await fixture();
    try {
      const nativeFunctions = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      )[0];
      const scenario = String.raw`
root = pathlib.Path(sys.argv[1])
home, profile = root / 'copy-home', root / 'copy-profile'
home.mkdir(); profile.mkdir()
database = home / 'state.sqlite'
contents = {'': b'stopped database bytes', '-wal': b'committed WAL bytes', '-shm': b'shared memory bytes'}
for suffix, content in contents.items():
    pathlib.Path(str(database) + suffix).write_bytes(content)
(profile / 'opaque').write_text('profile')
expected = {'databasePath': str(database), 'profile': str(profile)}
def partial_clone(source, target):
    target.write_bytes(b'partial clone')
    return False
def forbidden(*args, **kwargs): raise RuntimeError('Recovery must not open SQLite')
clone_file = partial_clone
sqlite3.connect = forbidden
pair_state(expected, root / 'copy-pair')
recovery = read(root / 'copy-pair' / 'pair.json')['recovery']
assert recovery['method'] == 'copy'
assert recovery['bytes'] == sum(map(len, contents.values()))
for suffix, content in contents.items():
    assert (root / 'copy-pair' / ('state.sqlite' + suffix)).read_bytes() == content
    pathlib.Path(str(database) + suffix).write_bytes(b'advanced state')
prove_quiescence = lambda active: None
native_authority_transition = lambda active, candidate, operation, guard=None: {'kind': 'absent'}
restore_pair(expected, root / 'copy-pair', root / 'copy-advanced', expected)
for suffix, content in contents.items():
    assert pathlib.Path(str(database) + suffix).read_bytes() == content
    assert (root / 'copy-advanced' / ('state.sqlite' + suffix)).read_bytes() == b'advanced state'
`;
      await runPython(`${nativeFunctions}\n${scenario}`, [f.directory], {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        timeout: 10000,
      });
    } finally {
      await f.cleanup();
    }
  });

  it("stops its owned child through the unreaped zombie window and refuses a live mismatch", async () => {
    const nativeFunctions = jonesNativeHelperSource.split(
      "\nparser = argparse.ArgumentParser()",
    )[0];
    const scenario = String.raw`
def cancel(signum, frame): raise SystemExit(128 + signum)
signal.signal(signal.SIGTERM, cancel)
signal.signal(signal.SIGINT, cancel)
child = subprocess.Popen(['/bin/sleep', '30'])
native_kill = os.kill
signals = []
def captured_kill(pid, sig):
    assert pid == child.pid
    signals.append((pid, sig))
    native_kill(pid, sig)
os.kill = captured_kill
try:
    proof = {'pid': child.pid, 'identity': process_identity(child.pid)}
    assert proof['identity'] is not None
    try: stop_exact([dict(proof, identity=proof['identity'] + ' altered')])
    except RuntimeError as error: assert str(error) == 'Process identity changed; signal withheld.'
    else: raise AssertionError('A live mismatch was accepted')
    assert signals == []
    assert process_identity(child.pid) == proof['identity']
    stop_exact([proof])
    assert signals == [(child.pid, signal.SIGTERM)]
    assert process_identity(child.pid) != proof['identity']
    assert process_start(child.pid)[0].startswith('Z')
    assert alive(proof) is False
    assert child.wait(timeout=2) == -signal.SIGTERM
    assert alive(proof) is False
finally:
    os.kill = native_kill
    if child.returncode is None: child.kill()
    child.wait(timeout=2)
`;
    await runPython(`${nativeFunctions}\n${scenario}`, [], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 10000,
    });
  });

  it("withholds signals on reused identities and failed observations, and retains the stop deadline", async () => {
    const nativeFunctions = jonesNativeHelperSource.split(
      "\nparser = argparse.ArgumentParser()",
    )[0];
    const scenario = String.raw`
birth = 'Sat Oct 10 08:20:14 2026'
proof = {'pid': 123, 'identity': birth + ' /owned/process'}
signals = []
calls = []
os.kill = lambda pid, sig: signals.append((pid, sig))
def result(output='', code=0, error=''):
    return type('Result', (), {'returncode': code, 'stdout': output, 'stderr': error})()
def observe(results):
    pending = iter(results)
    def run(command, **kwargs):
        calls.append(command)
        assert command[:4] == ['/bin/ps', '-p', '123', '-o']
        return next(pending)
    subprocess.run = run
    signals.clear()
def blocked(results, message='Process inspection failed; signal withheld.'):
    observe(results)
    try: stop_exact([proof])
    except RuntimeError as error: assert str(error) == message
    else: raise AssertionError('Unsafe process observation was accepted')
    assert signals == []
for observation in (result(code=2), result(),
                    result(proof['identity'] + '\n' + proof['identity']),
                    result(proof['identity'], error='inspection warning'), result(code=1, error='inspection failed')):
    blocked([observation])
mismatch = result(birth + ' <defunct>')
for status in (result(code=2), result(), result('Z'), result(birth + ' Z\n' + birth + ' Z'),
               result(birth + ' Z', error='inspection warning'), result(birth + ' Zgarbage')):
    blocked([mismatch, status])
blocked([mismatch, result('malformed Z')], 'Process identity changed; signal withheld.')
blocked([mismatch, result('Sat Oct 10 08:20:15 2026 Z')], 'Process identity changed; signal withheld.')
blocked([mismatch, result(birth + ' S')], 'Process identity changed; signal withheld.')
blocked([result('malformed command'), result(birth + ' Z')], 'Process identity changed; signal withheld.')
observe([result(code=1), result(code=1)])
stop_exact([proof]); assert signals == []
observe([mismatch, result(code=1), result(code=1)])
stop_exact([proof]); assert signals == []
observe([mismatch, result(birth + ' Z'), mismatch, result(birth + ' Z')])
stop_exact([proof]); assert signals == []
observe([result(proof['identity']), mismatch, result(birth + ' Z')])
stop_exact([proof]); assert signals == [(123, signal.SIGTERM)]
assert calls[0] == ['/bin/ps', '-p', '123', '-o', 'lstart=', '-o', 'command=']
observe([result(proof['identity']), result(proof['identity'])])
clock = iter((0, 91))
time.monotonic = lambda: next(clock)
time.sleep = lambda delay: (_ for _ in ()).throw(AssertionError('Unexpected wait'))
try: stop_exact([proof])
except RuntimeError as error: assert str(error) == 'Owned native writers did not stop; recovery held.'
else: raise AssertionError('Live process bypassed deadline')
assert signals == [(123, signal.SIGTERM)]
observe([result(proof['identity']), result(proof['identity']), result(proof['identity']), result(code=1)])
clock = iter((0, 31, 76))
time.monotonic = lambda: next(clock)
waits = []
time.sleep = waits.append
stop_exact([proof])
assert signals == [(123, signal.SIGTERM)] and waits == [0.1, 0.1]
time.monotonic = lambda: 0
for birth in ('Sa 10 Okt 08:20:14 2026', '2026年10月10日 08:20:14'):
    proof = {'pid': 123, 'identity': birth + ' /owned/process'}
    observe([result(proof['identity']), result(code=1)])
    stop_exact([proof]); assert signals == [(123, signal.SIGTERM)]
    zombie = result(birth + ' <defunct>')
    observe([result(proof['identity']), zombie, result(birth + ' Z')])
    stop_exact([proof]); assert signals == [(123, signal.SIGTERM)]
    observe([zombie, result(birth + ' Z'), zombie, result(birth + ' Z')])
    stop_exact([proof]); assert signals == []
    blocked([result(birth + ' /different/process'), result(birth + ' S')], 'Process identity changed; signal withheld.')
    blocked([zombie, result(birth.replace('08:20:14', '08:20:15') + ' Z')], 'Process identity changed; signal withheld.')
`;
    await runPython(`${nativeFunctions}\n${scenario}`, [], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 10000,
    });
  });

  it("checks native files and the whole profile tree, refusing writers or incomplete access", async () => {
    const nativeFunctions = jonesNativeHelperSource.split(
      "\nparser = argparse.ArgumentParser()",
    )[0];
    const scenario = String.raw`
expected = {'databasePath': '/synthetic/state.sqlite', 'profile': '/synthetic/profile'}
sidecar_error = None
def synthetic_lstat(path, *, dir_fd=None):
    if sidecar_error and str(path) in ('/synthetic/state.sqlite-wal', '/synthetic/state.sqlite-shm'):
        raise sidecar_error
    return os.stat_result((0,) * 10)
os.lstat = synthetic_lstat
calls, waits = [], []
# Each recheck waits on a synthetic clock; persistent refusals exhaust the bounded window.
clock = [0.0]
time.monotonic = lambda: clock[0]
def wait(delay):
    waits.append(delay)
    clock[0] += delay
time.sleep = wait
def inspect(output, code=0, error=''):
    def run(command, **kwargs):
        calls.append(command)
        return type('Result', (), {'returncode': code, 'stdout': output, 'stderr': error})()
    subprocess.run = run
    prove_quiescence(expected)
inspect('p12\nf3\nar\n')
assert calls[0][:3] == ['/usr/sbin/lsof', '-F', 'pcfatn'] and waits == []
assert calls[0][calls[0].index('+D') + 1] == '/synthetic/profile'
assert '/synthetic/state.sqlite' in calls[0]
assert '/synthetic/state.sqlite-wal' in calls[0]
assert '/synthetic/state.sqlite-shm' in calls[0]
sidecar_error = FileNotFoundError
inspect('', 1)
assert '/synthetic/state.sqlite' in calls[-1]
assert '/synthetic/state.sqlite-wal' not in calls[-1] and '/synthetic/state.sqlite-shm' not in calls[-1]
sidecar_error = PermissionError
try: inspect('', 1)
except PermissionError: pass
else: raise AssertionError('An inaccessible sidecar was treated as absent')
assert len(calls) == 2
sidecar_error = None
for output in ('p12\nf3\naw\n', 'p12\nf3\nau\n', 'p12\nf3\n', 'unparsed'):
    try: inspect(output)
    except RuntimeError: pass
    else: raise AssertionError('A writer or unknown access was accepted')
inspect('', 1)
# lsof exits 1 when any requested item is unmatched, even with valid output for others.
inspect('p12\nf3\nar\n', 1)
inspect('p12\nf3\nar\np13\nf4\nar\n', 1)
for output in ('p12\nf3\naw\n', 'p12\nf3\nau\n', 'p12\nf3\nax\n', 'p12\nf3\n', 'unparsed'):
    try: inspect(output, 1)
    except RuntimeError: pass
    else: raise AssertionError('A writer, unknown access or malformed output was accepted with exit 1')
for code in (2, 127):
    try: inspect('p12\nf3\nar\n', code)
    except RuntimeError: pass
    else: raise AssertionError('An lsof failure exit code was accepted')
try: inspect('p12\nf3\nar\n', 1, "lsof: WARNING: can't stat() /synthetic/profile/Local Storage/leveldb\nOutput information may be incomplete.")
except RuntimeError: pass
else: raise AssertionError('Read-only output with scoped diagnostics was accepted')
try: inspect('', 1, "lsof: WARNING: can't stat() /synthetic/profile/Local Storage/leveldb\nOutput information may be incomplete.")
except RuntimeError: pass
else: raise AssertionError('An incomplete profile inspection was accepted')
`;
    await runPython(`${nativeFunctions}\n${scenario}`, [], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 10000,
    });
  });

  it("rechecks transient helper descriptors, then fails closed with sanitized diagnostics", async () => {
    const nativeFunctions = jonesNativeHelperSource.split(
      "\nparser = argparse.ArgumentParser()",
    )[0];
    const scenario = String.raw`
expected = {'databasePath': '/synthetic/state/state.sqlite', 'profile': '/synthetic/profile'}
os.lstat = lambda path, *, dir_fd=None: os.stat_result((0,) * 10)
clock, waits, calls = [0.0], [], []
time.monotonic = lambda: clock[0]
def wait(delay):
    waits.append(delay)
    clock[0] += delay
time.sleep = wait
def observe(outputs):
    pending = iter(outputs)
    calls.clear(); waits.clear()
    def run(command, **kwargs):
        assert command[:3] == ['/usr/sbin/lsof', '-F', 'pcfatn']
        calls.append(command)
        return type('Result', (), {'returncode': 0, 'stdout': next(pending), 'stderr': ''})()
    subprocess.run = run
def refused(outputs, message, error):
    observe(outputs)
    started = clock[0]
    try: prove_quiescence(expected)
    except QuiescenceError as failure:
        assert str(failure) == message, str(failure)
        assert failure.diagnostic['error'] == error and failure.diagnostic['call'] == 'lsof'
        assert failure.diagnostic['attempts'] == len(calls) > 1
        assert clock[0] - started <= QUIESCENCE_SETTLE_SECONDS
        return failure.diagnostic
    raise AssertionError('Persistent descriptor access was accepted')
mapped = 'p4242\ncJones Code Helper\nftxt\na \ntREG\nn/synthetic/profile/GPUCache/data_0\n'
writer = 'p4243\ncJones Code Helper\nf12\nau\ntREG\nn/synthetic/profile/Cookies\n'
reader = 'p12\ncJones Code\nf3\nar\ntREG\nn/synthetic/state/state.sqlite\n'
# An exiting helper's mapped file and write descriptor clear within the bounded recheck.
observe([mapped + writer, mapped, reader])
prove_quiescence(expected)
assert len(calls) == 3 and waits == [0.25, 0.5]
observe([reader])
prove_quiescence(expected)
assert len(calls) == 1 and waits == []
# Persistent outsiders fail closed and say exactly which descriptor blocked.
diagnostic = refused([mapped] * 20, 'Native descriptor access is unknown; recovery held.', 'descriptor-access-unknown')
assert diagnostic['descriptorCount'] == 1
assert diagnostic['descriptors'] == 'pid=4242 command=Jones Code Helper fd=txt type=REG access=blank path=GPUCache'
assert 'data_0' not in json.dumps(diagnostic)
diagnostic = refused([mapped + writer] * 20, 'Native state still has open writers; recovery held.', 'descriptor-writer')
assert diagnostic['descriptors'] == ('pid=4242 command=Jones Code Helper fd=txt type=REG access=blank path=GPUCache; '
                                     'pid=4243 command=Jones Code Helper fd=12 type=REG access=u path=Cookies')
diagnostic = refused(['p77\ncOutside;rm -rf\nf9\ntREG\nn/elsewhere/secret-name\n'] * 20, 'Native descriptor access is missing; recovery held.', 'descriptor-access-missing')
assert diagnostic['descriptors'] == 'pid=77 command=Outside?rm -rf fd=9 type=REG access=missing path=other'
many = ''.join('p' + str(100 + i) + '\ncHelper\nf' + str(i) + '\nau\ntREG\nn/synthetic/profile/Store' + str(i) + '\n' for i in range(20))
diagnostic = refused([many] * 20, 'Native state still has open writers; recovery held.', 'descriptor-writer')
assert diagnostic['descriptorCount'] == 20 and diagnostic['descriptors'].endswith('; +12 more') and len(diagnostic['descriptors']) <= 1024
assert all(isinstance(value, (str, int)) for value in diagnostic.values())
# Malformed output and failed inspection are not transient and are never retried.
for output in ('p12\nc\nf3\nax\nc-late\n', 'pnot-a-pid\n', 'unparsed'):
    observe([output])
    try: prove_quiescence(expected)
    except QuiescenceError: raise AssertionError('Malformed output was treated as a transient descriptor')
    except RuntimeError as error: assert str(error) == 'Native file-writer output was invalid.'
    else: raise AssertionError('Malformed output was accepted')
    assert len(calls) == 1 and waits == []
`;
    await runPython(`${nativeFunctions}\n${scenario}`, [], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 10000,
    });
  });

  it("awaits only exact kernel-lineage helpers of stopped app processes and never signals them", async () => {
    const nativeFunctions = jonesNativeHelperSource.split(
      "\nparser = argparse.ArgumentParser()",
    )[0];
    const scenario = String.raw`
def identity(pid, executable): return {'pid': pid, 'startSec': 1000 + pid, 'startUsec': 7, 'executable': executable}
main = identity(100, '/Applications/Jones Code.app/Contents/MacOS/Jones Code')
backend = identity(110, main['executable'])
gpu = identity(101, '/Applications/Jones Code.app/Contents/Frameworks/Jones Code Helper (GPU).app/Contents/MacOS/Jones Code Helper (GPU)')
network = identity(102, '/Applications/Jones Code.app/Contents/Frameworks/Jones Code Helper.app/Contents/MacOS/Jones Code Helper')
renderer = identity(103, '/Applications/Jones Code.app/Contents/Frameworks/Jones Code Helper (Renderer).app/Contents/MacOS/Jones Code Helper (Renderer)')
stranger = identity(104, '/usr/bin/unrelated')
children = {100: [101, 102, 104, os.getpid()], 101: [103], 102: [], 103: [], 110: []}
# 104 was listed as a child but its own kernel parent is launchd: lineage changed, so it is ignored.
parents = {101: 100, 102: 100, 103: 101, 104: 1}
processes = {proof['pid']: proof for proof in (main, backend, gpu, network, renderer, stranger)}
running, polls, signals, listed = set(), {}, [], []
clock = [0.0]
time.monotonic = lambda: clock[0]
time.sleep = lambda delay: clock.__setitem__(0, clock[0] + delay)
def kernel_child_pids(pid):
    listed.append(pid)
    return children[pid]
def kernel_process_sample(pid):
    if pid not in running: raise KernelProcessError('process-exited', 'proc_pidinfo')
    return processes[pid], parents[pid]
def kernel_process_identity(pid):
    if pid not in running: raise KernelProcessError('process-exited', 'proc_pidinfo')
    polls[pid] = polls.get(pid, 0) + 1
    if pid == 102 and polls[pid] > 3: running.discard(pid)  # the network helper exits a little later
    return processes[pid]
def kill(pid, sig):
    signals.append((pid, sig))
    running.discard(pid)
    if pid == 100: running.discard(101); running.discard(103)
os.kill = kill
running.update((100, 101, 102, 103, 104, 110))
stop_exact([main, backend])
assert signals == [(100, signal.SIGTERM), (110, signal.SIGTERM)], signals
assert 102 not in running and 104 in running, 'Waited on an outsider or returned before the exiting helper'
assert listed == [100, 102, 101, 103, 110], listed
assert clock[0] < HELPER_EXIT_SECONDS
# A helper that outlives the bounded wait is left to quiescence; it is never signaled.
running.clear(); signals.clear(); polls.clear(); clock[0] = 0.0
running.update((100, 101, 103))
os.kill = lambda pid, sig: (signals.append((pid, sig)), running.discard(pid))
stop_exact([main])
assert signals == [(100, signal.SIGTERM)] and 101 in running and 103 in running
assert HELPER_EXIT_SECONDS <= clock[0] <= HELPER_EXIT_SECONDS + 0.2
# Inspection gaps grant nothing: the helper list is empty and only owned proofs are stopped.
def unavailable(pid): raise KernelProcessError('unsupported-platform', 'libSystem')
kernel_child_pids = unavailable
running.clear(); signals.clear(); clock[0] = 0.0
running.update((100, 101))
stop_exact([main])
assert signals == [(100, signal.SIGTERM)] and clock[0] == 0.0
# Legacy proofs have no kernel lineage; no child listing is attempted.
listed.clear(); kernel_child_pids = lambda pid: listed.append(pid) or []
assert owned_helper_processes({'pid': 100, 'identity': 'legacy'}) == [] and listed == []
`;
    await runPython(`${nativeFunctions}\n${scenario}`, [], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 10000,
    });
  });

  it("checks normal native launch identity from bounded plist and ASAR metadata", async () => {
    const f = await fixture();
    try {
      const nativeFunctions = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      )[0];
      const scenario = String.raw`
root = pathlib.Path(sys.argv[1])
app = root / 'Jones.app'
(app / 'Contents/MacOS').mkdir(parents=True)
(app / 'Contents/Resources').mkdir()
active = {'appPath': str(app), 'executablePath': str(app / 'Contents/MacOS/Jones'),
    'version': 'preview-version', 'bundleIdentifier': 'com.jones.code', 'sourceSha': 'a' * 40, 'sourceTree': 'b' * 40}
with open(app / 'Contents/Info.plist', 'wb') as stream:
    plistlib.dump({'CFBundleIdentifier': active['bundleIdentifier'], 'CFBundleExecutable': 'Jones',
        'CFBundleShortVersionString': active['version']}, stream)
metadata = {'version': active['version'], 'jonesSource': {'repository': 'Jones-Systems/Jones-Code',
    'sha': active['sourceSha'], 'tree': active['sourceTree']}}
payload = json.dumps(metadata).encode()
header = json.dumps({'files': {'package.json': {'offset': '0', 'size': len(payload)}}}).encode()
(app / 'Contents/Resources/app.asar').write_bytes(struct.pack('<IIII', 4, len(header) + 8, len(header) + 4, len(header)) + header + payload)
def forbidden(*args): raise RuntimeError('Normal launches must not hash the bundle')
app_digest = forbidden
digest = forbidden
assert bundle_identity(active) == 'com.jones.code'
for key, bad in (('sourceSha', 'c' * 40), ('sourceTree', 'd' * 40), ('version', 'wrong-version'), ('bundleIdentifier', 'wrong.bundle')):
    try: bundle_identity(dict(active, **{key: bad}))
    except RuntimeError: pass
    else: raise AssertionError('A changed bundle identity was accepted')
`;
      await runPython(`${nativeFunctions}\n${scenario}`, [f.directory], {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        timeout: 10000,
      });
    } finally {
      await f.cleanup();
    }
  });

  it("has valid standalone Python syntax", async () => {
    expect(
      await execFileAsync(
        "python3",
        ["-c", "import sys; compile(sys.stdin.read(), '<jones-native-helper>', 'exec')"],
        {
          input: jonesNativeHelperSource,
          encoding: "utf8",
          maxBuffer: 1024 * 1024,
          timeout: 10000,
        },
      ),
    ).toBe("");
  });

  it.each([false, true])(
    "retains advanced SQLite and restores exact settings (legacy profile: %s)",
    async (legacy) => {
      const f = await fixture();
      try {
        const nativeFunctions = jonesNativeHelperSource.split(
          "\nparser = argparse.ArgumentParser()",
        )[0];
        const scenario = String.raw`
root = pathlib.Path(sys.argv[1])
home, profile = root / 'userdata', root / 'profile'
home.mkdir(); profile.mkdir()
database = home / 'state.sqlite'
with sqlite3.connect(database) as db:
    db.execute('CREATE TABLE identity (value TEXT)')
    db.execute("INSERT INTO identity VALUES ('previous-native-state')")
(home / 'settings.json').write_text('previous-settings')
(profile / 'opaque-profile').write_text('same-host-profile')
expected = {'databasePath': str(database), 'profile': str(profile), 'appPath': 'previous.app', 'environmentId': 'original-environment'}
pair = root / 'previous-pair'
pair_state(expected, pair)
legacy = sys.argv[2] == 'true'
if legacy:
    clone_tree(profile, pair / 'profile', profile=True)
    marker = read(pair / 'pair.json'); del marker['stateScope']; del marker['files']
    durable(pair / 'pair.json', marker)
else:
    assert read(pair / 'pair.json')['files'] == {'': True, '-wal': False, '-shm': False}
    assert not (pair / 'profile').exists()
with sqlite3.connect(database) as db:
    db.execute("UPDATE identity SET value='advanced-state'")
(home / 'settings.json').write_text('candidate-startup-settings')
(home / 'client-settings.json').write_text('new-setting-created-by-startup')
(profile / 'opaque-profile').write_text('advanced-profile')
prove_quiescence = lambda expected: None
native_authority_transition = lambda active, candidate, operation, guard=None: {'kind': 'absent'}
restore_pair(expected, pair, root / 'advanced-state', expected)
with sqlite3.connect(database) as db:
    assert db.execute('SELECT value FROM identity').fetchone()[0] == 'previous-native-state'
with sqlite3.connect(root / 'advanced-state' / 'state.sqlite') as db:
    assert db.execute('SELECT value FROM identity').fetchone()[0] == 'advanced-state'
assert (home / 'settings.json').read_text() == 'previous-settings'
assert not (home / 'client-settings.json').exists()
assert (root / 'advanced-state' / 'client-settings.json').read_text() == 'new-setting-created-by-startup'
assert (profile / 'opaque-profile').read_text() == ('same-host-profile' if legacy else 'advanced-profile')
assert (root / 'advanced-state' / 'profile').exists() == legacy
if legacy: assert (root / 'advanced-state' / 'profile' / 'opaque-profile').read_text() == 'advanced-profile'
assert (pair / 'state.sqlite').exists() == legacy
`;
        await runPython(`${nativeFunctions}\n${scenario}`, [f.directory, String(legacy)], {
          encoding: "utf8",
          maxBuffer: 1024 * 1024,
          timeout: 10000,
        });
      } finally {
        await f.cleanup();
      }
    },
  );

  it.each(["inventory", "device", "rename-order"])(
    "validates the new recovery pair before mutation and preserves two rename phases: %s",
    async (fault) => {
      const f = await fixture();
      try {
        const definitions = jonesNativeHelperSource.split(
          "\nparser = argparse.ArgumentParser()",
        )[0];
        const scenario = String.raw`
root = pathlib.Path(sys.argv[1])
state, profile, tx = root / 'state', root / 'profile', root / 'transaction'
for path in (state, profile, tx): path.mkdir()
database = state / 'state.sqlite'
for suffix in ('', '-wal', '-shm'): pathlib.Path(str(database) + suffix).write_bytes(('old' + suffix).encode())
(state / 'settings.json').write_bytes(b'old-settings')
(profile / 'opaque').write_bytes(b'profile')
expected = {'databasePath': str(database), 'profile': str(profile)}
pair, advanced = tx / 'previous-pair', tx / 'advanced-state'
pair_state(expected, pair)
for suffix in ('', '-wal', '-shm'): pathlib.Path(str(database) + suffix).write_bytes(('new' + suffix).encode())
(state / 'settings.json').write_bytes(b'new-settings')
before = {str(path): path.read_bytes() for path in state.iterdir()}
mode = sys.argv[2]
if mode == 'inventory': (pair / 'state.sqlite-wal').unlink()
if mode == 'device':
    original = pathlib.Path.lstat
    def changed_device(path, *args, **kwargs):
        info = original(path, *args, **kwargs)
        if path == pair / 'state.sqlite':
            fields = list(info); fields[2] += 1
            return os.stat_result(fields)
        return info
    pathlib.Path.lstat = changed_device
transitions, renamed = [], []
def transition(active, candidate, operation, guard=None):
    transitions.append(operation)
    return {'kind': 'absent'}
native_authority_transition = transition
prove_quiescence = lambda active: None
original_rename = os.rename
def observed_rename(source, target):
    assert (tx / 'advanced-state-authority-guard.json').exists()
    renamed.append((pathlib.Path(source), pathlib.Path(target)))
    return original_rename(source, target)
os.rename = observed_rename
try: restore_pair(expected, pair, advanced, {})
except RuntimeError:
    assert mode in ('inventory', 'device')
    assert not advanced.exists()
    assert transitions == [] and renamed == []
    assert {str(path): path.read_bytes() for path in state.iterdir()} == before
else:
    assert mode == 'rename-order'
    assert len(renamed) == 8
    assert all(source.parent == state and target.parent == advanced for source, target in renamed[:4])
    assert all(source.parent == pair and target.parent == state for source, target in renamed[4:])
    assert transitions == ['fence', 'advance']
    assert database.read_bytes() == b'old'
    assert (profile / 'opaque').read_bytes() == b'profile'
    assert not (advanced / 'profile').exists()
`;
        await runPython(definitions + "\n" + scenario, [f.directory, fault], {
          encoding: "utf8",
          timeout: 10000,
        });
      } finally {
        await f.cleanup();
      }
    },
  );

  it("uses the same app-layout digest in the native helper and staged receipt", async () => {
    const f = await fixture();
    try {
      const app = NodePath.join(f.directory, "Jones.app");
      await NodeFSP.mkdir(NodePath.join(app, "Contents", "Versions", "A"), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(app, "Contents", "Versions", "A", "payload-ü"),
        "native-data",
      );
      await NodeFSP.symlink("A", NodePath.join(app, "Contents", "Versions", "Current"));
      const nativeFunctions = jonesNativeHelperSource.split(
        "\nparser = argparse.ArgumentParser()",
      )[0];
      const digest = (
        await runPython(`${nativeFunctions}\nprint(app_digest(sys.argv[1]))`, [app], {
          encoding: "utf8",
          maxBuffer: 1024 * 1024,
          timeout: 10000,
        })
      ).trim();
      expect(await hashMacApp(app)).toBe(digest);
      await NodeFSP.symlink(f.directory, NodePath.join(app, "escape"));
      await expect(hashMacApp(app)).rejects.toThrow("escapes");
    } finally {
      await f.cleanup();
    }
  });
});

it.concurrent("settles pre-effect exit-wait failures without replacing native app or state", async () => {
  const f = await fixture();
  try {
    const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];
    const runtime = activationScenario.split("\nif fault in ('interrupted-trial'")[0];
    const scenario = String.raw`
stop_exact = actual_stop_exact
observations = 0
def inspection(pid, deadline=None):
    global observations
    assert pid == 123
    observations += 1
    if observations == 1: return 'owned-native-process'
    if observations == 2: raise RuntimeError('Synthetic exit-wait inspection failure /private/fixture')
    return None
process_identity = inspection
os.kill = lambda pid, sig: events.append('synthetic-stop')
activate(tx / 'intent.json')
journal = read(tx / 'journal.json')
assert journal['phase'] == 'rolled-back', journal
assert journal['preEffect']['phase'] == 'preparing'
assert journal['preEffect']['step'] == 'stop-processes'
assert journal['preEffect']['relaunch'] == 'started'
assert observations >= 3 and events.count('restart-previous') == 1
assert 'pair' not in events and 'candidate-launch' not in events
assert not (tx / 'previous-pair' / 'pair.json').exists()
assert all(not pathlib.Path(reserve['path']).exists() for reserve in journal['recoveryReserves'])
assert read(manifest_path) == expected
assert previous_app.joinpath('Contents/MacOS/Jones').read_text() == 'previous-executable'
assert (home / 'settings.json').read_text() == '{"fixture":"previous-settings"}'
assert (profile / 'opaque').read_text() == 'same-host-profile'
assert '/private/' not in json.dumps(journal['preEffect'])
assert len(json.dumps(journal['preEffect'].get('diagnostics', {})).encode()) <= 1024
print(json.dumps({'phase': journal['phase'], 'preEffect': journal['preEffect']}))
`;
    await runPython(
      definitions + "\nactual_stop_exact = stop_exact\n" + runtime + "\n" + scenario,
      [f.directory, "success"],
      { encoding: "utf8", timeout: 10000 },
    );
  } finally {
    await f.cleanup();
  }
});

it.concurrent.each([
  "storage-refused",
  "reserve-denied",
  "bundle-error",
  "snapshot-failed",
  "alive",
  "identity-unknown",
  "pair-present",
  "manifest-changed",
])("keeps pre-effect recovery bounded and conservative for %s", async (mode) => {
  const f = await fixture();
  try {
    const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];
    const runtime = activationScenario.split("\nif fault in ('interrupted-trial'")[0];
    const scenario = String.raw`
mode = sys.argv[3]
clock = [0.0]
if mode == 'alive':
    time.monotonic = lambda: clock[0]
    time.sleep = lambda seconds: clock.__setitem__(0, clock[0] + seconds)
    def still_alive(pid, deadline=None):
        assert deadline <= 30
        return 'owned-native-process'
    process_identity = still_alive
if mode == 'identity-unknown':
    def unknown_identity(pid, deadline=None): raise OSError('Synthetic unavailable identity /private/fixture')
    process_identity = unknown_identity
if mode in ('bundle-error', 'alive', 'identity-unknown'):
    def failed_bundle(*args): raise PermissionError('Synthetic copy failure /private/fixture')
    prepare_bundle = failed_bundle
if mode in ('pair-present', 'manifest-changed'):
    def failed_pair(*args):
        if mode == 'pair-present': seed_record(tx / 'previous-pair' / 'pair.json', {'unknown': True}, True)
        else: seed_record(manifest_path, dict(expected, generation='foreign'))
        raise RuntimeError('Synthetic incomplete state evidence')
    pair_state = failed_pair
activate(tx / 'intent.json')
journal = read(tx / 'journal.json')
if mode in ('pair-present', 'manifest-changed'):
    assert journal['phase'] == 'blocked' and journal['phaseBeforeBlock'] == 'quiescent', journal
    assert 'preEffect' not in journal and 'restart-previous' not in events
else:
    assert journal['phase'] == 'rolled-back' and journal['preEffect']['reason'] == 'preparation-failed', journal
    skipped = mode in ('alive', 'identity-unknown')
    assert journal['preEffect']['relaunch'] == ('skipped' if skipped else 'started')
    assert events.count('restart-previous') == (0 if skipped else 1)
    assert not (tx / 'previous-pair' / 'pair.json').exists()
    assert all(not pathlib.Path(reserve['path']).exists() for reserve in journal.get('recoveryReserves', []))
    assert read(manifest_path) == expected
    assert len(json.dumps(journal['preEffect']['diagnostics']).encode()) <= 1024
    assert '/private/' not in json.dumps(journal['preEffect'])
assert clock[0] <= 30
assert 'candidate-launch' not in events
assert previous_app.joinpath('Contents/MacOS/Jones').read_text() == 'previous-executable'
assert (home / 'settings.json').read_text() == '{"fixture":"previous-settings"}'
assert (profile / 'opaque').read_text() == 'same-host-profile'
`;
    await runPython(definitions + "\n" + runtime + "\n" + scenario, [f.directory, mode, mode], {
      encoding: "utf8",
      timeout: 10000,
    });
  } finally {
    await f.cleanup();
  }
});

it.concurrent.each([
  "intent",
  "preparing",
  "quiescent",
  "intent-only",
  "blocked",
  "trial",
  "pair",
  "previous",
  "manifest",
  "cold",
  "trial-descriptor",
  "unknown-record",
  "runtime-bundle-binding",
  "legacy-bundle-binding",
  "runtime-previous",
  "rollback-root-link",
  "rollback-path-unreadable",
  "intent-mismatch",
  "journal-mismatch",
  "manifest-race",
  "journal-race",
  "publication-unknown",
  "busy",
])("settles only proved interrupted activations through the real command for %s", async (mode) => {
  const f = await fixture();
  try {
    const [definitions, parser] = jonesNativeHelperSource.split(
      "\nparser = argparse.ArgumentParser()",
    );
    const setup = activationScenario.split("\nevents = []")[0];
    const scenario = String.raw`
import contextlib, io
mode = sys.argv[3]
phase = mode if mode in ('intent', 'preparing', 'quiescent', 'blocked', 'trial') else 'preparing'
journal = {'intent': intent, 'phase': phase}
legacy_previous = previous_app.with_name(previous_app.name + '.jones-previous-' + expected['generation'])
if mode == 'runtime-bundle-binding': journal['previousBundle'] = str(runtime_previous)
if mode == 'legacy-bundle-binding': journal['previousBundle'] = str(legacy_previous)
if mode == 'cold': intent['kind'] = 'cold-first-transition'
if mode == 'intent-mismatch': intent['transactionId'] = '0' * 64
seed_record(tx / 'intent.json', intent)
if mode != 'intent-only':
    if mode == 'journal-mismatch': journal['intent'] = dict(intent, listener='changed')
    seed_record(tx / 'journal.json', journal, True)
(tx / 'recovery-reserve.bin').write_text('retained-reserve')
if mode == 'pair': seed_record(tx / 'previous-pair' / 'pair.json', {'unknown': True}, True)
if mode == 'previous': legacy_previous.mkdir()
if mode == 'runtime-previous':
    rollback_root.mkdir(mode=0o700)
    runtime_previous.parent.mkdir(mode=0o700)
    runtime_previous.mkdir()
if mode == 'rollback-root-link': rollback_root.symlink_to(root / 'missing-rollback-root')
if mode == 'rollback-path-unreadable':
    native_lstat = pathlib.Path.lstat
    def inaccessible(path):
        if path == runtime_previous: raise PermissionError('Synthetic unreadable rollback slot')
        return native_lstat(path)
    pathlib.Path.lstat = inaccessible
if mode == 'manifest': seed_record(manifest_path, dict(expected, generation='changed'))
if mode == 'trial-descriptor': seed_record(tx / 'trial-descriptor.json', {'unknown': True}, True)
if mode == 'unknown-record': (tx / 'unknown').write_text('retained')
before = (tx / 'journal.json').read_bytes() if (tx / 'journal.json').exists() else None
before_intent = (tx / 'intent.json').read_bytes()
native_bounded = bounded_native_json
manifest_reads = journal_reads = 0
def racing_read(path, limit=1024*1024):
    global manifest_reads, journal_reads
    if pathlib.Path(path) == manifest_path:
        manifest_reads += 1
        if mode == 'manifest-race' and manifest_reads == 2:
            native_durable(manifest_path, dict(expected, generation='raced'))
    if pathlib.Path(path) == tx / 'journal.json':
        journal_reads += 1
        if mode == 'journal-race' and journal_reads == 2:
            native_durable(tx / 'journal.json', dict(journal, phase='trial'))
    return native_bounded(path, limit)
bounded_native_json = racing_read
publication_count = [0]
native_durable = durable
def publish(path, value, exclusive=False):
    if pathlib.Path(path) == tx / 'journal.json':
        publication_count[0] += 1
        native_durable(path, value, exclusive)
        if mode == 'publication-unknown': raise OSError('Synthetic lost publication acknowledgement')
    else: raise AssertionError('Settlement wrote outside its journal')
durable = publish
held_activation_lock = None
if mode == 'busy':
    lock_path = manifest_path.with_name('jones-activation.lock')
    lock_path.write_text('jones-activation-lock-v1\n')
    held_activation_lock = open(lock_path, 'r+')
    fcntl.flock(held_activation_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
sys.platform = 'darwin'
sys.argv = ['helper', '--manifest', str(manifest_path), '--settle-interrupted-activation', transaction_id]
output = io.StringIO()
try:
    with contextlib.redirect_stdout(output):
        try: exec(PARSER_SOURCE)
        except SystemExit as exited: assert exited.code == 0
finally:
    if held_activation_lock is not None: held_activation_lock.close()
result = json.loads(output.getvalue())
assert type(result['protocol']) is int and result['protocol'] == 1
assert set(result) <= {'protocol', 'status', 'reason'}
if mode in ('intent', 'preparing', 'quiescent', 'intent-only', 'runtime-bundle-binding', 'legacy-bundle-binding'):
    assert result == {'protocol': 1, 'status': 'settled'}, result
    terminal = read(tx / 'journal.json')
    assert terminal['phase'] == 'rolled-back' and terminal['intent'] == intent
    assert terminal['legacySettlement']['basis'] == ('unstarted-activation' if mode == 'intent-only' else 'interrupted-preparation')
    assert terminal['legacySettlement']['settledBy'] == 'startup'
    assert publication_count[0] == 1
elif mode == 'publication-unknown':
    assert result == {'protocol': 1, 'status': 'uncertain'}, result
    assert read(tx / 'journal.json')['phase'] == 'rolled-back' and publication_count[0] == 1
else:
    assert result['status'] == 'refused' and publication_count[0] == 0, result
    if mode == 'busy': assert result['reason'] == 'activation-running'
    if mode == 'manifest-race': assert result['reason'] == 'manifest-changed'
    if mode == 'journal-race': assert result['reason'] == 'unknown-state'
    if mode != 'journal-race': assert (tx / 'journal.json').read_bytes() == before
assert (tx / 'intent.json').read_bytes() == before_intent
assert (tx / 'recovery-reserve.bin').read_text() == 'retained-reserve'
assert previous_app.joinpath('Contents/MacOS/Jones').read_text() == 'previous-executable'
assert (home / 'settings.json').read_text() == '{"fixture":"previous-settings"}'
assert (profile / 'opaque').read_text() == 'same-host-profile'
`;
    await runPython(
      definitions +
        "\n" +
        setup +
        "\nPARSER_SOURCE = " +
        JSON.stringify("parser = argparse.ArgumentParser()" + parser) +
        "\n" +
        scenario,
      [f.directory, "success", mode],
      { encoding: "utf8", timeout: 10000 },
    );
  } finally {
    await f.cleanup();
  }
});

const kernelLibprocFixture = String.raw`
import ctypes, errno, contextlib, io
from unittest.mock import patch
class NativeCall:
    def __init__(self, invoke): self.invoke = invoke
    def __call__(self, *args):
        assert self.restype is ctypes.c_int
        assert self.argtypes is not None
        assert ctypes.get_errno() == 0
        return self.invoke(*args)
class LibprocFixture:
    def __init__(self, fault='live'):
        self.fault, self.calls, self.samples = fault, [], 0
        self.proc_pidinfo = NativeCall(self.bsd)
        self.proc_pidpath = NativeCall(self.path)
    def bsd(self, pid, flavor, arg, target, size):
        self.calls.append('proc_pidinfo'); self.samples += 1
        assert (pid, flavor, arg, size) == (4321, 3, 0, 136)
        assert self.proc_pidinfo.argtypes == [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
        if self.fault in ('bsd-esrch', 'bsd-eperm', 'bsd-io', 'bsd-zero'):
            ctypes.set_errno({'bsd-esrch':errno.ESRCH, 'bsd-eperm':errno.EPERM, 'bsd-io':errno.EIO, 'bsd-zero':0}[self.fault]); return 0
        raw = bytearray(136)
        # Independent header offsets, deliberately not derived from the ctypes type.
        struct.pack_into('=I', raw, 4, 5 if self.fault == 'zombie' else 2)
        struct.pack_into('=I', raw, 12, 99 if self.fault == 'wrong-pid' else pid)
        struct.pack_into('=I', raw, 16, 3210)
        struct.pack_into('=I', raw, 20, 501)
        struct.pack_into('=Q', raw, 120, 1234567890 + (1 if self.fault == 'birth-race' and self.samples == 2 else 0))
        struct.pack_into('=Q', raw, 128, 1000000 if self.fault == 'bad-usec' else 654321)
        ctypes.memmove(target, bytes(raw), len(raw))
        return 135 if self.fault == 'short-bsd' else 136
    def path(self, pid, target, size):
        self.calls.append('proc_pidpath')
        assert pid == 4321 and size == 4096
        assert self.proc_pidpath.argtypes == [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
        if self.fault in ('path-esrch', 'path-eperm'):
            ctypes.set_errno(errno.ESRCH if self.fault == 'path-esrch' else errno.EPERM); return 0
        raw = b'/Applications/Jones Code.app/Contents/MacOS/Jones'
        if self.fault == 'relative': raw = b'relative/Jones'
        if self.fault == 'utf8': raw = b'/bad-\xff'
        if self.fault == 'empty': return 0
        if self.fault == 'truncated': raw = b'/' + b'x' * 4095
        if self.fault == 'exec-race' and self.calls.count('proc_pidpath') == 2: raw = b'/replacement'
        ctypes.memmove(target, raw + (b'\0' if len(raw) < size else b''), min(size, len(raw) + 1))
        return len(raw) + (1 if self.fault == 'wrong-path-size' else 0)
def library(fault='live'):
    value = LibprocFixture(fault)
    def load(name, **kwargs):
        assert name == '/usr/lib/libSystem.B.dylib' and kwargs == {'use_errno': True}
        return value
    return value, load
`;

function kernelScenario(body: string): string {
  return `${jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0]}\n${kernelLibprocFixture}\n${body}`;
}

function kernelCliHarness(): string {
  return kernelScenario(String.raw`
parser_source = ${JSON.stringify(jonesNativeHelperSource.slice(jonesNativeHelperSource.indexOf("\nparser = argparse.ArgumentParser()")))}
def invoke(argv, fault='live', platform='darwin'):
    lib, load = library(fault)
    out, err = io.StringIO(), io.StringIO()
    def forbidden(*a, **kw): raise AssertionError('identity CLI crossed its read-only boundary')
    with patch.object(sys, 'argv', ['helper.py'] + argv), patch.object(sys, 'platform', platform), patch.object(ctypes, 'CDLL', load), patch.object(pathlib.Path, 'resolve', forbidden), patch.object(os, 'open', forbidden), patch.object(subprocess, 'run', forbidden), patch.object(os, 'kill', forbidden), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try: exec(parser_source, globals().copy()); code = 0
        except SystemExit as e: code = e.code
    return code, out.getvalue(), err.getvalue(), lib.calls
`);
}

describe("kernel process identity prerequisite", { concurrent: true }, () => {
  it("emits the closed read-only identity CLI without a manifest", async () => {
    const result = await runPython(
      `${kernelCliHarness()}\ncode, out, err, calls = invoke(['--process-identity', '4321'])\nassert code == 0, (code, err)\nassert not err\nassert out.endswith('\\n') and out.count('\\n') == 1\nassert json.loads(out) == {'pid':4321,'startSec':1234567890,'startUsec':654321,'executable':'/Applications/Jones Code.app/Contents/MacOS/Jones'}\nassert calls == ['proc_pidinfo','proc_pidpath','proc_pidinfo','proc_pidpath']\nprint('closed-kernel-identity')`,
      [],
      { encoding: "utf8", timeout: 10000 },
    );
    expect(result.trim()).toBe("closed-kernel-identity");
  });

  it("decodes the complete ABI and refuses errors, malformed buffers and races", async () => {
    const result = await runPython(
      kernelScenario(String.raw`
for fault, error, call, number in [
    ('bsd-esrch','process-exited','proc_pidinfo',errno.ESRCH),
    ('zombie','process-exited','proc_pidinfo',None),
    ('bsd-eperm','process-inspection-failed','proc_pidinfo',errno.EPERM),
    ('bsd-io','process-inspection-failed','proc_pidinfo',errno.EIO),
    ('bsd-zero','process-inspection-failed','proc_pidinfo',None),
    ('short-bsd','process-inspection-failed','proc_pidinfo',None),
    ('wrong-pid','process-inspection-failed','proc_pidinfo',None),
    ('bad-usec','process-inspection-failed','proc_pidinfo',None),
    ('path-esrch','process-exited','proc_pidpath',errno.ESRCH),
    ('path-eperm','process-inspection-failed','proc_pidpath',errno.EPERM),
    ('relative','process-inspection-failed','proc_pidpath',None),
    ('utf8','process-inspection-failed','proc_pidpath',None),
    ('empty','process-inspection-failed','proc_pidpath',None),
    ('truncated','process-inspection-failed','proc_pidpath',None),
    ('wrong-path-size','process-inspection-failed','proc_pidpath',None),
    ('birth-race','process-inspection-failed','proc_pidinfo',None),
    ('exec-race','process-inspection-failed','proc_pidpath',None),
]:
    lib, load = library(fault)
    with patch.object(sys, 'platform', 'darwin'), patch.object(ctypes, 'CDLL', load):
        try: kernel_process_identity(4321)
        except KernelProcessError as e: assert e.diagnostic == {'error':error,'call':call,'errno':number}, (fault, e.diagnostic)
        else: raise AssertionError(fault)
    assert len(lib.calls) <= 4
for pid in [True, False, 0, -1, 2147483648, '4321', 1.0, None]:
    with patch.object(ctypes, 'CDLL', side_effect=AssertionError('invalid pid loaded a library')):
        try: kernel_process_identity(pid)
        except KernelProcessError: pass
        else: raise AssertionError(pid)
native_sizeof = ctypes.sizeof
def invalid_process_layout(value):
    # ctypes itself uses sizeof while creating fields; only corrupt the completed ABI check.
    return 128 if isinstance(value, type) and value.__name__ == 'ProcBsdinfo' else native_sizeof(value)
with patch.object(sys, 'platform', 'darwin'), patch.object(ctypes, 'sizeof', side_effect=invalid_process_layout), patch.object(ctypes, 'CDLL', side_effect=AssertionError('invalid ABI loaded a library')):
    try: kernel_process_identity(4321)
    except KernelProcessError as e: assert e.diagnostic['call'] == 'proc_bsdinfo-layout'
    else: raise AssertionError('invalid ABI accepted')
print('kernel-errors-and-races')
`),
      [],
      { encoding: "utf8", timeout: 10000 },
    );
    expect(result.trim()).toBe("kernel-errors-and-races");
  });

  it("rejects mixed and invalid CLI input before library or state access", async () => {
    const result = await runPython(
      `${kernelCliHarness()}\n` +
        String.raw`
for argv in [
    ['--manifest','/unread','--launch','--migration-seconds','1'],
    ['--manifest','/unread','--activate','plan','--migration-seconds','1','--extended-migration'],
    ['--manifest','/unread','--activate','plan','--migration-seconds','1','--migration-seconds','2'],
    *[['--manifest','/unread','--activate','plan','--migration-seconds',value] for value in ('0','-1','1801','1.5','+1','１２','1_0','')],
    ['--manifest','/unread','--launch','--extended-migration'],
    ['--manifest','/unread','--manual-install','plan','--extended-migration'],
    ['--manifest','/unread','--claim-activation','request','--extended-migration'],
    ['--manifest','/unread','--settle-interrupted-activation','x','--extended-migration'],
    ['--process-identity','4321','--extended-migration'],
    ['--process-identity','0'], ['--process-identity','-1'], ['--process-identity','2147483648'],
    ['--process-identity','1.0'], ['--process-identity','+1'], ['--process-identity','１２'],
    ['--process-identity','4321','--manifest','/unread'], ['--process-identity','4321','--launch'],
    ['--process-identity','4321','--withdrawable'], ['--process-identity','4321','--quiescent'],
    ['--process-identity','4321','--transaction','x'], ['--process-identity','4321','--claim-sha256',''],
    ['--process-identity','4321','--staged-handle','x'], ['--process-identity','4321','--selection','x'],
    ['--process-identity','4321','--selection-sha256','x'], ['--process-identity','4321','--plan-sha256','x'],
    ['--process-identity','4321','--require-clone'], ['--process-identity','4321','--','extra'],
    ['--launch'], ['--activate','/unread'], ['--settle-interrupted-activation','x'],
]:
    code, out, err, calls = invoke(argv)
    assert code == 2 and not out and err and not calls, (argv, code, out, err, calls)
for fault, platform, error in [('bsd-eperm','darwin','process-inspection-failed'), ('bsd-esrch','darwin','process-exited'), ('live','linux','unsupported-platform')]:
    code, out, err, calls = invoke(['--process-identity','4321'], fault, platform)
    assert code == 1 and not out and len(err.encode()) <= 1024
    diagnostic = json.loads(err)
    assert set(diagnostic) == {'error','call','errno'} and diagnostic['error'] == error
    if platform != 'darwin': assert not calls
print('kernel-cli-refusals')
`,
      [],
      { encoding: "utf8", timeout: 10000 },
    );
    expect(result.trim()).toBe("kernel-cli-refusals");
  });

  it.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
    "reads an owned Darwin child through live, zombie and reaped states (libproc requires macOS)",
    async () => {
      const result = await runPython(
        `${jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0]}\n` +
          String.raw`
# Framework Python's launcher can differ from its loaded Mach-O image.
# The owned child reports dyld's image independently of the libproc helper.
child_source = '''
import ctypes, json, os, sys
image_path = ctypes.CDLL(None)._NSGetExecutablePath
image_path.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
image_path.restype = ctypes.c_int
size = ctypes.c_uint32(4096)
image = ctypes.create_string_buffer(size.value)
result = image_path(image, ctypes.byref(size))
if result == -1:
    assert 4096 < size.value <= 1048576, size.value
    image = ctypes.create_string_buffer(size.value)
    result = image_path(image, ctypes.byref(size))
assert result == 0 and image.value, result
print(json.dumps({'pid': os.getpid(), 'executable': os.path.realpath(os.fsdecode(image.value))}), flush=True)
sys.stdin.buffer.read(1)
'''
child = subprocess.Popen([sys.executable, '-c', child_source], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
try:
    ready = json.loads(child.stdout.readline())
    assert set(ready) == {'pid', 'executable'} and ready['pid'] == child.pid, ready
    expected_executable = ready['executable']
    assert os.path.isabs(expected_executable) and os.path.isfile(expected_executable), ready
    proof = kernel_process_identity(child.pid)
    assert proof['pid'] == child.pid and proof['startSec'] > 0 and 0 <= proof['startUsec'] < 1000000
    assert os.path.isabs(proof['executable']) and os.path.samefile(proof['executable'], expected_executable), {'launcherExecutable': sys.executable, 'expectedImage': expected_executable, 'observedExecutable': proof['executable'], 'observedResolved': os.path.realpath(proof['executable'])}
    assert kernel_process_identity(child.pid) == proof
    child.stdin.close()
    deadline = time.monotonic() + 3
    while True:
        try: kernel_process_identity(child.pid)
        except KernelProcessError as e:
            assert e.diagnostic['error'] == 'process-exited'; break
        if time.monotonic() >= deadline: raise AssertionError('owned child did not become exited')
        time.sleep(0.01)
    assert child.wait(timeout=1) == 0
    try: kernel_process_identity(child.pid)
    except KernelProcessError as e: assert e.diagnostic['error'] == 'process-exited'
    else: raise AssertionError('reaped child remained live')
finally:
    if child.stdin and not child.stdin.closed: child.stdin.close()
    if child.poll() is None: child.kill()
    child.wait(timeout=1)
    child.stdout.close()
print('darwin-owned-child')
`,
        [],
        { encoding: "utf8", timeout: 10000 },
      );
      expect(result.trim()).toBe("darwin-owned-child");
    },
  );
});

it.concurrent("retains original kernel proofs when checking exited or replaced writers", async () => {
  await runPython(
    kernelScenario(String.raw`
proof = {'pid':4321, 'startSec':1234567890, 'startUsec':654321, 'executable':'/Applications/Jones Code.app/Contents/MacOS/Jones'}
def forbidden(*args, **kwargs): raise AssertionError('kernel proof reached legacy inspection or signaling')
process_identity = process_start = forbidden
with patch('sys.platform', 'darwin'):
    lib, load = library()
    with patch('ctypes.CDLL', load): assert alive(proof)
    for field, replacement in [('startSec', 1), ('startUsec', 1), ('executable', '/replacement')]:
        changed = dict(proof, **{field:replacement})
        lib, load = library()
        with patch('ctypes.CDLL', load), patch.object(os, 'kill', forbidden):
            assert not alive(changed)
            assert process_exited(changed)
            stop_exact([changed])
    for fault in ['bsd-esrch', 'path-esrch', 'zombie']:
        lib, load = library(fault)
        with patch('ctypes.CDLL', load), patch.object(os, 'kill', forbidden):
            assert not alive(proof)
            assert process_exited(proof)
            stop_exact([proof])
    for fault in ['bsd-eperm', 'bsd-io', 'path-eperm', 'birth-race', 'exec-race']:
        lib, load = library(fault)
        with patch('ctypes.CDLL', load), patch.object(os, 'kill', forbidden):
            try: stop_exact([proof])
            except KernelProcessError as error: assert error.diagnostic['error'] == 'process-inspection-failed'
            else: raise AssertionError('inspection failure permitted signaling')
assert proof == {'pid':4321, 'startSec':1234567890, 'startUsec':654321, 'executable':'/Applications/Jones Code.app/Contents/MacOS/Jones'}
print('original-kernel-proof-preserved')
`),
    [],
    { encoding: "utf8", timeout: 10000 },
  );
});

it.concurrent("joins original kernel requesters to closed roles and proves the complete helper parentage", async () => {
  await runPython(
    kernelScenario(String.raw`
main = {'pid': 4321, 'startSec': 12, 'startUsec': 34, 'executable': '/Jones'}
backend = dict(main, pid=8765, executable='/node')
roles = [{'pid': 4321, 'role': 'main'}, {'pid': 8765, 'role': 'backend'}]
prepare = {'processes': [backend, main]}
originals = original_role_proofs(roles, prepare)
assert originals == [main, backend] and prepare['processes'] == [backend, main]
assert valid_process_proofs([main, backend]) and valid_process_proofs([{'pid': 1, 'identity': 'legacy'}])
assert not valid_process_proofs([main, {'pid': 1, 'identity': 'legacy'}])
for invalid in ([], roles + [roles[0]], [{'pid': True, 'role': 'main'}], [{'pid': 4321, 'role': 'backend'}], [dict(roles[0], extra=True)], [roles[0], backend]):
    assert not valid_process_roles(invalid), invalid
    try: original_role_proofs(invalid, prepare)
    except SelectionRefused: pass
    else: raise AssertionError('Invalid roles accepted')
for invalid in ([dict(main, pid=True)], [dict(main, startUsec=1000000)], [dict(main, startSec=-1)], [dict(main, executable='relative')], [dict(main, extra=1)], [main, main]):
    assert not valid_kernel_processes(invalid), invalid
os.getppid = lambda: 4321
seen = []
def sample(pid):
    seen.append(pid)
    return (main, 1) if pid == 4321 else (backend, 4321)
kernel_process_sample = sample
assert capture_activation_processes({'processes': roles}, originals) == originals
assert seen == [4321, 8765]
for fault in ('backend-exited', 'backend-reused', 'backend-parent', 'main-reused', 'main-exited', 'inspection'):
    def observation(pid):
        if pid == 4321:
            if fault == 'main-exited': raise KernelProcessError('process-exited', 'proc_pidinfo')
            return (dict(main, startUsec=35) if fault == 'main-reused' else main), 1
        if fault == 'backend-exited': raise KernelProcessError('process-exited', 'proc_pidinfo')
        if fault == 'inspection': raise KernelProcessError('process-inspection-failed', 'proc_pidpath', 1)
        return (dict(backend, executable='/replacement') if fault == 'backend-reused' else backend), (9 if fault == 'backend-parent' else 4321)
    kernel_process_sample = observation
    try: captured = capture_activation_processes({'processes': roles}, originals)
    except KernelProcessError: assert fault in ('backend-parent', 'main-reused', 'main-exited', 'inspection')
    else: assert fault in ('backend-exited', 'backend-reused') and captured == originals
os.getppid = lambda: 999
try: capture_activation_processes({'processes': roles}, originals)
except KernelProcessError as error: assert error.diagnostic['call'] == 'helper-parent'
else: raise AssertionError('Foreign helper parent accepted')
`),
    [],
    { encoding: "utf8", timeout: 10000 },
  );
});

it.concurrent.each(["parent", "main-reused", "inspection"])(
  "terminalizes kernel capture failure before storage or signals: %s",
  async (fault) => {
    const f = await fixture();
    try {
      const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];
      const setup = activationScenario.split("\nevents = []")[0];
      const scenario = String.raw`
mode = sys.argv[3]
originals = [{'pid': 123, 'startSec': 10, 'startUsec': 20, 'executable': '/Jones'}, {'pid': 124, 'startSec': 30, 'startUsec': 40, 'executable': '/node'}]
intent['processes'] = [{'pid': 123, 'role': 'main'}, {'pid': 124, 'role': 'backend'}]
seed_record(tx / 'intent.json', intent)
seed_record(tx / 'prepare-request.json', {'protocol': 1, 'transactionId': transaction_id, 'stagedHandle': staged['handle'], 'claimSha256': digest(tx / 'prepare-intent.json'), 'processes': originals}, True)
intent_raw = (tx / 'intent.json').read_bytes()
prepare_raw = (tx / 'prepare-request.json').read_bytes()
os.getppid = lambda: 123
def observe(pid):
    if mode == 'inspection': raise KernelProcessError('process-inspection-failed', 'proc_pidinfo', 1)
    if pid == 123: return dict(originals[0], startUsec=21) if mode == 'main-reused' else originals[0], 1
    return originals[1], 999
kernel_process_sample = observe
def forbidden(*args): raise AssertionError('Incomplete ownership reached native effect')
storage_preflight = stop_exact = os.kill = launch = forbidden
activate(tx / 'intent.json')
journal = read(tx / 'journal.json')
assert journal['phase'] == 'rolled-back' and journal['intent'] == intent
assert journal['preEffect']['step'] == 'stop-processes' and journal['preEffect']['relaunch'] == 'skipped'
assert journal['preEffect']['diagnostics']['error'] == 'process-inspection-failed'
assert journal['preEffect']['diagnostics']['call'] in ('backend-parent', 'main-identity', 'proc_pidinfo')
assert 'capturedProcesses' not in journal and not (tx / 'previous-pair').exists()
assert (tx / 'intent.json').read_bytes() == intent_raw and (tx / 'prepare-request.json').read_bytes() == prepare_raw
assert read(manifest_path) == expected
`;
      await runPython(
        definitions + "\n" + setup + "\n" + scenario,
        [f.directory, "success", fault],
        {
          encoding: "utf8",
          timeout: 10000,
        },
      );
    } finally {
      await f.cleanup();
    }
  },
);

it.concurrent("keeps role recovery joined to the original request bytes without recapturing historical PIDs", async () => {
  const f = await fixture();
  try {
    const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];
    const setup = activationScenario.split("\nevents = []")[0];
    const scenario = String.raw`
originals = [{'pid': 123, 'startSec': 10, 'startUsec': 20, 'executable': '/Jones'}]
intent['processes'] = [{'pid': 123, 'role': 'main'}]
(tx / 'intent.json').unlink()
seed_record(tx / 'activation-request.json', intent, True)
prepare = {'protocol': 1, 'transactionId': transaction_id, 'stagedHandle': staged['handle'], 'claimSha256': digest(tx / 'prepare-intent.json'), 'processes': originals}
seed_record(tx / 'prepare-request.json', prepare, True)
raw = (tx / 'prepare-request.json').read_bytes()
def forbidden(*args): raise AssertionError('Historical role was recaptured or signaled')
kernel_process_sample = process_identity = process_start = os.kill = forbidden
assert original_activation_proofs(intent, tx, claim) == originals
_, plan, records, evidence = preparation_context(expected, transaction_id, True)
assert records['prepare-request.json'][1] == raw and plan['records']['prepare-request.json'] == hashlib.sha256(raw).hexdigest()
assert records['activation-request.json'][0] == intent and evidence is None
for field, changed in [('claimSha256', '0' * 64), ('processes', [dict(originals[0], pid=999)]), ('processes', [{'pid': 123, 'identity': 'legacy'}])]:
    seed_record(tx / 'prepare-request.json', dict(prepare, **{field: changed}))
    try: original_activation_proofs(intent, tx, claim)
    except SelectionRefused: pass
    else: raise AssertionError('Role recovered without its original binding')
seed_record(tx / 'prepare-request.json', prepare)
for name in ('prepare-dispatched.json', 'continuation.json', 'activation-request.json'): (tx / name).unlink()
seen = []
def exited(pid):
    seen.append(pid)
    raise KernelProcessError('process-exited', 'proc_pidinfo')
kernel_process_identity = exited
_, plan, records, evidence = preparation_context(expected, transaction_id)
assert evidence == 'requester-exited' and seen == [123]
assert (tx / 'prepare-request.json').read_bytes() == raw
seed_record(tx / 'intent.json', intent, True)
seed_record(tx / 'journal.json', {'intent': intent, 'phase': 'preparing'}, True)
result = settle_interrupted_activation(transaction_id)
assert result == {'protocol': 1, 'status': 'settled'}, result
assert read(tx / 'journal.json')['intent'] == intent and seen == [123]
assert (tx / 'prepare-request.json').read_bytes() == raw
`;
    await runPython(definitions + "\n" + setup + "\n" + scenario, [f.directory, "success"], {
      encoding: "utf8",
      timeout: 10000,
    });
  } finally {
    await f.cleanup();
  }
});
