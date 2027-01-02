// oxlint-disable eslint/no-unsafe-finally -- Cleanup that cannot be proved complete deliberately fails the run from `finally`, even after an earlier result.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeReadline from "node:readline";
import { jonesNativeHelperSource } from "../../../apps/desktop/src/jones/updates/jonesNativeHelperSource.ts";
import {
  INSTALL_RETENTION_STATUS_FILE,
  recordInstallRetentionReport,
  runBoundedInstallRetention,
} from "../../../apps/desktop/src/jones/updates/installRetentionGc.ts";

const definitionsIndex = jonesNativeHelperSource.indexOf("\nparser = argparse.ArgumentParser()");
const definitions = jonesNativeHelperSource.slice(0, definitionsIndex);
const platformGuard =
  "\nif sys.platform != 'darwin': raise SystemExit('The Jones native helper requires macOS.')\n";
NodeAssert.strict.equal(jonesNativeHelperSource.split(platformGuard).length, 2);
const cliParserTail = jonesNativeHelperSource.slice(definitionsIndex).replace(platformGuard, "\n");

// Linux only. Precompile and execute the common helper definitions once, then
// multiplex concurrent scenarios in fresh isolated forks so monkey patches,
// process state and locks die with each test case without re-compiling Python.
const pythonWorkerSource = String.raw`
import json, os, select, selectors, signal, sys, traceback
from types import SimpleNamespace

stdin_buf = bytearray()
def read_line_raw():
    while True:
        nl = stdin_buf.find(b'\n')
        if nl != -1:
            line = bytes(stdin_buf[:nl])
            del stdin_buf[:nl + 1]
            return line.decode('utf8')
        chunk = os.read(0, 65536)
        if not chunk:
            return None
        stdin_buf.extend(chunk)

def close_extra_fds():
    try:
        fds = [int(name) for name in os.listdir('/proc/self/fd') if name.isdigit()]
        for fd in fds:
            if fd >= 3:
                try: os.close(fd)
                except OSError: pass
        return
    except OSError:
        pass
    os.closerange(3, 4096)

def kill_child_group(pid):
    try: os.killpg(pid, signal.SIGKILL)
    except OSError:
        try: os.kill(pid, signal.SIGKILL)
        except OSError: pass

def exit_code_for(exit_err):
    if type(exit_err.code) is int:
        return exit_err.code
    if exit_err.code is None:
        return 0
    print(exit_err.code, file=sys.stderr)
    return 1

header = json.loads(read_line_raw())
compiled = compile(header['definitions'], '<jones-native-helper>', 'exec')
compiled_cli = compile(header['cli'], '<jones-native-helper-cli>', 'exec')
base_scope = {'__name__': '__main__', '__file__': '<stdin>'}
exec(compiled, base_scope)
clean_cli_scope = dict(base_scope)

def run_helper_cli_result(argv, timeout=20):
    sys.stdout.flush()
    sys.stderr.flush()
    out, err = os.pipe(), os.pipe()
    pid = os.fork()
    if pid == 0:
        try:
            signal.signal(signal.SIGTERM, signal.SIG_DFL)
            os.dup2(out[1], 1)
            os.dup2(err[1], 2)
            devnull = os.open(os.devnull, os.O_RDONLY)
            os.dup2(devnull, 0)
            close_extra_fds()
            signal.setitimer(signal.ITIMER_REAL, timeout)
            sys.argv = list(argv)
            base_scope.clear()
            base_scope.update(clean_cli_scope)
            base_scope['__name__'] = '__main__'
            base_scope['__file__'] = sys.argv[0]
            exec(compiled_cli, base_scope)
            code = 0
        except SystemExit as exit_err:
            code = exit_code_for(exit_err)
        except BaseException:
            traceback.print_exc()
            code = 1
        try: sys.stdout.flush()
        except Exception: pass
        try: sys.stderr.flush()
        except Exception: pass
        os._exit(code)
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
    status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
    stdout, stderr = (data.decode('utf8', 'replace') for data in streams.values())
    return SimpleNamespace(returncode=status, stdout=stdout, stderr=stderr)

base_scope['_run_helper_cli_result'] = run_helper_cli_result

active = {}
selector = selectors.DefaultSelector()

def handle_sigterm(_signum, _frame):
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    for pid in list(active):
        kill_child_group(pid)
        try: os.waitpid(pid, 0)
        except OSError: pass
    os._exit(143)

signal.signal(signal.SIGTERM, handle_sigterm)

def start_job(request):
    sys.stdout.flush()
    sys.stderr.flush()
    out, err = os.pipe(), os.pipe()
    pid = os.fork()
    if pid == 0:
        try:
            signal.signal(signal.SIGTERM, signal.SIG_DFL)
            active.clear()
            try: os.setpgrp()
            except OSError: pass
            os.dup2(out[1], 1)
            os.dup2(err[1], 2)
            devnull = os.open(os.devnull, os.O_RDONLY)
            os.dup2(devnull, 0)
            close_extra_fds()
            signal.setitimer(signal.ITIMER_REAL, request['timeout'] / 1000)
            if request.get('cli'):
                sys.argv = request['args']
                base_scope.clear()
                base_scope.update(clean_cli_scope)
                base_scope['__name__'] = '__main__'
                base_scope['__file__'] = sys.argv[0]
                exec(compiled_cli, base_scope)
            else:
                sys.argv = ['-', *request['args']]
                exec(compile(request['body'], '<stdin>', 'exec'), base_scope)
            code = 0
        except SystemExit as exit_err:
            code = exit_code_for(exit_err)
        except BaseException:
            traceback.print_exc()
            code = 1
        try: sys.stdout.flush()
        except Exception: pass
        try: sys.stderr.flush()
        except Exception: pass
        os._exit(code)

    os.close(out[1])
    os.close(err[1])
    job = {
        'id': request['id'],
        'pid': pid,
        'out_fd': out[0],
        'err_fd': err[0],
        'out': bytearray(),
        'err': bytearray(),
        'maxBuffer': request['maxBuffer'],
    }
    active[pid] = job
    selector.register(out[0], selectors.EVENT_READ, (job, 'out'))
    selector.register(err[0], selectors.EVENT_READ, (job, 'err'))

def finish_job(job, override=None):
    pid = job['pid']
    if job.get('finished') or pid not in active:
        return
    job['finished'] = True
    for key in ('out_fd', 'err_fd'):
        fd = job[key]
        if fd is not None:
            try: selector.unregister(fd)
            except KeyError: pass
            os.close(fd)
            job[key] = None
    try:
        if override is not None:
            kill_child_group(pid)
            os.waitpid(pid, 0)
            payload = [job['id'], *override]
        else:
            status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
            payload = [job['id'], status, job['out'].decode('utf8', 'replace'), job['err'].decode('utf8', 'replace')]
    finally:
        active.pop(pid, None)
    print(json.dumps(payload), flush=True)

stdin_open = True
selector.register(0, selectors.EVENT_READ, 'stdin')
while True:
    while True:
        nl = stdin_buf.find(b'\n')
        if nl == -1:
            break
        line = bytes(stdin_buf[:nl]).decode('utf8')
        del stdin_buf[:nl + 1]
        if line:
            start_job(json.loads(line))
    if not stdin_open and not active:
        break
    for key, _events in selector.select():
        fd = key.fileobj
        if key.data == 'stdin':
            chunk = os.read(0, 65536)
            if not chunk:
                stdin_open = False
                try: selector.unregister(0)
                except KeyError: pass
            else:
                stdin_buf.extend(chunk)
            continue
        job, stream = key.data
        if job[stream + '_fd'] != fd:
            continue
        block = os.read(fd, 65536)
        if not block:
            try: selector.unregister(fd)
            except KeyError: pass
            os.close(fd)
            job[stream + '_fd'] = None
            if job['out_fd'] is None and job['err_fd'] is None:
                finish_job(job)
        else:
            job[stream].extend(block)
            if len(job[stream]) > job['maxBuffer']:
                finish_job(job, [1, '', 'Python scenario exceeded maxBuffer'])
`;

let activeWorker;
let activeWorkerChild;
const workerShutdown = [];
NodeTest.after(async () => {
  await Promise.all(workerShutdown.map((close) => close()));
});

function killActivePythonWorker() {
  const child = activeWorkerChild;
  if (child && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Worker already exited.
    }
  }
}

function getPythonWorker() {
  if (activeWorker) return activeWorker;
  const child = NodeChildProcess.spawn("python3", ["-B", "-c", pythonWorkerSource], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  activeWorkerChild = child;
  let failure;
  let nextId = 1;
  const pending = new Map();
  let workerFn;
  const onProcessExit = () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Worker already exited.
      }
    }
  };
  process.once("exit", onProcessExit);
  const rejectAll = (error) => {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  };
  const closed = new Promise((resolve) => {
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      process.off("exit", onProcessExit);
      if (activeWorker === workerFn) activeWorker = undefined;
      if (activeWorkerChild === child) activeWorkerChild = undefined;
      rejectAll(
        failure ?? new Error(`Python worker closed before returning a result (status ${code})`),
      );
      resolve(code);
    };
    child.once("close", finish);
    child.once("error", (error) => {
      failure = error;
      finish(null);
    });
  });
  child.stdin.on("error", () => {});
  const rl = NodeReadline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    const [id, status, stdout, stderr] = JSON.parse(line);
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (status !== 0) {
      entry.reject(new Error(`Python scenario exited with status ${status}\n${stderr}\n${stdout}`));
    } else {
      entry.resolve(stdout);
    }
  });
  child.stdin.write(`${JSON.stringify({ definitions, cli: cliParserTail })}\n`);
  workerShutdown.push(async () => {
    child.stdin.end();
    let killTimer;
    let sigkillTimer;
    const code = await Promise.race([
      closed,
      new Promise((resolve) => {
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGTERM");
          } catch {
            // Worker already exited.
          }
          sigkillTimer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // Worker already exited.
            }
          }, 1_000);
          sigkillTimer.unref();
          void closed.then(resolve);
        }, 5_000);
        killTimer.unref();
      }),
    ]);
    if (killTimer !== undefined) clearTimeout(killTimer);
    if (sigkillTimer !== undefined) clearTimeout(sigkillTimer);
    rl.close();
    if (failure) throw failure;
    if (code !== 0) throw new Error(`Python worker exited with status ${code}`);
  });
  workerFn = (request) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ id, maxBuffer: 1024 * 1024, ...request })}\n`);
    });
  activeWorker = workerFn;
  return workerFn;
}

async function runHelperPython(body, args, timeout) {
  if (NodeProcess.platform === "linux") {
    return getPythonWorker()({ body, args, timeout });
  }
  return NodeChildProcess.execFileSync("python3", ["-B", "-", ...args], {
    input: `${definitions}\n${body}\n`,
    encoding: "utf8",
    timeout,
  });
}

async function runHelperCli(helperPath, args, timeout) {
  if (NodeProcess.platform === "linux") {
    return getPythonWorker()({ cli: true, args: [helperPath, ...args], timeout });
  }
  return new Promise((resolve, reject) =>
    NodeChildProcess.execFile(
      "python3",
      ["-B", helperPath, ...args],
      { encoding: "utf8", timeout },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    ),
  );
}
const seed = String.raw`
root = pathlib.Path(sys.argv[1])
manifest_path = root / 'runtime' / 'jones-active-install.json'
retention_exclusion_held = True
ids = {letter: letter * 64 for letter in 'abcdef'}
manual = manifest_path.parent / 'jones-manual-installs'
def receipt(letter, phase='launched', dependencies=None):
    identifier = ids[letter]
    directory = manual / identifier
    directory.mkdir(parents=True, exist_ok=True)
    value = {'protocol': 1, 'operation': 'manual-install', 'transactionId': identifier,
             'phase': phase, 'installed': {}, 'candidate': {}, 'originalManifest': json.dumps({'generation': 'bootstrap'}), 'dependencies': dependencies or []}
    durable(directory / 'receipt.json', value)
    if phase == 'launched': durable(directory / 'previous-pair' / 'pair.json', {'expected': {'generation': 'bootstrap'}, 'stateScope': 'database-settings'})
    return directory
durable(manifest_path, {'protocol': 1, 'owner': 'desktop', 'home': str(root), 'generation': ids['a'], 'transactionId': 'manual-' + ids['a']})
retention_lock = open(manifest_path.with_name('jones-activation.lock'), 'w+')
retention_lock.write('jones-activation-lock-v1\n'); retention_lock.flush()
fcntl.flock(retention_lock, fcntl.LOCK_EX)
retention_exclusion_descriptor = retention_lock.fileno()
receipt('a', dependencies=[{'generation': ids['b']}, {'transactionId': 'manual-' + ids['c']}])
receipt('b', dependencies=[{'generation': ids['e']}])
receipt('c'); receipt('d'); receipt('e')
for letter in 'bce':
    pair = manual / ids[letter] / 'previous-pair'
    pair.mkdir(exist_ok=True)
    (pair / 'state.sqlite').write_text('state-' + letter)
    (pair / 'app-preimage').write_text('app-' + letter)
def enable_retire():
    durable(root / 'userdata' / 'settings.json', {'storageCleanup': {'installRetention': 'retire'}})
def warm(identifier, prior):
    directory = manifest_path.parent / 'jones-updates' / 'transactions' / identifier
    prior = dict({'home': str(root), 'databasePath': str(root / 'userdata' / 'state.sqlite'),
                  'profile': str(root / 'profile'), 'appPath': str(root / 'Jones.app'), 'environmentId': 'fixture'}, **prior)
    handle = '9' * 64
    claim = preparation_claim(prior, handle, identifier, manifest_path.parent / 'jones-updates' / 'staging' / 'fixture.json', '0' * 64)
    durable(directory / 'prepare-intent.json', claim)
    durable(directory / 'prepare-dispatched.json', claim)
    durable(directory / 'continuation.json', dict(claim, prepared=True))
    intent = {'protocol': 1, 'transactionId': identifier, 'expected': prior, 'staged': {'handle': handle},
              'continuationReceipt': str(directory / 'continuation.json'), 'processes': [{'pid': 1, 'identity': 'fixture'}], 'listener': 'fixture'}
    durable(directory / 'intent.json', intent)
    pair = directory / 'previous-pair'
    durable(pair / 'pair.json', {'expected': prior, 'stateScope': 'database-settings'})
    durable(directory / 'journal.json', {'intent': intent, 'phase': 'resumed', 'pairedState': str(pair)})
    return directory
def warm_chain():
    active = dict(read(manifest_path), databasePath=str(root / 'userdata' / 'state.sqlite'),
                  profile=str(root / 'profile'), appPath=str(root / 'Jones.app'), environmentId='fixture')
    durable(manifest_path, active)
    first, second = '1' * 64, '2' * 64
    baseline = dict(active, generation='bootstrap', transactionId='bootstrap')
    warm(first, baseline)
    prior = dict(active, generation=first, transactionId=first)
    directory = warm(second, prior)
    pair = directory / 'previous-pair'
    durable(pair / 'pair.json', {'expected': prior, 'stateScope': 'database-settings'})
    (pair / 'state.sqlite').write_text('W1-state')
    previous = pathlib.Path(active['appPath'] + '.jones-previous-' + first)
    previous.mkdir(); (previous / 'binary').write_text('W1-app')
    durable(directory / 'journal.json', dict(read(directory / 'journal.json'), pairedState=str(pair), previousBundle=str(previous)))
    value = read(manual / ids['a'] / 'receipt.json')
    expected = dict(active, generation=second, transactionId=second)
    durable(manual / ids['a'] / 'receipt.json', dict(value, originalManifest=json.dumps(expected)))
    durable(manual / ids['a'] / 'previous-pair' / 'pair.json', {'expected': expected, 'stateScope': 'database-settings'})
    return active, first, second, pair, previous
def unreferenced_warm(layout='legacy'):
    active, _, _, _, _ = warm_chain()
    identifier = '3' * 64
    prior = dict(active, generation='unreferenced', transactionId='bootstrap')
    directory = warm(identifier, prior)
    pair = directory / 'previous-pair'
    (pair / 'state.sqlite').write_text('unreferenced-state')
    if layout == 'runtime':
        rollback_root = manifest_path.parent / 'jones-rollbacks'
        rollback_root.mkdir(mode=0o700)
        (rollback_root / 'unreferenced').mkdir(mode=0o700)
        previous = rollback_root / 'unreferenced' / pathlib.Path(active['appPath']).name
    else:
        previous = pathlib.Path(active['appPath'] + '.jones-previous-unreferenced')
    previous.mkdir(); (previous / 'binary').write_text('unreferenced-app')
    durable(directory / 'journal.json', dict(read(directory / 'journal.json'), previousBundle=str(previous)))
    acquire = globals()
    acquire['acquire_writer_exclusion'] = lambda *args, **kwargs: []
    acquire['prove_quiescence'] = lambda *args: None
    return active, identifier, pair, previous
`;

const activeFixtureRoots = new Set();
let signalCleanupInstalled = false;
function ensureSignalCleanupInstalled() {
  if (signalCleanupInstalled) return;
  signalCleanupInstalled = true;
  const onSignal = (sig) => {
    killActivePythonWorker();
    for (const root of activeFixtureRoots) {
      try {
        NodeFS.rmSync(root, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup across all active concurrent fixtures.
      }
    }
    activeFixtureRoots.clear();
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.once("SIGTERM", () => onSignal("SIGTERM"));
  process.once("SIGINT", () => onSignal("SIGINT"));
}

async function fixture(action) {
  ensureSignalCleanupInstalled();
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-install-retention-")),
  );
  activeFixtureRoots.add(root);
  let primary;
  try {
    return await action(root);
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    try {
      await NodeFSP.rm(root, { recursive: true });
      await NodeAssert.strict.rejects(NodeFSP.lstat(root), { code: "ENOENT" });
    } catch (error) {
      if (primary)
        throw new AggregateError([primary, error], "Test failed and fixture cleanup failed", {
          cause: error,
        });
      throw error;
    } finally {
      activeFixtureRoots.delete(root);
    }
  }
}

async function python(body) {
  await fixture(async (root) => {
    await runHelperPython(`${seed}\n${body}`, [root], 15000);
  });
}

// Five Vitest groups run concurrently; avoid oversubscribing 4-vCPU runners (where floor(4/4) = 1).
const inGroupConcurrency =
  NodeProcess.platform === "linux"
    ? Math.max(1, Math.min(4, Math.floor(NodeOS.availableParallelism() / 4)))
    : 1;

NodeTest.describe("install-retention", { concurrency: inGroupConcurrency }, () => {
  NodeTest.test(
    "JR32: active, both previous members and transitive payloads survive exact retirement",
    () =>
      python(String.raw`
plan = install_retention_plan()
assert plan['keep'] == [ids[c] for c in 'abce']
assert [c['transactionId'] for c in plan['candidates']] == [ids['d']]
assert plan['mode'] == 'propose'
try: apply_install_retention(plan)
except RuntimeError: pass
else: raise AssertionError('default propose removed material')
assert (manual / ids['d']).exists()
enable_retire()
plan = install_retention_plan()
result = apply_install_retention(plan)
assert result['transactions'] == [ids['d']]
for letter in 'bce':
    assert (manual / ids[letter] / 'previous-pair' / 'state.sqlite').read_text() == 'state-' + letter
    assert (manual / ids[letter] / 'previous-pair' / 'app-preimage').read_text() == 'app-' + letter
assert not (manual / ids['d']).exists()
assert install_retention_plan()['candidates'] == []
`),
  );

  NodeTest.test("JR33: warm recovery and embedded original manifests pin manual dependencies", () =>
    python(String.raw`
warm_path = warm('f' * 64, {'generation': ids['d'], 'transactionId': 'manual-' + ids['d']})
assert install_retention_plan()['candidates'] == []
shutil.rmtree(warm_path)
value = read(manual / ids['a'] / 'receipt.json')
value['originalManifest'] = json.dumps({'transactionId': 'manual-' + ids['d']})
durable(manual / ids['a'] / 'receipt.json', value)
durable(manual / ids['a'] / 'previous-pair' / 'pair.json', {'expected': json.loads(value['originalManifest']), 'stateScope': 'database-settings'})
assert install_retention_plan()['candidates'] == []
`),
  );

  NodeTest.test("J6-COR-01: activation-request-only warm recovery holds manual retirement", () =>
    python(String.raw`
enable_retire(); plan = install_retention_plan()
directory = manifest_path.parent / 'jones-updates' / 'transactions' / ('f' * 64)
durable(directory / 'activation-request.json', {'protocol': 1, 'transactionId': directory.name, 'expected': {'transactionId': 'manual-' + ids['d']}})
assert propose_install_retention()['status'] == 'held'
try: apply_install_retention(plan)
except RuntimeError: pass
else: raise AssertionError('incomplete warm recovery deleted its manual dependency')
assert (manual / ids['d'] / 'receipt.json').exists()
assert not (manifest_path.parent / 'jones-install-retention' / (ids['d'] + '.json')).exists()
`),
  );

  NodeTest.test(
    "J6-COR-01: all warm metadata pins dependencies and incomplete or unknown sets hold",
    () =>
      python(String.raw`
directory = warm('f' * 64, {'generation': 'bootstrap'})
# This recovery guard was outside the original five-file inventory.
guard = directory / 'advanced-state-authority-guard.json'
durable(guard, {'protocol': 1, 'guard': {'transactionId': 'manual-' + ids['d']}})
durable(directory / 'advanced-state' / 'retained.json', {'protocol': 1, 'previous': read(directory / 'intent.json')['expected']})
assert install_retention_plan()['candidates'] == []
guard.unlink(); shutil.rmtree(directory / 'advanced-state')
for fault in ('missing-claim', 'unknown-record', 'mismatched-request', 'missing-pair'):
    claim = directory / 'prepare-intent.json'
    pair = directory / 'previous-pair' / 'pair.json'
    if fault == 'missing-claim': claim.rename(root / 'saved-claim')
    elif fault == 'unknown-record': durable(directory / 'future-recovery.json', {'transactionId': 'manual-' + ids['d']})
    elif fault == 'mismatched-request': durable(directory / 'activation-request.json', {'transactionId': 'manual-' + ids['d']})
    else: pair.rename(root / 'saved-pair')
    assert propose_install_retention()['status'] == 'held', fault
    if fault == 'missing-claim': (root / 'saved-claim').rename(claim)
    elif fault == 'unknown-record': (directory / 'future-recovery.json').unlink()
    elif fault == 'mismatched-request': (directory / 'activation-request.json').unlink()
    else: (root / 'saved-pair').rename(pair)
assert [value['transactionId'] for value in install_retention_plan()['candidates']] == [ids['d']]
`),
  );

  NodeTest.test(
    "J6-COR-01: identical warm record replacement invalidates manual removal after intent",
    () =>
      python(String.raw`
directory = warm('f' * 64, {'generation': 'bootstrap'})
enable_retire(); plan = install_retention_plan()
original = durable
def replace_record(path, value, exclusive=False):
    original(path, value, exclusive)
    if value.get('status') == 'intent':
        claim = directory / 'prepare-intent.json'
        raw = claim.read_bytes(); claim.rename(root / 'saved-claim'); claim.write_bytes(raw)
durable = replace_record
try: apply_install_retention(plan)
except RuntimeError: pass
else: raise AssertionError('same-content warm record replacement was ignored')
assert (manual / ids['d'] / 'receipt.json').exists()
# Nothing was removed, so no effect is left to reconcile; the next approval binds the new record.
durable = original
assert list((manifest_path.parent / 'jones-install-retention').iterdir()) == []
fresh = propose_install_retention()
assert fresh.get('status') != 'held' and fresh['closureGeneration'] != plan['closureGeneration'], fresh
`),
  );

  NodeTest.test(
    "J6-COR-02: existing warm retirement preserves active manual transitive recovery",
    () =>
      python(String.raw`
active, first, second, pair, previous = warm_chain()
acquire_writer_exclusion = lambda *args, **kwargs: []
prove_quiescence = lambda *args: None
for identifier in (second, first):
    result = retirement_command('inspect-retirement', active, identifier)
    assert result['status'] == 'refused' and result['reason'] == 'protected-recovery-parent', result
    result = retirement_command('retire-transaction', active, identifier, '0' * 64)
    assert result['status'] == 'refused' and result['reason'] == 'protected-recovery-parent', result
assert (pair / 'state.sqlite').read_text() == 'W1-state'
assert (previous / 'binary').read_text() == 'W1-app'
`),
  );

  NodeTest.test("J6-COR-02: a manual app preimage path alone pins the warm pair", () =>
    python(String.raw`
active, first, second, pair, previous = warm_chain()
value = read(manual / ids['a'] / 'receipt.json')
expected = {'generation': 'bootstrap'}
durable(manual / ids['a'] / 'receipt.json', dict(value, originalManifest=json.dumps(expected), previousBundle=str(previous)))
durable(manual / ids['a'] / 'previous-pair' / 'pair.json', {'expected': expected, 'stateScope': 'database-settings'})
for identifier in (second, first):
    result = retirement_command('inspect-retirement', active, identifier)
    assert result['reason'] == 'protected-recovery-parent', result
assert (pair / 'state.sqlite').exists() and (previous / 'binary').exists()
`),
  );

  for (const target of ["held", "dependency"]) {
    NodeTest.test(
      `J6-COR-R2-01: old warm retirement preserves ${target} recovery under an unresolved hold`,
      () =>
        python(String.raw`
active, dependency, pair, previous = unreferenced_warm()
held = '4' * 64
prior = dict(active, generation=dependency, transactionId=dependency)
directory = warm(held, prior)
held_pair = directory / 'previous-pair'
(held_pair / 'state.sqlite').write_text('held-state')
held_app = pathlib.Path(active['appPath'] + '.jones-previous-' + dependency)
held_app.mkdir(); (held_app / 'binary').write_text('held-app')
durable(directory / 'journal.json', dict(read(directory / 'journal.json'),
        recoveryReserveCleanup='held', previousBundle=str(held_app), dependencies=[{'generation': ids['d']}]))
identifier = held if '${target}' == 'held' else dependency
plan = retirement_command('inspect-retirement', active, identifier)
result = retirement_command('retire-transaction', active, identifier, plan.get('planSha256', '0' * 64))
assert (held_pair / 'state.sqlite').read_text() == 'held-state', result
assert (held_app / 'binary').read_text() == 'held-app', result
assert (pair / 'state.sqlite').read_text() == 'unreferenced-state', result
assert (previous / 'binary').read_text() == 'unreferenced-app', result
assert plan['status'] == result['status'] == 'refused', (plan, result)
assert plan['reason'] == result['reason'] == 'protected-recovery-parent', (plan, result)
assert read(directory / 'journal.json')['recoveryReserveCleanup'] == 'held'
assert not (directory / 'retirement-intent.json').exists()
assert not (pair.parent / 'retirement-intent.json').exists()
manual_plan = install_retention_plan()
assert held in manual_plan['snapshot']['warmKeep'] and dependency in manual_plan['snapshot']['warmKeep']
assert ids['d'] in manual_plan['keep'] and manual_plan['candidates'] == []
`),
    );
  }

  for (const layout of ["legacy", "runtime"]) {
    NodeTest.test(
      `J6-COR-02: unreferenced warm retirement completes for the ${layout} rollback path`,
      () =>
        python(String.raw`
active, identifier, pair, previous = unreferenced_warm('${layout}')
rollback_root = manifest_path.parent / 'jones-rollbacks'
before_paths = {p.name for p in root.iterdir()}
result = retirement_command('inspect-retirement', active, identifier)
assert result['status'] == 'ready' and len(result['targets']) == 2, result
result = retirement_command('retire-transaction', active, identifier, result['planSha256'])
assert result['status'] == 'retired', result
assert not (pair / 'state.sqlite').exists() and not previous.exists()
if '${layout}' == 'runtime': assert rollback_root.is_dir() and not previous.parent.exists()
else: assert {p.name for p in root.iterdir()} == before_paths - {previous.name}
assert (pair / 'pair.json').exists()
assert retirement_command('retire-transaction', active, identifier, result['planSha256'])['status'] == 'retired'
`),
    );
  }

  for (const change of ["warm-record-identity", "manual-record", "between-targets"]) {
    NodeTest.test(`J6-COR-02: fresh cross-store generation refuses ${change} drift`, () =>
      python(String.raw`
active, identifier, pair, previous = unreferenced_warm()
approved = retirement_command('inspect-retirement', active, identifier)
assert approved['status'] == 'ready', approved
original_durable, original_remove = durable, remove_retirement_payload
def drift():
    if '${change}' == 'warm-record-identity':
        path = pair.parent / 'prepare-intent.json'
        raw = path.read_bytes(); path.rename(root / 'saved-claim'); path.write_bytes(raw)
    else:
        path = manual / ids['a'] / 'receipt.json'
        original_durable(path, dict(read(path), note='generation changed'))
def after_intent(path, value, exclusive=False):
    original_durable(path, value, exclusive)
    if path.name == 'retirement-intent.json' and '${change}' != 'between-targets': drift()
def after_target(target):
    original_remove(target)
    if '${change}' == 'between-targets': drift()
durable, remove_retirement_payload = after_intent, after_target
result = retirement_command('retire-transaction', active, identifier, approved['planSha256'])
assert result['status'] == 'uncertain' and result['reason'] == 'plan-changed', result
assert previous.exists()
assert (pair / 'state.sqlite').exists() == ('${change}' != 'between-targets')
directory = pair.parent
assert (directory / 'retirement-intent.json').exists() and not (directory / 'retirement-receipt.json').exists()
assert retirement_command('retire-transaction', active, identifier, approved['planSha256'])['status'] == 'uncertain'
`),
    );
  }

  NodeTest.test(
    "JR35: real previous state and app restoration still works after superseded retention",
    () =>
      python(String.raw`
live = root / 'userdata'; live.mkdir()
database = live / 'state.sqlite'; database.write_text('advanced-state')
stable, incoming = root / 'Jones Code.app', root / 'incoming.app'
expected = {'generation': ids['b'], 'databasePath': str(database), 'profile': str(root / 'profile'), 'appPath': str(stable)}
rollback_root = manifest_path.parent / 'jones-rollbacks'
rollback_root.mkdir(mode=0o700)
previous = rollback_root / ids['b'] / stable.name
previous.parent.mkdir(mode=0o700)
stable.mkdir(); previous.mkdir()
(stable / 'binary').write_text('new-app'); (previous / 'binary').write_text('previous-app')
pair = manual / ids['a'] / 'previous-pair'
(pair / 'state.sqlite').write_text('previous-state')
durable(pair / 'pair.json', {'expected': expected, 'stateScope': 'database-settings', 'files': {'': True, '-wal': False, '-shm': False}, 'settings': {name: False for name in SETTINGS}})
value = read(manual / ids['a'] / 'receipt.json')
durable(manual / ids['a'] / 'receipt.json', dict(value, originalManifest=json.dumps(expected), previousBundle=str(previous), pairedState=str(pair)))
enable_retire(); apply_install_retention(install_retention_plan())
# Host quiescence/signature/authority are native boundaries, not exercised on
# synthetic files. The production pair and app restore functions run unchanged.
prove_quiescence = lambda expected: None
native_authority_transition = lambda *args: {'kind': 'absent'}
verify_rollback_signature = lambda *args: None
restore_pair(expected, pair, manual / ids['a'] / 'advanced-state', {})
restore_bundle(expected, incoming, previous)
assert database.read_text() == 'previous-state'
assert (stable / 'binary').read_text() == 'previous-app'
assert not previous.parent.exists() and rollback_root.is_dir()
assert (incoming / 'binary').read_text() == 'new-app'
assert (manual / ids['a'] / 'advanced-state' / 'state.sqlite').read_text() == 'advanced-state'
`),
  );

  NodeTest.test(
    "JR33: unfinished, unknown and held records keep their full dependency closure",
    () =>
      python(String.raw`
receipt('f', 'held', [{'generation': ids['d']}])
assert install_retention_plan()['candidates'] == []
receipt('f', 'future-phase', [{'generation': ids['d']}])
assert install_retention_plan()['candidates'] == []
(manual / ids['f'] / 'receipt.json').unlink()
assert propose_install_retention()['status'] == 'held'
`),
  );

  NodeTest.test("JR33: the three latest failed receipts and logs remain present", () =>
    python(String.raw`
for index in range(4):
    identifier = str(index) * 64
    path = manual / identifier
    durable(path / 'receipt.json', {'protocol': 1, 'operation': 'manual-install', 'transactionId': identifier, 'phase': 'failed'})
    (path / 'manual-install.log').write_text('failure-' + str(index))
plan = install_retention_plan()
assert all(str(index) * 64 in plan['keep'] for index in range(4))
assert all((manual / (str(index) * 64) / 'manual-install.log').is_file() for index in range(4))
`),
  );

  for (const change of ["manifest", "receipt", "replacement", "symlink"]) {
    NodeTest.test(`JR36: per-candidate CAS refuses ${change} drift`, () =>
      python(String.raw`
enable_retire()
plan = install_retention_plan()
candidate = manual / ids['d']
change = '${change}'
if change == 'manifest': durable(manifest_path, dict(read(manifest_path), generation=ids['d']))
elif change == 'receipt': durable(candidate / 'receipt.json', dict(read(candidate / 'receipt.json'), phase='held'))
elif change == 'replacement':
    candidate.rename(root / 'saved')
    candidate.mkdir(); durable(candidate / 'receipt.json', read(root / 'saved' / 'receipt.json'))
else:
    candidate.rename(root / 'saved'); candidate.symlink_to(root / 'saved', target_is_directory=True)
try: apply_install_retention(plan)
except (RuntimeError, OSError): pass
else: raise AssertionError('stale plan removed material')
assert candidate.exists()
assert not (manifest_path.parent / 'jones-install-retention' / (ids['d'] + '.json')).exists()
`),
    );
  }

  NodeTest.test(
    "JR36: change after intent publication refuses removal and withdraws the intent",
    () =>
      python(String.raw`
enable_retire(); plan = install_retention_plan()
original = durable
def concurrent_change(path, value, exclusive=False):
    original(path, value, exclusive)
    if value.get('status') == 'intent':
        original(manifest_path, dict(read(manifest_path), generation=ids['d']))
durable = concurrent_change
try: apply_install_retention(plan)
except RuntimeError: pass
else: raise AssertionError('post-intent generation race was ignored')
assert (manual / ids['d'] / 'receipt.json').exists()
durable = original
assert list((manifest_path.parent / 'jones-install-retention').iterdir()) == []
# The install that is now running is never offered.
fresh = propose_install_retention()
assert fresh.get('status') != 'held' and ids['d'] not in [value['transactionId'] for value in fresh['candidates']], fresh
`),
  );

  NodeTest.test(
    "JR36: link payload never follows outside the candidate and partial effects never replay",
    () =>
      python(String.raw`
enable_retire()
external = root / 'outside'; external.write_text('preserved')
(manual / ids['d'] / 'previous-pair').mkdir(exist_ok=True)
(manual / ids['d'] / 'previous-pair' / 'link').symlink_to(external)
plan = install_retention_plan()
try: apply_install_retention(plan)
except RuntimeError: pass
else: raise AssertionError('symlink payload was removed')
assert external.read_text() == 'preserved'
assert propose_install_retention()['status'] == 'held'
`),
  );

  NodeTest.test("JR36: replacement at the destructive open seam refuses symlink traversal", () =>
    python(String.raw`
enable_retire(); plan = install_retention_plan()
candidate = manual / ids['d']
external = root / 'external'; external.mkdir(); (external / 'secret').write_text('untouched')
original_open = os.open
def replace_at_open(path, flags, *args, **kwargs):
    if pathlib.Path(path) == candidate and flags & os.O_DIRECTORY:
        candidate.rename(root / 'saved-candidate')
        candidate.symlink_to(external, target_is_directory=True)
    return original_open(path, flags, *args, **kwargs)
os.open = replace_at_open
try: apply_install_retention(plan)
except OSError: pass
else: raise AssertionError('replacement at destructive seam was accepted')
assert (external / 'secret').read_text() == 'untouched'
assert read(manifest_path.parent / 'jones-install-retention' / (ids['d'] + '.json'))['status'] == 'held'
`),
  );

  NodeTest.test(
    "JR36: each removal compares the remaining closure rather than trusting a batch",
    () =>
      python(String.raw`
receipt('f'); enable_retire(); plan = install_retention_plan()
original = durable
def change_after_first_removal(path, value, exclusive=False):
    original(path, value, exclusive)
    if value.get('status') == 'removed' and value['candidate']['transactionId'] == ids['d']:
        original(manifest_path, dict(read(manifest_path), generation=ids['f']))
durable = change_after_first_removal
assert apply_install_retention(plan)['transactions'] == [ids['d']], 'second candidate used a stale batch closure'
durable = original
assert (manual / ids['f'] / 'receipt.json').exists()
assert not (manual / ids['d']).exists()
audit = manifest_path.parent / 'jones-install-retention'
assert {path.name: read(path)['status'] for path in audit.iterdir()} == {ids['d'] + '.json': 'removed'}
fresh = propose_install_retention()
assert fresh.get('status') != 'held' and fresh['candidates'] == [], fresh
`),
  );

  NodeTest.test(
    "JR34/36: real admission, startup recovery and retention entries share lock; process exit releases it",
    () =>
      fixture(async (root) => {
        const helper = NodePath.join(root, "helper.py");
        const platformGuard =
          "\nif sys.platform != 'darwin': raise SystemExit('The Jones native helper requires macOS.')\n";
        NodeAssert.strict.equal(jonesNativeHelperSource.split(platformGuard).length, 2);
        // Adapt only the unique CLI gate in this disposable copy. Kernel guards stay intact.
        await NodeFSP.writeFile(helper, jonesNativeHelperSource.replace(platformGuard, "\n"));
        if (NodeProcess.platform !== "darwin") {
          const guardManifest = NodePath.join(root, "guard-manifest.json");
          await NodeFSP.writeFile(guardManifest, "{}");
          const native = NodeChildProcess.spawnSync(
            "python3",
            ["-B", "-", "--manifest", guardManifest, "--inspect-install-retention"],
            { input: jonesNativeHelperSource, encoding: "utf8", timeout: 3000 },
          );
          NodeAssert.strict.notEqual(native.status, 0);
          NodeAssert.strict.match(native.stderr, /The Jones native helper requires macOS\./);
        }
        await runHelperPython(
          `${seed}\n` +
            String.raw`
helper = sys.argv[2]
retention_lock.close()
retention_exclusion_held = False
try: install_retention_plan()
except RuntimeError: pass
else: raise AssertionError('retention bypassed exclusion')
lock_path = manifest_path.with_name('jones-activation.lock')
lock_path.write_text('jones-activation-lock-v1\n')
def run_cli(cli_args, timeout=3):
    if '_run_helper_cli_result' in globals():
        return _run_helper_cli_result([helper, '--manifest', str(manifest_path)] + list(cli_args), timeout)
    return subprocess.run([sys.executable, '-B', helper, '--manifest', str(manifest_path)] + list(cli_args), capture_output=True, text=True, timeout=timeout)
with open(lock_path, 'r+') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    for action in (['--inspect-manual-install', str(root / 'absent')], ['--reconcile-running', str(root / 'absent')], ['--inspect-install-retention'], ['--retire-transaction', 'f' * 64]):
        value = run_cli(action)
        assert (value.returncode == 0 and json.loads(value.stdout).get('reason') == 'busy') or (value.returncode != 0 and 'BlockingIOError' in value.stderr and 'Resource temporarily unavailable' in value.stderr), value
    assert not (manifest_path.parent / 'jones-install-retention-plan.json').exists()
value = run_cli(['--inspect-install-retention'])
assert value.returncode == 0, value.stderr
assert json.loads(value.stdout)['mode'] == 'propose'
# Admission has retained exactly its original launched-only rule; held material
# still refuses before the rest of the install plan can be inspected.
receipt('f', 'held')
plan_path = root / 'manual-plan.json'
durable(plan_path, {'protocol': 1, 'restart': 'ordinary', 'expectedManifestSha256': digest(manifest_path)})
value = run_cli(['--inspect-manual-install', str(plan_path), '--plan-sha256', digest(plan_path)])
assert value.returncode != 0 and 'Unfinished manual installation requires reconciliation.' in value.stderr, value.stderr
`,
          [root, helper],
          15000,
        );
      }),
  );

  // DBR fixtures use the production pair writer; only its native clone boundary is synthetic.
  const databaseSeed = String.raw`
root = pathlib.Path(sys.argv[1])
manifest_path = root / 'runtime' / 'jones-active-install.json'
live = root / 'userdata'; live.mkdir()
for name in ('state.sqlite', 'state.sqlite-wal', 'state.sqlite-shm', 'settings.json', 'environment-id'):
    (live / name).write_bytes(b'{}')
active = {'protocol': 1, 'owner': 'desktop', 'home': str(root), 'databasePath': str(live / 'state.sqlite'),
          'profile': str(root / 'profile'), 'environmentId': 'synthetic', 'appPath': str(root / 'Jones.app'),
          'generation': 'a' * 64, 'transactionId': 'manual-' + 'a' * 64}
durable(manifest_path, active)
lock_path = manifest_path.with_name('jones-activation.lock')
lock_path.write_bytes(b'jones-activation-lock-v1\n')
lock = open(lock_path, 'r'); fcntl.flock(lock, fcntl.LOCK_EX)
retention_exclusion_held, retention_exclusion_descriptor = True, lock.fileno()
clone_file = lambda source, target, **kwargs: bool(shutil.copy2(source, target))
manual = manifest_path.parent / 'jones-manual-installs'
warm_root = manifest_path.parent / 'jones-updates' / 'transactions'
def make_backup(store, identifier, prior=None):
    expected = dict(active, generation='bootstrap', transactionId='bootstrap') if prior is None else prior
    directory = (manual if store == 'manual' else warm_root) / identifier
    directory.mkdir(parents=True)
    pair_state(expected, directory / 'previous-pair')
    if store == 'manual':
        durable(directory / 'receipt.json', {'protocol': 1, 'operation': 'manual-install', 'transactionId': identifier,
                'phase': 'launched', 'originalManifest': json.dumps(expected), 'pairedState': str(directory / 'previous-pair')})
    else:
        claim = preparation_claim(expected, '9' * 64, identifier, root / 'selection.json', '0' * 64)
        for name, value in (('prepare-intent.json', claim), ('prepare-dispatched.json', claim), ('continuation.json', dict(claim, prepared=True))): durable(directory / name, value)
        intent = {'protocol': 1, 'transactionId': identifier, 'expected': expected, 'staged': {'handle': '9' * 64},
                  'continuationReceipt': str(directory / 'continuation.json'), 'processes': [{'pid': 1, 'identity': 'synthetic'}], 'listener': 'synthetic'}
        durable(directory / 'intent.json', intent)
        durable(directory / 'journal.json', {'intent': intent, 'phase': 'resumed', 'pairedState': str(directory / 'previous-pair')})
    return directory / 'previous-pair'
pairs = [make_backup('manual', 'a' * 64), make_backup('manual', 'b' * 64), make_backup('warm', 'c' * 64)]
selection = ['manual:' + 'a' * 64, 'manual:' + 'b' * 64, 'warm:' + 'c' * 64]
def tree():
    return {str(p.relative_to(root)): (p.lstat().st_mode, p.lstat().st_ino, p.lstat().st_size, p.lstat().st_mtime_ns)
            for p in [root] + sorted(root.rglob('*'))}
def inspect():
    before = tree()
    value = database_retirement_command(False, selection)
    assert tree() == before, 'inspect changed the tree'
    return value
def ready():
    value = inspect(); assert value['status'] == 'ready', value
    return value['planSha256']
def retire(p): return database_retirement_command(True, selection, p)
def complete(p):
    value = retire(p); assert value['status'] == 'retired', value
    for pair in pairs:
        assert not any((pair / ('state.sqlite' + s)).exists() for s in ('', '-wal', '-shm'))
        assert read(pair / 'database-retirement.json')['status'] == 'retired'
    before = tree()
    assert retire(p)['status'] == inspect()['status'] == 'retired'
    assert tree() == before
`;
  async function databasePython(body) {
    await fixture(async (root) => {
      await runHelperPython(`${databaseSeed}\n${body}`, [root], 20000);
    });
  }

  NodeTest.test("DBR T8: restore rejects retirement evidence before quiescence or mutation", () =>
    databasePython(String.raw`
pair = pairs[0]
prove_quiescence = lambda *args: (_ for _ in ()).throw(AssertionError('quiescence reached'))
native_authority_transition = lambda *args: (_ for _ in ()).throw(AssertionError('transition reached'))
for name in ('database-retirement.json', '.database-retirement.json.retiring-' + 'f' * 64 + '.pending'):
    marker = pair / name; marker.write_bytes(b'{}')
    before = tree()
    try: restore_pair(read(pair / 'pair.json')['expected'], pair, pair.parent / 'advanced-state', {})
    except RuntimeError as error: assert str(error) == 'Recovery database snapshot was retired by its owner; restore held before state mutation.', str(error)
    else: raise AssertionError('restore accepted retirement evidence')
    assert tree() == before
    marker.unlink()
`),
  );

  NodeTest.test(
    "DBR T1/T2: exact DB-only retirement survives generation changes and is idempotent",
    () =>
      databasePython(String.raw`
p = ready()
protected = {path: (database_file(path), path.read_bytes()) for pair in pairs for path in pair.iterdir() if not path.name.startswith('state.sqlite')}
protected.update({path: (database_file(path), None) for path in live.iterdir()})
for pair in pairs:
    for path in pair.parent.iterdir():
        if path.is_file(): protected[path] = (database_file(path), path.read_bytes())
make_backup('manual', 'd' * 64)
durable(manifest_path, dict(active, generation='d' * 64, transactionId='manual-' + 'd' * 64))
complete(p)
for path, (metadata, raw) in protected.items():
    assert database_file(path) == metadata, path
    if raw is not None: assert path.read_bytes() == raw
assert not list(root.rglob('*.pending'))
assert inspect()['logicalBytes'] == 18
`),
  );

  const databaseDrifts = {
    binding: "durable(manifest_path, dict(active, environmentId='changed'))",
    receipt:
      "durable(pairs[0].parent / 'receipt.json', dict(read(pairs[0].parent / 'receipt.json'), note='changed'))",
    journal:
      "durable(pairs[2].parent / 'journal.json', dict(read(pairs[2].parent / 'journal.json'), note='changed'))",
    pair: "path = pairs[0] / 'pair.json'; path.write_bytes(path.read_bytes() + b' ')",
    settings:
      "path = pairs[0] / 'settings.json'; path.rename(root / 'saved'); path.write_bytes(b'{}')",
    replacement:
      "path = pairs[0] / 'state.sqlite'; path.rename(root / 'saved'); path.write_bytes(b'{}')",
    resized: "(pairs[0] / 'state.sqlite').write_bytes(b'changed')",
    touched: "path = pairs[0] / 'state.sqlite'; os.utime(path, ns=(1, 1))",
    extra: "(pairs[0] / 'extra').write_bytes(b'')",
    symlink:
      "path = pairs[0] / 'state.sqlite'; path.unlink(); path.symlink_to(live / 'state.sqlite')",
    hardlink: "os.link(pairs[0] / 'state.sqlite', root / 'extra-link')",
    scope: "path = pairs[0] / 'pair.json'; durable(path, dict(read(path), stateScope='profile'))",
    flags:
      "path = pairs[0] / 'pair.json'; value = read(path); value['files']['-wal'] = False; durable(path, value)",
    unfinished:
      "path = pairs[0].parent / 'receipt.json'; durable(path, dict(read(path), phase='preparing'))",
  };
  for (const [name, mutation] of Object.entries(databaseDrifts)) {
    NodeTest.test(`DBR T3: pre-effect ${name} drift preserves all targets`, () =>
      databasePython(String.raw`
p = ready()
${mutation}
before = tree()
value = retire(p)
assert value['status'] == 'refused' and value['reason'], value
assert tree() == before
assert not (manifest_path.parent / DATABASE_RETIREMENT_STORE).exists()
assert all((pair / 'state.sqlite-wal').exists() for pair in pairs)
`),
    );
  }

  const databaseHolds = {
    trial:
      "d = make_backup('warm', 'e' * 64).parent; path = d / 'journal.json'; durable(path, dict(read(path), phase='trial'))",
    blocked:
      "d = make_backup('warm', 'e' * 64).parent; path = d / 'journal.json'; durable(path, dict(read(path), phase='blocked'))",
    intent: "d = make_backup('warm', 'e' * 64).parent; (d / 'journal.json').unlink()",
    preparation: "d = warm_root / ('e' * 64); durable(d / 'prepare-intent.json', {})",
    request:
      "d = warm_root / ('e' * 64); durable(d / 'activation-request.json', {'protocol': 1, 'transactionId': d.name, 'expected': active})",
    empty: "(warm_root / ('e' * 64)).mkdir()",
    retirement:
      "d = make_backup('warm', 'e' * 64).parent; durable(d / 'retirement-intent.json', {})",
    cleanup:
      "path = pairs[2].parent / 'journal.json'; durable(path, dict(read(path), recoveryReserveCleanup='held'))",
    cold: "path = pairs[2].parent / 'intent.json'; value = dict(read(path), maintenanceGeneration='cold'); durable(path, value); path = pairs[2].parent / 'journal.json'; durable(path, dict(read(path), intent=value))",
    held: "d = make_backup('manual', 'e' * 64).parent; path = d / 'receipt.json'; durable(path, dict(read(path), phase='held'))",
    preparing:
      "d = make_backup('manual', 'e' * 64).parent; path = d / 'receipt.json'; durable(path, dict(read(path), phase='preparing'))",
    audit_intent:
      "durable(manifest_path.parent / 'jones-install-retention' / ('e' * 64 + '.json'), {'protocol': 1, 'status': 'intent'})",
    audit_held:
      "durable(manifest_path.parent / 'jones-install-retention' / ('e' * 64 + '.json'), {'protocol': 1, 'status': 'held'})",
    maintenance: "(manifest_path.parent / 'jones-maintenance').mkdir()",
  };
  for (const [name, mutation] of Object.entries(databaseHolds)) {
    NodeTest.test(`DBR T4: global ${name} recovery holds without inspecting sibling payloads`, () =>
      databasePython(String.raw`
${mutation}
before = tree(); value = inspect()
assert value['status'] == 'refused' and value['reason'], value
assert tree() == before and not (manifest_path.parent / DATABASE_RETIREMENT_STORE).exists()
`),
    );
  }
  for (const payload of ["empty", "partial", "absent"]) {
    NodeTest.test(
      `DBR T4: terminal pre-effect sibling with ${payload} backup passes bounded admission`,
      () =>
        databasePython(String.raw`
pair = make_backup('warm', 'e' * 64); directory = pair.parent
for path in pair.iterdir(): path.unlink()
if '${payload}' == 'partial': (pair / 'state.sqlite').write_bytes(b'partial')
if '${payload}' == 'absent': pair.rmdir()
path = directory / 'journal.json'; value = read(path)
value.update(phase='rolled-back', preSwapPreparationRecovery={'settled': True})
value.pop('pairedState'); durable(path, value)
ready()
`),
    );
  }

  // Forks die inside the real filesystem calls, rather than after a publisher returns.
  const databaseCrashes = {
    directory: "if event == 'fsync' and recdir.exists() and not list(recdir.iterdir()): crash()",
    record_scratch:
      "if event == 'replace' and str(dst) == str(rec) and '.intent-' in str(src): crash()",
    record_rename:
      "if event == 'fsync' and rec.exists() and not (pairs[0] / DATABASE_RETIREMENT_MARKER).exists(): crash()",
    marker_scratch:
      "if event == 'replace' and str(dst) == str(marker) and '.retiring-' in str(src): crash()",
    marker_rename:
      "if event == 'fsync' and marker.exists() and (pairs[0] / 'state.sqlite').exists(): crash()",
    quarantine:
      "if event == 'fsync' and marker.exists() and any(pairs[0].glob('.state.sqlite.retiring-*')): crash()",
    unlink:
      "if event == 'fsync' and marker.exists() and not (pairs[0] / 'state.sqlite').exists() and not any(pairs[0].glob('.state.sqlite.retiring-*')): crash()",
    marker_retired:
      "if event == 'fsync' and marker.exists() and read(marker)['status'] == 'retired': crash()",
    record_retired:
      "if event == 'replace' and str(dst) == str(rec) and '.retired-' in str(src): crash()",
  };
  for (const [name, point] of Object.entries(databaseCrashes)) {
    NodeTest.test(`DBR T5: process death at ${name} publication window resumes exact P`, () =>
      databasePython(String.raw`
p = ready()
recdir = manifest_path.parent / DATABASE_RETIREMENT_STORE
rec, marker = recdir / (p + '.json'), pairs[0] / DATABASE_RETIREMENT_MARKER
pid = os.fork()
if pid == 0:
    original_fsync, original_replace = os.fsync, os.replace
    def crash(): os._exit(91)
    def fsync(fd):
        event, src, dst = 'fsync', None, None
        ${point}
        return original_fsync(fd)
    def replace(src, dst):
        event = 'replace'
        ${point}
        return original_replace(src, dst)
    os.fsync, os.replace = fsync, replace
    retire(p)
    os._exit(92)
_, status = os.waitpid(pid, 0)
assert os.WEXITSTATUS(status) == 91, status
value = inspect(); assert value['status'] == 'ready' and value['reconciliation'], value
complete(p)
`),
    );
  }
  for (const partial of [0, 17]) {
    NodeTest.test(`DBR T5: ${partial}-byte record scratch reconciles without inspect writes`, () =>
      databasePython(String.raw`
p = ready(); plan = database_fresh_plan(active, database_selection(selection))
directory = manifest_path.parent / DATABASE_RETIREMENT_STORE; directory.mkdir()
rec = directory / (p + '.json'); raw = database_record(plan, p, 'intent')
database_scratch(rec, p, 'intent').write_bytes(raw[:${partial}])
value = inspect(); assert value['status'] == 'ready' and value['reconciliation'], value
complete(p)
`),
    );
  }

  for (const fault of [
    "foreign",
    "other-P",
    "unknown",
    "orphan",
    "missing-unmarked",
    "selection",
  ]) {
    NodeTest.test(`DBR T5n: ${fault} state holds without further effects`, () =>
      databasePython(String.raw`
p = ready(); plan = database_fresh_plan(active, database_selection(selection))
directory = manifest_path.parent / DATABASE_RETIREMENT_STORE
if '${fault}' != 'orphan': directory.mkdir()
rec = directory / (p + '.json')
if '${fault}' == 'foreign': database_scratch(rec, p, 'intent').write_bytes(b'foreign')
elif '${fault}' == 'other-P': database_scratch(directory / ('f' * 64 + '.json'), 'f' * 64, 'intent').write_bytes(b'')
elif '${fault}' == 'unknown': (directory / 'unknown').write_bytes(b'')
elif '${fault}' == 'orphan': (pairs[0] / DATABASE_RETIREMENT_MARKER).write_bytes(database_marker(plan['snapshots'][0], p, 'retiring'))
else:
    rec.write_bytes(database_record(plan, p, 'intent'))
    if '${fault}' == 'missing-unmarked': (pairs[0] / 'state.sqlite').unlink()
    else: selection.pop()
before = tree(); value = retire(p)
assert value['status'] in ('refused', 'uncertain') and value['reason'], value
assert tree() == before
`),
    );
  }

  for (const drift of ["pair", "settings", "target", "live", "live-identity"]) {
    NodeTest.test(`DBR T6: ${drift} mutation after first unlink stops the next target`, () =>
      databasePython(String.raw`
p = ready(); original_unlink = database_unlink
called = False
def unlink(pair, identity, target, **options):
    global called
    original_unlink(pair, identity, target, **options)
    if called: return
    called = True
    if '${drift}' == 'pair':
        path = pair / 'pair.json'; path.write_bytes(path.read_bytes() + b' ')
    elif '${drift}' == 'settings':
        path = pair / 'settings.json'; path.rename(root / 'saved'); path.write_bytes(b'{}')
    elif '${drift}' == 'target':
        path = pair / 'state.sqlite-shm'; path.rename(root / 'saved'); path.write_bytes(b'{}')
    elif '${drift}' == 'live': durable(manifest_path, dict(active, databasePath=str(pair / 'state.sqlite-shm')))
    else:
        path = live / 'state.sqlite'; path.unlink(); path.symlink_to(pair / 'state.sqlite-shm')
database_unlink = unlink
value = retire(p)
assert value['status'] == 'uncertain' and value['reason'] in ('plan-changed', 'live-identity-collision'), value
assert not (pairs[0] / 'state.sqlite').exists() and (pairs[0] / 'state.sqlite-shm').exists() and (pairs[0] / 'state.sqlite-wal').exists()
assert read(pairs[0] / DATABASE_RETIREMENT_MARKER)['status'] == 'retiring'
try: install_retention_plan()
except RetentionHold as error: assert str(error) == 'database-retirement-pending:' + p and error.details['field'] == 'status'
else: raise AssertionError('generic retention accepted uncertain state')
`),
    );
  }

  const renumberedPlan = String.raw`
plan = database_fresh_plan(active, database_selection(selection))
for snap in plan['snapshots']:
    for key in ('directoryIdentity', 'pairIdentity'): snap[key][0] += 4
    for item in [snap['pairFile']] + snap['targets'] + snap['preserved']: item['device'] = str(snap['pairIdentity'][0])
`;
  const publishIntent = String.raw`
p = retirement_digest(plan)
directory = manifest_path.parent / DATABASE_RETIREMENT_STORE
directory.mkdir()
(directory / (p + '.json')).write_bytes(database_record(plan, p, 'intent'))
`;

  NodeTest.test("reconciliation rechecks the original retirement after device renumbering", () =>
    databasePython(String.raw`
${renumberedPlan}
${publishIntent}
assert ready() == p
complete(p)
for pair in pairs:
    for target in read(pair / DATABASE_RETIREMENT_MARKER)['targets']:
        assert target['sha256'] == hashlib.sha256(b'{}').hexdigest()
assert install_retention_plan()['mode'] == 'propose'
`),
  );

  NodeTest.test("interrupted retirement requires fresh approval without target digests", () =>
    databasePython(String.raw`
${renumberedPlan}
for snap in plan['snapshots']:
    for target in snap['targets']: target.pop('sha256', None)
${publishIntent}
before = tree()
for result in (inspect(), retire(p)):
    assert result.get('reason') == 'target-digest-missing-fresh-approval-required', result
assert tree() == before
`),
  );

  NodeTest.test("reconciliation and unlink reject same-length edits with restored mtime", () =>
    databasePython(String.raw`
${renumberedPlan}
${publishIntent}
path = pairs[0] / 'state.sqlite'
info = path.stat()
original = database_unlink
def change_before_unlink(pair, identity, target, **options):
    path.write_bytes(b'[]')
    os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
    assert path.stat().st_ino == info.st_ino and path.stat().st_size == info.st_size
    original(pair, identity, target, **options)
database_unlink = change_before_unlink
result = retire(p)
assert result.get('reason') == 'target-content-changed', result
assert path.read_bytes() == b'[]'
before = tree()
assert inspect()['reason'] == 'target-content-changed'
assert tree() == before
`),
  );

  NodeTest.test("an edit through a writer left open across quarantine holds after hashing", () =>
    databasePython(String.raw`
p = ready()
path = pairs[0] / 'state.sqlite'
info = path.stat()
original = database_stream_digest
with path.open('r+b', buffering=0) as writer:
    def edit(stream, metadata):
        result = original(stream, metadata)
        if metadata['inode'] == str(info.st_ino) and not path.exists():
            hashed, deadline = os.fstat(writer.fileno()).st_ctime_ns, time.monotonic() + 5
            writer.write(b'[]')
            os.utime(writer.fileno(), ns=(info.st_atime_ns, info.st_mtime_ns))
            # Linux before 6.13 stamps ctime once per tick; wait until this edit is visible.
            while os.fstat(writer.fileno()).st_ctime_ns == hashed and time.monotonic() < deadline:
                os.utime(writer.fileno(), ns=(info.st_atime_ns, info.st_mtime_ns))
        return result
    database_stream_digest = edit
    result = retire(p)
assert result.get('reason') == 'target-changed-after-hash', result
assert path.read_bytes() == b'[]' and path.stat().st_ino == info.st_ino
assert inspect()['reason'] == 'target-content-changed'
`),
  );

  NodeTest.test(
    "a replacement at the public name after stat preserves both files and holds resume",
    () =>
      databasePython(String.raw`
p = ready()
pair = pairs[0]
path = pair / 'state.sqlite'
info = path.stat()
original = os.stat
def replace(name, *args, **kwargs):
    result = original(name, *args, **kwargs)
    if kwargs.get('dir_fd') is not None and result.st_ino == info.st_ino:
        with path.open('xb') as replacement: replacement.write(b'new')
    return result
os.stat = replace
try: result = retire(p)
finally: os.stat = original
assert result.get('reason') == 'target-quarantine-conflict', result
private, = pair.glob('.state.sqlite.retiring-*')
assert private.stat().st_ino == info.st_ino and private.read_bytes() == b'{}'
assert path.read_bytes() == b'new'
before = tree()
assert inspect()['reason'] == retire(p)['reason'] == 'target-quarantine-conflict'
assert tree() == before
path.rename(root / 'replacement')
assert ready() == p
complete(p)
assert (root / 'replacement').read_bytes() == b'new'
`),
  );

  NodeTest.test("a substituted target at isolation is restored without deleting either inode", () =>
    databasePython(String.raw`
p = ready()
path = pairs[0] / 'state.sqlite'
original = database_move_exclusive
def replace(parent, source, destination):
    if source == path.name:
        path.rename(root / 'approved')
        path.write_bytes(b'{}')
    original(parent, source, destination)
database_move_exclusive = replace
result = retire(p)
assert result.get('reason') == 'target-identity-changed', result
assert path.read_bytes() == (root / 'approved').read_bytes() == b'{}'
assert path.stat().st_ino != (root / 'approved').stat().st_ino
`),
  );

  NodeTest.test("orphan quarantine holds generic cleanup even without pair metadata", () =>
    databasePython(String.raw`
p = ready()
pair = pairs[1]
private = pair / ('.state.sqlite.retiring-' + p + '.' + '1' * 32)
(pair / 'state.sqlite').rename(private)
for missing in (False, True):
    if missing: (pair / 'pair.json').rename(root / 'saved-pair')
    before = tree()
    result = propose_install_retention()
    assert result['status'] == 'held' and result['field'] == 'targets.quarantine', result
    assert tree() == before and private.read_bytes() == b'{}'
`),
  );

  NodeTest.test(
    "approval, preflight and isolated unlink each hash once and reject forged hashes",
    () =>
      databasePython(String.raw`
original = database_stream_digest
reads = []
def count(stream, metadata):
    reads.append(metadata['inode'])
    return original(stream, metadata)
database_stream_digest = count
install_retention_plan()
assert not reads
plan = database_fresh_plan(active, database_selection(selection))
hashes = ''.join(t['sha256'] for s in plan['snapshots'] for t in s['targets'])
p = retirement_digest(plan)
before = tree()
bad = database_retirement_command(True, selection, p, approved_hashes='0' * len(hashes))
assert bad['status'] == 'refused' and tree() == before, bad
result = database_retirement_command(True, selection, p, approved_hashes=hashes)
assert result['status'] == 'retired', result
assert len(set(reads)) == 9 and all(reads.count(i) == 3 for i in reads), reads
`),
  );

  NodeTest.test("retention cannot skip an unreadable recovery or selection gate", () =>
    databasePython(String.raw`
runtime = manifest_path.parent
updates = runtime / 'jones-updates'
warm = pairs[2].parent
receipt = pairs[0].parent
common = [runtime / DATABASE_RETIREMENT_STORE, runtime / 'jones-maintenance', manual, warm_root,
          runtime / 'jones-install-retention']
retention = [live / 'settings.json', pairs[0] / 'pair.json', receipt / MANUAL_BUNDLE_RETIREMENT,
             manifest_path.with_name(manifest_path.name + '.superseded'), updates / 'staging', updates / 'attempt-selections']
admission = [receipt / MANUAL_ABORT, warm / 'retirement-intent.json', warm / 'prepare-dispatched.json',
             warm / 'journal.json', warm / 'intent.json']
p = ready()
assert install_retention_plan()['mode'] == 'propose'
original = os.lstat
before = tree()
for failed in common + retention + admission:
    for code in (errno.EIO, errno.EACCES):
        def lookup(path, *args, **kwargs):
            if path == failed: raise OSError(code, 'injected', str(failed))
            return original(path, *args, **kwargs)
        os.lstat = lookup
        try:
            if failed in common + retention:
                result = install_retention_summary()
                assert result['status'] == 'held', (failed, result)
            if failed in common + admission:
                result = retire(p)
                assert result['status'] == 'refused', (failed, result)
        finally: os.lstat = original
        assert tree() == before, failed
`),
  );

  for (const resumed of [false, true]) {
    NodeTest.test(
      `retirement preflights a changed later WAL before any effect (resumed=${resumed})`,
      () =>
        databasePython(String.raw`
plan = database_fresh_plan(active, database_selection(selection))
p = retirement_digest(plan)
hashes = ''.join(t['sha256'] for s in plan['snapshots'] for t in s['targets'])
if ${resumed ? "True" : "False"}:
    directory = manifest_path.parent / DATABASE_RETIREMENT_STORE
    directory.mkdir()
    (directory / (p + '.json')).write_bytes(database_record(plan, p, 'intent'))
    (pairs[0] / DATABASE_RETIREMENT_MARKER).write_bytes(database_marker(plan['snapshots'][0], p, 'retiring'))
    (pairs[0] / 'state.sqlite').unlink()
for pair in (pairs[0], pairs[-1]):
    path = pair / 'state.sqlite-wal'
    info = path.stat()
    path.write_bytes(b'[]')
    os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
    before = tree()
    result = database_retirement_command(True, selection, p, approved_hashes=hashes)
    assert result.get('reason') == 'target-content-changed', result
    assert tree() == before, result
    path.write_bytes(b'{}')
    os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
complete(p)
`),
    );
  }

  NodeTest.test("marker and target lookup errors hold retirement", () =>
    databasePython(String.raw`
import errno
pair = pairs[0]
marker = pair / DATABASE_RETIREMENT_MARKER
target = pair / 'state.sqlite'
raw = (pair / 'pair.json').read_bytes()
plan = database_fresh_plan(active, database_selection(selection))
marker.write_bytes(database_marker(plan['snapshots'][0], retirement_digest(plan), 'retired'))
original = os.lstat
for failed, field in ((marker, 'marker'), (target, 'targets.state.sqlite')):
    for code in (errno.EIO, errno.EACCES):
        def lookup(path, *args, **kwargs):
            if path == failed: raise OSError(code, 'injected')
            return original(path, *args, **kwargs)
        os.lstat = lookup
        try: database_marker_state(pair, 'manual', pair.parent.name, raw)
        except RetentionHold as error:
            assert error.details['field'] == field + '.lookup.' + errno.errorcode[code], error
        else: raise AssertionError('lookup error treated as absence')
        finally: os.lstat = original
`),
  );

  NodeTest.test("retired markers survive device renumbering but reject identity drift", () =>
    databasePython(String.raw`
complete(ready())
for pair in pairs:
    marker = pair / DATABASE_RETIREMENT_MARKER
    value = read(marker)
    value['pairIdentity'][0] += 4
    value['pairFile']['device'] = str(value['pairIdentity'][0])
    durable(marker, value)
    assert propose_install_retention()['mode'] == 'propose'
    def check(field):
        held = install_retention_summary()
        assert held['reason'] == 'marker-identity-mismatch:' + value['store'] + ':' + pair.parent.name + ':' + field, held
        assert held['path'] == str(marker) and held['field'] == field, held
    durable(marker, dict(value, pairIdentity=[0, value['pairIdentity'][1] + 1]))
    check('pairIdentity.inode')
    durable(marker, dict(value, pairFile=dict(value['pairFile'], inode='0')))
    check('pairFile.inode')
    durable(marker, dict(value, pairSha256='0' * 64))
    check('pairSha256')
    durable(marker, value)
    path = pair / 'pair.json'
    raw = path.read_bytes()
    path.write_bytes(raw + b' ')
    check('pairSha256')
    path.write_bytes(raw)
    os.utime(path, ns=(value['pairFile']['mtimeNs'], value['pairFile']['mtimeNs']))
    original = retention_identity
    def changed(path):
        device, inode = original(path)
        return [device + int(path == pair), inode]
    retention_identity = changed
    try: check('pairIdentity.volume')
    finally: retention_identity = original
`),
  );

  for (const store of ["manual", "warm"]) {
    for (const state of ["retiring", "scratch", "present", "hash", "retired"]) {
      NodeTest.test(`DBR T7: ${store} reader qualification for ${state} evidence`, () =>
        databasePython(String.raw`
p = ready(); plan = database_fresh_plan(active, database_selection(selection))
snap = plan['snapshots'][0 if '${store}' == 'manual' else 2]
pair = pairs[0 if '${store}' == 'manual' else 2]
marker = pair / DATABASE_RETIREMENT_MARKER
status = 'retiring' if '${state}' == 'retiring' else 'retired'
raw = database_marker(snap, p, status)
if '${state}' == 'scratch': database_scratch(marker, p, 'retiring').write_bytes(b'')
else:
    if '${state}' == 'hash':
        value = json.loads(raw); value['pairSha256'] = '0' * 64; raw = database_canon(value)
    marker.write_bytes(raw)
    if '${state}' not in ('retiring', 'present'):
        for target in snap['targets']: (pair / target['name']).unlink()
def readers():
    warm_retention_inventory()
    install_retention_plan()
    retirement_context(active, 'c' * 64)
if '${state}' == 'retired':
    readers()
    _, records, _ = warm_retention_inventory()
    assert all('database-retirement' not in key for key in records['c' * 64]), records
else:
    for reader in ([warm_retention_inventory] if '${store}' == 'warm' else []) + [install_retention_plan, lambda: retirement_context(active, 'c' * 64)]:
        try: reader()
        except RuntimeError as error:
            field = {'retiring': 'status', 'scratch': 'publication', 'present': 'targets.present', 'hash': 'pairSha256'}['${state}']
            assert str(error) == 'marker-identity-mismatch:${store}:' + pair.parent.name + ':' + field, str(error)
        else: raise AssertionError('generic reader accepted unsettled marker')
`),
      );
    }
  }

  NodeTest.test(
    "DBR T7: pending records hold generic readers and missing generations still fail closure",
    () =>
      databasePython(String.raw`
p = ready(); plan = database_fresh_plan(active, database_selection(selection))
directory = manifest_path.parent / DATABASE_RETIREMENT_STORE; directory.mkdir()
rec = directory / (p + '.json'); rec.write_bytes(database_record(plan, p, 'intent'))
try: install_retention_plan()
except RetentionHold as error: assert str(error) == 'database-retirement-pending:' + p and error.details['field'] == 'status'
else: raise AssertionError('pending record accepted')
rec.unlink(); directory.rmdir()
make_backup('warm', 'e' * 64, dict(active, generation='f' * 64, transactionId='f' * 64))
try: install_retention_plan()
except RuntimeError as error: assert str(error) == 'Missing warm recovery generation; preserved.', str(error)
else: raise AssertionError('closure was weakened')
`),
  );

  NodeTest.test(
    "DBR T8: released inventory guard still holds with the retirement guard disabled",
    () =>
      databasePython(String.raw`
require_unretired_pair = lambda directory: None
prove_quiescence = lambda *args: (_ for _ in ()).throw(AssertionError('quiescence reached'))
for status in ('retiring', 'retired', 'scratch'):
    pair = pairs[0]
    marker = pair / (DATABASE_RETIREMENT_MARKER if status != 'scratch' else '.database-retirement.json.retiring-' + 'f' * 64 + '.pending')
    marker.write_bytes(b'{}')
    before = tree()
    try: restore_pair(read(pair / 'pair.json')['expected'], pair, pair.parent / 'advanced-state', {})
    except RuntimeError as error: assert str(error) == 'Recovery file inventory changed; restore held before state mutation.', str(error)
    else: raise AssertionError('released guard bypassed')
    assert tree() == before
    marker.unlink()
`),
  );

  NodeTest.test("DBR T2/T9: actual CLI uses existing read-only lock, exact flags and resume", () =>
    fixture(async (root) => {
      const helper = NodePath.join(root, "helper.py");
      const platformGuard =
        "\nif sys.platform != 'darwin': raise SystemExit('The Jones native helper requires macOS.')\n";
      NodeAssert.strict.equal(jonesNativeHelperSource.split(platformGuard).length, 2);
      await NodeFSP.writeFile(helper, jonesNativeHelperSource.replace(platformGuard, "\n"));
      await runHelperPython(
        `${databaseSeed}\n` +
          String.raw`
helper = sys.argv[2]
base = [sys.executable, '-B', helper, '--manifest', str(manifest_path)]
args = [item for snapshot in selection for item in ('--snapshot', snapshot)]
def raw_cli(cli_args):
    if '_run_helper_cli_result' in globals():
        return _run_helper_cli_result([helper, '--manifest', str(manifest_path)] + list(cli_args), 5)
    return subprocess.run(base + list(cli_args), capture_output=True, text=True, timeout=5)
def cli(action, extra=None):
    value = raw_cli([action] + args + (extra or []))
    assert value.returncode == 0, value.stderr
    return json.loads(value.stdout)
before = tree()
assert cli('--inspect-database-retirement')['reason'] == 'busy'
assert tree() == before
lock.close(); lock_path.unlink()
for action, extra in (('--inspect-database-retirement', []), ('--retire-database-snapshots', ['--plan-sha256', '0' * 64])):
    before = tree()
    value = cli(action, extra); assert value['status'] == 'refused' and value['reason'] == 'activation-lock-absent', value
    assert tree() == before and not lock_path.exists()
for misuse in (['--inspect-database-retirement'], ['--inspect-database-retirement', '--snapshot', 'warm:bad'],
               ['--inspect-database-retirement'] + args + ['--plan-sha256', '0' * 64],
               ['--retire-database-snapshots'] + args,
               ['--inspect-database-retirement'] + args + ['--quiescent'],
               ['--inspect-install-retention', '--snapshot', selection[0]],
               ['--inspect-install-retention', '--automatic-install-retention'],
               ['--inspect-database-retirement'] + args + ['--snapshot', selection[0]]):
    value = raw_cli(misuse)
    assert value.returncode == 2, (misuse, value)
lock_path.symlink_to(manifest_path)
before = tree()
assert cli('--inspect-database-retirement')['reason'] == 'activation-lock-unknown'
assert tree() == before
lock_path.unlink()
lock_path.write_bytes(b'jones-activation-lock-v1\n')
before = tree(); value = cli('--inspect-database-retirement')
assert value['status'] == 'ready' and tree() == before, value
p = value['planSha256']
assert cli('--retire-database-snapshots', ['--plan-sha256', p])['status'] == 'retired'
before = tree()
assert cli('--retire-database-snapshots', ['--plan-sha256', p])['status'] == 'retired'
assert cli('--inspect-database-retirement')['status'] == 'retired'
assert tree() == before
`,
        [root, helper],
        20000,
      );
    }),
  );

  // R1 bounded floor: X is active with its newest intact rollback pair; W1-W3 are
  // older launched receipts kept as lineage. Pairs use the production writer.
  const lineageSeed = String.raw`
root = pathlib.Path(sys.argv[1])
manifest_path = root / 'runtime' / 'jones-active-install.json'
live = root / 'userdata'; live.mkdir()
for name in ('state.sqlite', 'state.sqlite-wal', 'state.sqlite-shm', 'environment-id'):
    (live / name).write_bytes(b'{}')
app = root / 'Jones Code.app'
base = {'protocol': 1, 'owner': 'desktop', 'home': str(root), 'databasePath': str(live / 'state.sqlite'),
        'profile': str(root / 'profile'), 'environmentId': 'synthetic', 'appPath': str(app)}
manifest_path.parent.mkdir(parents=True)
lock_path = manifest_path.with_name('jones-activation.lock')
lock_path.write_bytes(b'jones-activation-lock-v1\n')
lock = open(lock_path, 'r'); fcntl.flock(lock, fcntl.LOCK_EX)
retention_exclusion_held, retention_exclusion_descriptor = True, lock.fileno()
clone_file = lambda source, target, **kwargs: bool(shutil.copy2(source, target))
manual = manifest_path.parent / 'jones-manual-installs'
chain = ['w1', 'w2', 'w3', 'x']
W = {name: str(index + 1) * 64 for index, name in enumerate(chain)}
def manifest_for(name):
    return dict(base, generation=W[name], transactionId='manual-' + W[name]) if name else dict(base, generation='bootstrap', transactionId='bootstrap')
def prior_of(name):
    index = chain.index(name)
    return chain[index - 1] if index else None
def previous_of(name):
    generation = manifest_for(prior_of(name))['generation']
    if name == 'w1': return pathlib.Path(str(app) + '.jones-previous-' + generation)
    return manifest_path.parent / 'jones-rollbacks' / generation / app.name
def make_bundle(path, size=1000):
    (path / 'Contents' / 'MacOS').mkdir(parents=True)
    (path / 'Contents' / 'MacOS' / 'Jones').write_bytes(b'x' * size)
    versions = path / 'Contents' / 'Frameworks' / 'F.framework' / 'Versions'
    (versions / 'A').mkdir(parents=True)
    (versions / 'A' / 'F').write_bytes(b'f')
    (versions / 'Current').symlink_to('A')
    return path
def stamp(name, at):
    receipt = manual / W[name] / 'receipt.json'
    os.utime(receipt, ns=(at, at))
def rewrite(name, **fields):
    receipt = manual / W[name] / 'receipt.json'
    at = receipt.stat().st_mtime_ns
    durable(receipt, dict(read(receipt), **fields)); os.utime(receipt, ns=(at, at))
def install(name, at):
    expected = manifest_for(prior_of(name))
    directory = manual / W[name]
    directory.mkdir(parents=True)
    pair_state(expected, directory / 'previous-pair')
    durable(directory / 'receipt.json', {'protocol': 1, 'operation': 'manual-install', 'transactionId': W[name], 'phase': 'launched',
            'originalManifest': json.dumps(expected), 'pairedState': str(directory / 'previous-pair'),
            'incomingBundle': str(app) + '.jones-incoming-' + W[name], 'previousBundle': str(previous_of(name))})
    stamp(name, at)
    if name != 'w1':
        previous_of(name).parent.parent.mkdir(mode=0o700, exist_ok=True)
        previous_of(name).parent.mkdir(mode=0o700)
    make_bundle(previous_of(name))
make_bundle(app)
for index, name in enumerate(chain): install(name, (index + 1) * 10 ** 18)
durable(manifest_path, manifest_for('x'))
def enable_retire():
    durable(live / 'settings.json', {'storageCleanup': {'installRetention': 'retire'}})
def retire_database(name):
    selection = ['manual:' + W[name]]
    ready = database_retirement_command(False, selection)
    assert ready['status'] == 'ready', ready
    assert database_retirement_command(True, selection, ready['planSha256'])['status'] == 'retired'
def bundle_ids(plan): return sorted(value['transactionId'] for value in plan['bundleCandidates'])
def tree():
    return {str(p.relative_to(root)): (p.lstat().st_mode, p.lstat().st_ino, p.lstat().st_size, p.lstat().st_mtime_ns)
            for p in [root] + sorted(root.rglob('*'))}
`;
  async function lineagePython(body) {
    await fixture(async (root) => {
      await runHelperPython(`${lineageSeed}\n${body}`, [root], 30000);
    });
  }

  NodeTest.test("device renumbering leaves closure digests and bundle approvals unchanged", () =>
    lineagePython(String.raw`
plan = install_retention_plan()
class Renumbered:
    def __init__(self, info):
        self.info = info
        self.st_dev = info.st_dev + 4
    def __getattr__(self, key): return getattr(self.info, key)
def renumber(fn):
    return lambda *args, **kwargs: Renumbered(fn(*args, **kwargs))
os.stat, os.lstat, os.fstat = map(renumber, (os.stat, os.lstat, os.fstat))
if hasattr(pathlib, '_NormalAccessor'):  # Python 3.9 (macOS) paths keep their own references.
    pathlib._NormalAccessor.stat, pathlib._NormalAccessor.lstat = staticmethod(os.stat), staticmethod(os.lstat)
assert install_retention_plan() == plan
`),
  );

  NodeTest.test(
    "a damaged marker excludes its pair from the estimate and still reports stale pins",
    () =>
      lineagePython(String.raw`
retire_database('w1')
marker = manual / W['w1'] / 'previous-pair' / DATABASE_RETIREMENT_MARKER
durable(marker, dict(read(marker), pairSha256='0' * 64))
durable(manifest_path.parent / 'jones-updates' / 'attempt-selections' / 'one.json', {'transactionId': 'a' * 64})
before = tree()
held = propose_install_retention()
assert held['status'] == 'held' and held['reclaimableBytes'] == 2 * (1001 + 6), held
assert [item['reason'] for item in held['issues']] == [
    'marker-identity-mismatch:manual:' + W['w1'] + ':pairSha256', 'stale-attempt-selection:one->missing:' + 'a' * 64], held
assert tree() == before
`),
  );

  NodeTest.test(
    "stale attempt selections hold cleanup and account for eligible bytes without mutation",
    () =>
      lineagePython(String.raw`
directory = manifest_path.parent / 'jones-updates' / 'attempt-selections'
for letter in 'ab': durable(directory / (letter + '.json'), {'transactionId': letter * 64})
since = '2026-12-01T00:00:00Z'
durable(manifest_path.parent / 'jones-install-retention-status.json', {'operation': 'install-retention-gc', 'status': 'held', 'heldSince': since})
before = tree()
held = propose_install_retention()
assert held['heldSince'] == since, held
assert held['status'] == 'held' and held['reclaimableBytes'] == 3003 + 3 * 6, held
assert held['issues'] == [{'reason': 'stale-attempt-selection:' + letter + '->missing:' + letter * 64,
        'field': 'transactionId', 'path': str(directory / (letter + '.json'))} for letter in 'ab'], held
assert tree() == before
`),
  );

  NodeTest.test(
    "R1: superseded legacy and runtime bundles retire with markers; the newest rollback pair stays",
    () =>
      lineagePython(String.raw`
retire_database('w2')
(manual / W['w3'] / 'previous-pair' / 'pair.json').unlink()
receipts = {name: (manual / W[name] / 'receipt.json').read_bytes() for name in chain}
plan = install_retention_plan()
assert plan['rollbackAnchor'] == 'manual-' + W['x'], plan['rollbackAnchor']
assert plan['keep'] == sorted(W.values()) and plan['candidates'] == [], plan
assert bundle_ids(plan) == sorted(W[name] for name in ('w1', 'w2', 'w3')), plan['bundleCandidates']
assert {value['path'] for value in plan['bundleCandidates']} == {str(previous_of(name)) for name in ('w1', 'w2', 'w3')}
assert all(value['bytes'] == 1001 for value in plan['bundleCandidates']), plan['bundleCandidates']
assert plan['preservedBundles'] == [] and plan['databaseCandidates'] == ['manual:' + W['w1']], plan
assert install_retention_summary()['status'] == 'proposed'
try: apply_install_retention(plan)
except RuntimeError: pass
else: raise AssertionError('propose mode removed a bundle')
assert all(previous_of(name).exists() for name in chain)
enable_retire()
plan = install_retention_plan()
result = apply_install_retention(plan)
assert sorted(result['bundles']) == bundle_ids(plan) and result['transactions'] == [], result
assert result['reclaimedBundleBytes'] == 3003, result
for name in ('w1', 'w2', 'w3'):
    assert not os.path.lexists(previous_of(name)), name
    if name != 'w1': assert not previous_of(name).parent.exists(), name
    marker = read(manual / W[name] / MANUAL_BUNDLE_RETIREMENT)
    assert marker['effect'] == 'previous-bundle-retired' and marker['path'] == str(previous_of(name)), marker
    assert read(manifest_path.parent / 'jones-install-retention' / (W[name] + '.previous-bundle.json'))['status'] == 'removed'
for name in chain:
    assert (manual / W[name] / 'receipt.json').read_bytes() == receipts[name], name
assert (previous_of('x') / 'Contents' / 'MacOS' / 'Jones').read_bytes() == b'x' * 1000
assert (app / 'Contents' / 'MacOS' / 'Jones').exists()
assert (manual / W['x'] / 'previous-pair' / 'state.sqlite').exists() and (manual / W['w1'] / 'previous-pair' / 'state.sqlite').exists()
plan = install_retention_plan()
assert plan['bundleCandidates'] == [] and plan['candidates'] == [] and plan['databaseCandidates'] == ['manual:' + W['w1']], plan
retire_database('w1')
assert (manual / W['x'] / 'previous-pair' / 'state.sqlite').exists()
plan = install_retention_plan()
assert plan['databaseCandidates'] == [] and install_retention_summary()['status'] == 'clean', plan
before = tree()
assert apply_install_retention(plan) == {'protocol': 1, 'operation': 'install-retention', 'status': 'removed', 'transactions': [], 'bundles': [], 'reclaimedBundleBytes': 0}
assert tree() == before and install_retention_plan() == plan
`),
  );

  NodeTest.test(
    "R1: a newest rollback pair without pair.json, or a newer pairless receipt, holds",
    () =>
      lineagePython(String.raw`
enable_retire()
pair = manual / W['x'] / 'previous-pair' / 'pair.json'
pair.rename(root / 'saved-pair')
before = tree()
held = propose_install_retention()
assert held['status'] == 'held' and W['x'] in held['reason'] and 'lacks its recovery pair' in held['reason'], held
assert install_retention_summary() == {'status': 'held', 'reason': held['reason']}
assert tree() == before
(root / 'saved-pair').rename(pair)
(manual / W['w3'] / 'previous-pair' / 'pair.json').unlink()
stamp('w3', 5 * 10 ** 18)
held = propose_install_retention()
assert held['status'] == 'held' and W['w3'] in held['reason'], held
stamp('w3', 3 * 10 ** 18)
durable(manifest_path, dict(manifest_for('x'), transactionId='bootstrap', generation='bootstrap'))
assert propose_install_retention()['status'] == 'held'
durable(manifest_path, manifest_for('x'))
assert bundle_ids(install_retention_plan()) == sorted(W[name] for name in ('w1', 'w2', 'w3'))
assert all(previous_of(name).exists() for name in chain)
`),
  );

  NodeTest.test("R1: unresolved holds and active pins keep their bundles and database copies", () =>
    lineagePython(String.raw`
enable_retire()
rewrite('w2', recoveryReserveCleanup='held')
durable(manifest_path.parent / 'jones-updates' / 'staging' / 'selection.json', {'active': manifest_for('w1')})
plan = install_retention_plan()
assert bundle_ids(plan) == [W['w3']] and plan['databaseCandidates'] == ['manual:' + W['w3']], plan
pinned = manifest_path.parent / 'jones-updates' / 'attempt-selections' / 'attempt.json'
durable(pinned, {'expected': manifest_for('w3')})
(manual / W['w3'] / 'previous-pair').rename(root / 'saved-pair')
before = tree()
held = propose_install_retention()
assert held['status'] == 'held' and W['w3'] in held['reason'] and 'lacks its recovery pair' in held['reason'], held
assert tree() == before
(root / 'saved-pair').rename(manual / W['w3'] / 'previous-pair')
pinned.unlink()
result = apply_install_retention(install_retention_plan())
assert result['bundles'] == [W['w3']], result
assert previous_of('w1').exists() and previous_of('w2').exists() and previous_of('x').exists()
assert not previous_of('w3').exists()
plan = install_retention_plan()
assert plan['bundleCandidates'] == [] and plan['databaseCandidates'] == ['manual:' + W['w3']], plan
`),
  );

  NodeTest.test("R1: bundle drift after approval holds without removing anything", () =>
    lineagePython(String.raw`
enable_retire()
plan = install_retention_plan()
(previous_of('w1') / 'Contents' / 'extra').write_bytes(b'late')
try: apply_install_retention(plan)
except RuntimeError as error: assert 'changed' in str(error), error
else: raise AssertionError('drifted bundle was removed')
assert all(previous_of(name).exists() for name in chain)
assert not (manifest_path.parent / 'jones-install-retention').exists()
os.link(previous_of('w2') / 'Contents' / 'MacOS' / 'Jones', root / 'hard-link')
plan = install_retention_plan()
assert bundle_ids(plan) == sorted([W['w1'], W['w3']]), plan['bundleCandidates']
assert [value['reason'] for value in plan['preservedBundles']] == ['unknown-previous-bundle'], plan['preservedBundles']
(root / 'hard-link').unlink()
wrapper = previous_of('w2').parent
outside = root / 'moved-wrapper'
wrapper.rename(outside)
wrapper.symlink_to(outside)
plan = install_retention_plan()
assert bundle_ids(plan) == sorted([W['w1'], W['w3']]), plan
assert [value['reason'] for value in plan['preservedBundles']] == ['unknown-previous-bundle'], plan
assert wrapper.is_symlink() and (outside / app.name / 'Contents' / 'MacOS' / 'Jones').is_file()
`),
  );

  NodeTest.test(
    "R1: actual CLI retirement is exact-plan, idempotent and reports holds as JSON",
    () =>
      fixture(async (root) => {
        const helper = NodePath.join(root, "helper.py");
        const platformGuard =
          "\nif sys.platform != 'darwin': raise SystemExit('The Jones native helper requires macOS.')\n";
        NodeAssert.strict.equal(jonesNativeHelperSource.split(platformGuard).length, 2);
        await NodeFSP.writeFile(helper, jonesNativeHelperSource.replace(platformGuard, "\n"));
        await runHelperPython(
          `${lineageSeed}\n` +
            String.raw`
helper = sys.argv[2]
enable_retire()
lock.close()
command = [sys.executable, '-B', helper, '--manifest', str(manifest_path)]
def cli(*args):
    if '_run_helper_cli_result' in globals():
        value = _run_helper_cli_result([helper, '--manifest', str(manifest_path)] + list(args), 20)
    else:
        value = subprocess.run(command + list(args), capture_output=True, text=True, timeout=20)
    assert value.returncode == 0, value.stderr
    return json.loads(value.stdout)
plan_path = manifest_path.parent / 'jones-install-retention-plan.json'
plan = cli('--inspect-install-retention')
assert read(plan_path) == plan and len(plan['bundleCandidates']) == 3
held = cli('--retire-install-retention', str(plan_path), '--plan-sha256', '0' * 64)
assert held['status'] == 'held' and 'approval changed' in held['reason'], held
assert all(previous_of(name).exists() for name in chain)
result = cli('--retire-install-retention', str(plan_path), '--plan-sha256', digest(plan_path))
assert result['status'] == 'removed' and len(result['bundles']) == 3, result
assert previous_of('x').exists() and not any(previous_of(name).exists() for name in ('w1', 'w2', 'w3'))
stale = cli('--retire-install-retention', str(plan_path), '--plan-sha256', digest(plan_path))
assert stale['status'] == 'held', stale
plan = cli('--inspect-install-retention')
assert plan['bundleCandidates'] == [] and plan['databaseCandidates'] == ['manual:' + W[name] for name in ('w1', 'w2', 'w3')], plan['databaseCandidates']
again = cli('--retire-install-retention', str(plan_path), '--plan-sha256', digest(plan_path))
assert again['status'] == 'removed' and again['bundles'] == [] and again['transactions'] == [], again
doctor = cli('--install-doctor')
assert doctor['installRetention']['pending'] == {'receipts': 0, 'bundles': 0, 'databaseSnapshots': 3}, doctor['installRetention']
`,
          [root, helper],
          60000,
        );
      }),
  );

  async function automaticRetentionFixture(root, setup = "") {
    const helper = NodePath.join(root, "helper.py");
    if (NodeProcess.platform !== "linux") {
      await NodeFSP.writeFile(helper, jonesNativeHelperSource.replace(platformGuard, "\n"));
    }
    await runHelperPython(`${lineageSeed}\n${setup}\nlock.close()`, [root], 30000);
    const manifestPath = NodePath.join(root, "runtime", "jones-active-install.json");
    const calls = [];
    const run = (args) => {
      calls.push(args[0]);
      return runHelperCli(helper, ["--manifest", manifestPath, ...args], 60000);
    };
    return { manifestPath, calls, run };
  }

  // Four manual installs, then two automatic updates with the selection and attempt records they leave behind.
  const mixedSeed = String.raw`
updates = manifest_path.parent / 'jones-updates'
transactions = updates / 'transactions'
def journal(digit, at, **fields):
    path = transactions / (digit * 64) / 'journal.json'
    durable(path, dict(read(path) if path.exists() else {}, **fields))
    os.utime(path, ns=(at, at))
def automatic(digit, prior, at):
    identifier, handle = digit * 64, 'abcdef'[int(digit) % 6] * 64
    directory = transactions / identifier
    directory.mkdir(parents=True)
    pair_state(prior, directory / 'previous-pair')
    selection = updates / 'staging' / (digit + '.json')
    durable(selection, {'active': prior, 'app': {'handle': handle}})
    sha = digest(selection)
    key = hashlib.sha256((str(selection) + '\n' + sha).encode()).hexdigest()
    durable(updates / 'attempt-selections' / (key + '.json'),
            {'protocol': 1, 'transactionId': identifier, 'stagedHandle': handle, 'selectionPath': str(selection), 'selectionSha256': sha, 'expected': prior})
    claim = preparation_claim(prior, handle, identifier, selection, sha)
    for name, value in (('prepare-intent.json', claim), ('prepare-dispatched.json', claim), ('continuation.json', dict(claim, prepared=True))):
        durable(directory / name, value)
    intent = {'protocol': 1, 'transactionId': identifier, 'expected': prior, 'staged': {'handle': handle},
              'continuationReceipt': str(directory / 'continuation.json'), 'processes': [{'pid': 1, 'identity': 'synthetic'}], 'listener': 'synthetic'}
    durable(directory / 'intent.json', intent)
    journal(digit, at, intent=intent, phase='resumed', pairedState=str(directory / 'previous-pair'))
    return dict(base, generation=identifier, transactionId=identifier)
fifth = automatic('5', manifest_for('x'), 5 * 10 ** 18)
sixth = automatic('6', fifth, 6 * 10 ** 18)
durable(manifest_path, sixth)
older = ['manual:' + W[name] for name in chain] + ['warm:' + '5' * 64]
running = 'warm:' + '6' * 64
def offered(): return install_retention_plan()['databaseCandidates']
def kept(): return {value['snapshot']: value['reason'] for value in install_retention_plan()['preservedDatabases']}
def copy(snapshot): return database_directory(*snapshot.split(':')) / 'previous-pair' / 'state.sqlite'
`;
  const mixedPython = (body) => lineagePython(`${mixedSeed}\n${body}`);

  NodeTest.test("R2: only the running version's database copy stays across mixed installs", () =>
    mixedPython(String.raw`
plan = install_retention_plan()
assert plan['mode'] == 'propose' and plan['databaseCandidates'] == older and plan['preservedDatabases'] == [], plan
assert plan['databaseBytes'] == 6 * len(older), plan['databaseBytes']
assert install_retention_summary()['databaseBytes'] == plan['databaseBytes']
# The proposal never widens what startup retires without the setting.
assert plan['snapshot']['warmKeep'] == ['5' * 64, '6' * 64] and plan['candidates'] == []
result = retirement_command('inspect-retirement', sixth, '5' * 64)
assert result['reason'] == 'protected-recovery-parent', result
# A manual install over automatic updates moves the kept copy to that install.
W['y'] = '7' * 64
earlier = manifest_for
prior_of = lambda name: 'sixth'
manifest_for = lambda name: sixth if name == 'sixth' else earlier(name)
install('y', 7 * 10 ** 18)
durable(manifest_path, manifest_for('y'))
assert offered() == older + [running] and kept() == {}, (offered(), kept())
assert copy('manual:' + W['y']).exists()
`),
  );

  NodeTest.test("R2: nothing is offered unless the running version's own copy is intact", () =>
    mixedPython(String.raw`
pair = copy(running).parent
unproved = {running: 'running-version-copy-unproved'}
for name in ('state.sqlite', 'state.sqlite-wal', 'environment-id'):
    (pair / name).rename(root / 'saved')
    assert offered() == [] and kept() == unproved, name
    (root / 'saved').rename(pair / name)
os.link(copy(running), root / 'second-link')
assert offered() == [] and kept() == unproved
(root / 'second-link').unlink()
assert offered() == older
journal('6', 6 * 10 ** 18, recoveryReserveCleanup='held')
assert offered() == []
journal('6', 6 * 10 ** 18, recoveryReserveCleanup='released')
assert offered() == older
ready = database_retirement_command(False, [running])
assert database_retirement_command(True, [running], ready['planSha256'])['status'] == 'retired'
assert offered() == [] and kept() == unproved
durable(manifest_path, dict(sixth, generation='bootstrap', transactionId='bootstrap'))
assert offered() == []
`),
  );

  NodeTest.test("R2: a missing or damaged install record keeps every copy", () =>
    mixedPython(String.raw`
previous = transactions / ('5' * 64)
for path in (manual / W['w2'] / 'receipt.json', previous / 'journal.json', previous / 'previous-pair' / 'pair.json'):
    raw, info = path.read_bytes(), path.stat()
    for damage in (None, b'{', b'{}'):
        path.unlink(missing_ok=True)
        if damage is not None: path.write_bytes(damage)
        before = tree()
        held = propose_install_retention()
        assert held['status'] == 'held' and 'databaseCandidates' not in held, (path, damage, held)
        assert tree() == before
    path.write_bytes(raw)
    os.utime(path, ns=(info.st_mtime_ns, info.st_mtime_ns))
assert offered() == older
# Damage confined to one copy keeps that copy without holding the others.
(copy(older[0]).parent / 'state.sqlite-shm').unlink()
(copy(older[4]).parent / 'state.sqlite-wal').rename(root / 'saved')
assert offered() == older[1:4] and kept() == {older[0]: 'unproved', older[4]: 'unproved'}, (offered(), kept())
`),
  );

  NodeTest.test("R2: unresolved installs, live selections and newer copies stay pinned", () =>
    mixedPython(String.raw`
def without(name): return [value for value in older if value != 'manual:' + W[name]]
journal('5', 5 * 10 ** 18, recoveryReserveCleanup='held')
assert offered() == older[:3] and kept() == {'manual:' + W['x']: 'pinned'}, (offered(), kept())
journal('5', 5 * 10 ** 18, recoveryReserveCleanup='released')
assert offered() == older
# A selection for a version no finished install replaced can still be acted on.
pending = updates / 'staging' / 'pending.json'
durable(pending, {'active': dict(manifest_for('w2'), generation='unreplaced')})
assert offered() == without('w2') and kept() == {'manual:' + W['w2']: 'pinned'}, (offered(), kept())
pending.unlink()
saved = manifest_path.with_name(manifest_path.name + '.superseded')
durable(saved, manifest_for('w3')); os.utime(saved, ns=(7 * 10 ** 18,) * 2)
assert offered() == without('w3') and kept() == {'manual:' + W['w3']: 'pinned'}, (offered(), kept())
# A later finished install over the saved version ends its use.
os.utime(saved, ns=(5 * 10 ** 18,) * 2)
assert offered() == older and kept() == {}, (offered(), kept())
durable(saved, dict(manifest_for('w3'), generation='unreplaced')); os.utime(saved, ns=(5 * 10 ** 18,) * 2)
assert offered() == without('w3'), offered()
saved.unlink()
for at in (6 * 10 ** 18, 8 * 10 ** 18):
    stamp('w1', at)
    assert offered() == older[1:], at
`),
  );

  NodeTest.test("R2: after a rollback the version running again keeps its own copy", () =>
    mixedPython(String.raw`
journal('6', 6 * 10 ** 18, phase='rolled-back')
durable(manifest_path, fifth)
assert offered() == older[:4] and kept() == {}, (offered(), kept())
`),
  );

  NodeTest.test("R2: approved cleanup removes automatic and manual copies one at a time", () =>
    fixture(async (root) => {
      const { manifestPath, calls, run } = await automaticRetentionFixture(root, mixedSeed);
      const runtime = NodePath.dirname(manifestPath);
      const files = async (snapshot) => {
        const [store, id] = snapshot.split(":");
        const parent = store === "manual" ? "jones-manual-installs" : "jones-updates/transactions";
        return (await NodeFSP.readdir(NodePath.join(runtime, parent, id, "previous-pair"))).sort();
      };
      const older = ["1", "2", "3", "4"].map((digit) => `manual:${digit.repeat(64)}`);
      older.push(`warm:${"5".repeat(64)}`);
      const running = `warm:${"6".repeat(64)}`;
      const complete = await files(running);
      NodeAssert.strict.ok(complete.includes("state.sqlite"));

      const proposed = await runBoundedInstallRetention({ manifestPath, helper: run });
      NodeAssert.strict.equal(proposed.status, "proposed", JSON.stringify(proposed));
      NodeAssert.strict.equal(proposed.pending.databaseSnapshots, older.length);
      for (const snapshot of older)
        NodeAssert.strict.deepEqual(await files(snapshot), complete, snapshot);

      await NodeFSP.writeFile(
        NodePath.join(root, "userdata", "settings.json"),
        JSON.stringify({ storageCleanup: { installRetention: "retire" } }),
        { mode: 0o600 },
      );
      calls.length = 0;
      const retired = await runBoundedInstallRetention({ manifestPath, helper: run });
      NodeAssert.strict.equal(retired.status, "retired", JSON.stringify(retired));
      NodeAssert.strict.deepEqual(retired.retiredDatabaseSnapshots, older);
      const removals = calls.filter((call) => call === "--retire-database-snapshots");
      NodeAssert.strict.equal(removals.length, older.length);
      for (const snapshot of older)
        NodeAssert.strict.deepEqual(
          await files(snapshot),
          ["database-retirement.json", "environment-id", "pair.json"],
          snapshot,
        );
      NodeAssert.strict.deepEqual(await files(running), complete);
      const again = await runBoundedInstallRetention({ manifestPath, helper: run });
      NodeAssert.strict.equal(again.status, "clean", JSON.stringify(again));
    }),
  );

  for (const drift of ["active rollback", "new pin", "proposal mode"]) {
    NodeTest.test(`R1: automatic database retirement holds on ${drift}`, () =>
      fixture(async (root) => {
        const { manifestPath, calls, run } = await automaticRetentionFixture(
          root,
          String.raw`
enable_retire()
for name in chain[:-1]: previous_of(name).rename(root / name)
`,
        );
        const runtime = NodePath.dirname(manifestPath);
        const manual = NodePath.join(runtime, "jones-manual-installs");
        const active = JSON.parse(await NodeFSP.readFile(manifestPath, "utf8"));
        // Copies retire oldest first, so the drift names the first one.
        const id = "1".repeat(64);
        const rollback = { ...active, generation: id, transactionId: `manual-${id}` };
        const beforeInspect = drift === "proposal mode";
        const helper = async (args) => {
          if (beforeInspect && args[0] === "--inspect-database-retirement") {
            await NodeFSP.writeFile(NodePath.join(root, "userdata", "settings.json"), "{}");
          }
          if (args[0] === "--retire-database-snapshots") {
            if (drift === "active rollback") {
              await NodeFSP.writeFile(manifestPath, JSON.stringify(rollback));
            } else if (drift === "new pin") {
              await NodeFSP.writeFile(`${manifestPath}.superseded`, JSON.stringify(rollback));
              await NodeFSP.utimes(`${manifestPath}.superseded`, 5e9, 5e9);
            }
          }
          return run(args);
        };
        const result = await runBoundedInstallRetention({ manifestPath, helper });
        NodeAssert.strict.equal(result.status, "held", JSON.stringify(result));
        NodeAssert.strict.ok(result.reason.includes(beforeInspect ? "no longer enabled" : id));
        NodeAssert.strict.deepEqual(result.retiredDatabaseSnapshots, []);
        NodeAssert.strict.deepEqual(calls, [
          "--inspect-install-retention",
          "--inspect-database-retirement",
          ...(beforeInspect ? [] : ["--retire-database-snapshots"]),
        ]);
        await NodeAssert.strict.rejects(
          NodeFSP.lstat(NodePath.join(runtime, "jones-database-retirement")),
          { code: "ENOENT" },
        );
        for (const digit of ["1", "2", "3", "4"]) {
          const pair = NodePath.join(manual, digit.repeat(64), "previous-pair");
          NodeAssert.strict.deepEqual((await NodeFSP.readdir(pair)).sort(), [
            "environment-id",
            "pair.json",
            "state.sqlite",
            "state.sqlite-shm",
            "state.sqlite-wal",
          ]);
        }
      }),
    );
  }

  NodeTest.test("R1: automatic bounded GC retires through the real helper, then is a no-op", () =>
    fixture(async (root) => {
      const { manifestPath, calls, run } = await automaticRetentionFixture(root);
      const helper = (args) => {
        if (args[0] === "--retire-database-snapshots")
          NodeAssert.strict.ok(args.includes("--target-hashes"));
        return run(args);
      };
      const gc = () => runBoundedInstallRetention({ manifestPath, helper });
      const rollbackRoot = NodePath.join(root, "runtime", "jones-rollbacks");
      const previous = (id) =>
        id === "bootstrap"
          ? NodePath.join(root, "Jones Code.app.jones-previous-bootstrap")
          : NodePath.join(rollbackRoot, id, "Jones Code.app");
      const ids = ["1", "2", "3", "4"].map((digit) => digit.repeat(64));
      const exists = (path) =>
        NodeFSP.lstat(path).then(
          () => true,
          () => false,
        );

      const proposed = await gc();
      NodeAssert.strict.equal(proposed.status, "proposed");
      NodeAssert.strict.deepEqual(proposed.pending, {
        receipts: 0,
        bundles: 3,
        databaseSnapshots: 3,
      });
      NodeAssert.strict.deepEqual(calls, ["--inspect-install-retention"]);
      NodeAssert.strict.ok(await exists(previous("bootstrap")));

      await NodeFSP.writeFile(
        NodePath.join(root, "userdata", "settings.json"),
        JSON.stringify({ storageCleanup: { installRetention: "retire" } }),
        { mode: 0o600 },
      );
      calls.length = 0;
      const retired = await gc();
      NodeAssert.strict.equal(retired.status, "retired", JSON.stringify(retired));
      NodeAssert.strict.deepEqual([...retired.retiredBundles].sort(), ids.slice(0, 3));
      NodeAssert.strict.deepEqual(
        retired.retiredDatabaseSnapshots,
        ids.slice(0, 3).map((id) => `manual:${id}`),
      );
      NodeAssert.strict.equal(retired.reclaimedBundleBytes, 3003);
      NodeAssert.strict.ok(retired.reclaimedDatabaseBytes > 0);
      NodeAssert.strict.deepEqual(retired.pending, {
        receipts: 0,
        bundles: 0,
        databaseSnapshots: 0,
      });
      for (const id of ["bootstrap", ids[0], ids[1]])
        NodeAssert.strict.equal(await exists(previous(id)), false);
      for (const id of ids.slice(0, 2))
        NodeAssert.strict.equal(await exists(NodePath.join(rollbackRoot, id)), false);
      NodeAssert.strict.ok(await exists(previous(ids[2])), "the newest rollback app stays");
      NodeAssert.strict.ok(
        await exists(
          NodePath.join(
            root,
            "runtime",
            "jones-manual-installs",
            ids[3],
            "previous-pair",
            "state.sqlite",
          ),
        ),
        "the newest rollback database stays",
      );
      await recordInstallRetentionReport(manifestPath, retired, "2026-12-05T00:00:00.000Z");
      const status = JSON.parse(
        await NodeFSP.readFile(
          NodePath.join(root, "runtime", INSTALL_RETENTION_STATUS_FILE),
          "utf8",
        ),
      );
      NodeAssert.strict.equal(status.status, "retired");

      calls.length = 0;
      const again = await gc();
      NodeAssert.strict.equal(again.status, "clean");
      NodeAssert.strict.deepEqual(calls, ["--inspect-install-retention"]);

      await NodeFSP.rename(
        NodePath.join(
          root,
          "runtime",
          "jones-manual-installs",
          ids[3],
          "previous-pair",
          "pair.json",
        ),
        NodePath.join(root, "saved-pair.json"),
      );
      calls.length = 0;
      const held = await gc();
      NodeAssert.strict.equal(held.status, "held");
      NodeAssert.strict.match(held.reason, /lacks its recovery pair/);
      NodeAssert.strict.deepEqual(calls, ["--inspect-install-retention"]);
      NodeAssert.strict.ok(await exists(previous(ids[2])));
    }),
  );

  const renumberSeed = String.raw`
class Renumbered:
    def __init__(self, info): self.info, self.st_dev = info, info.st_dev + 4
    def __getattr__(self, key): return getattr(self.info, key)
def renumber():
    # macOS can give the same volume another device number after a restart.
    def moved(call): return lambda *args, **kwargs: Renumbered(call(*args, **kwargs))
    os.stat, os.lstat, os.fstat = map(moved, (os.stat, os.lstat, os.fstat))
    if hasattr(pathlib, '_NormalAccessor'):  # Python 3.9 (macOS) paths keep their own references.
        pathlib._NormalAccessor.stat, pathlib._NormalAccessor.lstat = staticmethod(os.stat), staticmethod(os.lstat)
def stopped_during(work, reached):
    # Run work in a child that dies at the first moment reached() holds, like a quit or power loss.
    pid = os.fork()
    if pid == 0:
        for name in ('fsync', 'unlink', 'rmdir', 'replace'):
            def patched(call):
                def run(*args, **kwargs):
                    if reached(): os._exit(91)
                    return call(*args, **kwargs)
                return run
            setattr(os, name, patched(getattr(os, name)))
        work()
        os._exit(92)
    assert os.WEXITSTATUS(os.waitpid(pid, 0)[1]) == 91, 'the stop point was never reached'
`;
  const backlogSeed = `${mixedSeed}${renumberSeed}`;
  const backlogPython = (body) => lineagePython(`${backlogSeed}\n${body}`);

  const historySeed = String.raw`
gone = dict(base, generation='manual-lost', transactionId='manual-' + 'e' * 64)
def attempt(expected=gone, at=2 * 10 ** 18, selection=None, target='d' * 64, **fields):
    selection = selection or updates / 'staging' / 'spent.json'
    key = hashlib.sha256((str(selection) + '\n' + 'c' * 64).encode()).hexdigest()
    path = updates / 'attempt-selections' / (key + '.json')
    durable(path, dict({'protocol': 1, 'transactionId': target, 'stagedHandle': 'b' * 64, 'selectionPath': str(selection),
                        'selectionSha256': 'c' * 64, 'expected': expected}, **fields))
    os.utime(path, ns=(at, at))
    return path
def replaces(name, expected):
    # The install stays finished; only the version it replaced left the store.
    pair = manual / W[name] / 'previous-pair' / 'pair.json'
    durable(pair, dict(read(pair), expected=expected))
    rewrite(name, originalManifest=json.dumps(expected))
def held(reason):
    value = propose_install_retention()
    assert value['status'] == 'held' and reason in value['reason'], value
`;

  NodeTest.test(
    "B1: finished records that name vanished installs stop blocking and stay on disk",
    () =>
      backlogPython(String.raw`
${historySeed}
keep = install_retention_plan()['snapshot']['warmKeep']
spent = [attempt(), attempt(target='5' * 64, selection=updates / 'staging' / 'second.json')]
replaces('w1', gone)
before = tree()
plan = install_retention_plan()
assert plan['databaseCandidates'] == older and plan['preservedDatabases'] == [], plan
assert plan['snapshot']['warmKeep'] == keep and plan['candidates'] == []
result = retirement_command('inspect-retirement', sixth, '5' * 64)
assert result['reason'] == 'protected-recovery-parent', result
assert install_retention_summary()['status'] == 'proposed'
assert tree() == before and all(path.exists() for path in spent)
for path in spent: path.unlink()
replaces('w1', dict(base, generation='f' * 64, transactionId='f' * 64))
assert offered() == older
`),
  );

  NodeTest.test("B1: a vanished install still blocks while anything current could use it", () =>
    backlogPython(String.raw`
${historySeed}
stale, manual_gone = 'stale-attempt-selection:', 'Missing manual recovery generation'
staged = updates / 'staging' / 'spent.json'
for variant in (dict(at=6 * 10 ** 18), dict(at=9 * 10 ** 18), dict(expected=sixth), dict(extra=True), dict(protocol=2),
                dict(stagedHandle='short'), dict(selection=root / 'elsewhere.json'),
                dict(expected=dict(gone, environmentId='other'))):
    path = attempt(**variant); held(stale); path.unlink()
path = attempt(); durable(staged, {'active': manifest_for('x')}); held(stale)
staged.unlink(); assert offered() == older
renamed = path.rename(path.with_name('0' * 64 + '.json')); held(stale); renamed.unlink()
# Unreadable is never proof.
path = attempt(); path.write_bytes(b'{'); assert propose_install_retention()['status'] == 'held'; path.unlink()
# Something current names it: the running manifest, a live selection or an unresolved install.
attempt()
durable(manifest_path, dict(sixth, previous=gone)); held(manual_gone); durable(manifest_path, sixth)
durable(staged.with_name('live.json'), {'active': gone}); held(manual_gone); staged.with_name('live.json').unlink()
replaces('w1', gone); rewrite('w1', phase='held'); held(manual_gone); rewrite('w1', phase='launched')
# The record is not older than the running install, or that install is not proved.
stamp('w1', 6 * 10 ** 18); held(manual_gone); stamp('w1', 10 ** 18)
assert offered() == older
durable(manifest_path, dict(sixth, generation='bootstrap', transactionId='bootstrap')); held('missing')
`),
  );

  NodeTest.test("B2: a retirement marker must describe every file it says was removed", () =>
    backlogPython(String.raw`
retire_database('w1')
marker = manual / W['w1'] / 'previous-pair' / DATABASE_RETIREMENT_MARKER
complete = read(marker)
def targets(change): durable(marker, dict(complete, targets=[change(dict(item)) for item in complete['targets']]))
# Released markers without content digests stay accepted.
targets(lambda item: {key: value for key, value in item.items() if key != 'sha256'})
assert offered() == older[1:]
for change in ([lambda item, key=key: {name: value for name, value in item.items() if name != key} for key in ('device', 'inode', 'bytes', 'mode', 'mtimeNs')]
               + [lambda item: dict(item, bytes='2'), lambda item: dict(item, inode=1), lambda item: dict(item, sha256='x'), lambda item: dict(item, note=1)]):
    targets(change)
    before = tree(); value = propose_install_retention()
    assert value['reason'] == 'marker-identity-mismatch:manual:' + W['w1'] + ':targets.state.sqlite', value
    assert tree() == before
durable(marker, complete)
assert offered() == older[1:]
`),
  );

  const stopPoints = {
    "the plan was published":
      "store.exists() and any(path.suffix == '.json' for path in store.iterdir())",
    "the copy was marked": "(pair / DATABASE_RETIREMENT_MARKER).exists()",
    "the file was isolated": "any(pair.glob('.state.sqlite.retiring-*'))",
    "the file was removed":
      "(pair / DATABASE_RETIREMENT_MARKER).exists() and not (pair / 'state.sqlite').exists() and not any(pair.glob('.state.sqlite.retiring-*'))",
  };
  for (const [name, reached] of Object.entries(stopPoints)) {
    NodeTest.test(`B3: a cleanup stopped after ${name} finishes at the next approved start`, () =>
      backlogPython(String.raw`
enable_retire()
snapshot, store = older[4], manifest_path.parent / DATABASE_RETIREMENT_STORE
pair = copy(snapshot).parent
ready = database_retirement_command(False, [snapshot], automatic=True)
def work(): database_retirement_command(True, [snapshot], ready['planSha256'], automatic=True, approved_hashes=ready['targetHashes'])
stopped_during(work, lambda: ${reached})
renumber()
value = propose_install_retention()
assert value['status'] == 'held' and value['resumable'] and value['mode'] == 'retire', value
# Without the standing approval nothing more happens.
durable(live / 'settings.json', {})
before = tree()
try: resume_install_retention()
except RuntimeError as error: assert 'Propose mode' in str(error), str(error)
else: raise AssertionError('cleanup resumed without approval')
assert tree() == before and propose_install_retention()['mode'] == 'propose'
enable_retire()
result = resume_install_retention()
assert result['status'] == 'resumed' and result['effects'] == [snapshot] and result['databaseBytes'] == 6, result
assert sorted(child.name for child in pair.iterdir()) == [DATABASE_RETIREMENT_MARKER, 'environment-id', 'pair.json']
assert offered() == older[:4] and copy(running).exists()
assert resume_install_retention()['effects'] == []
`),
    );
  }

  NodeTest.test("B3: an interrupted copy that is needed again is kept", () =>
    backlogPython(String.raw`
enable_retire()
snapshot = older[4]
ready = database_retirement_command(False, [snapshot], automatic=True)
def work(): database_retirement_command(True, [snapshot], ready['planSha256'], automatic=True, approved_hashes=ready['targetHashes'])
stopped_during(work, lambda: (copy(snapshot).parent / DATABASE_RETIREMENT_MARKER).exists())
durable(manifest_path, fifth)
before = tree()
try: resume_install_retention()
except RuntimeError as error: assert 'no longer matches the running install' in str(error), str(error)
else: raise AssertionError('the running copy was removed')
assert tree() == before and copy(snapshot).exists()
`),
  );

  for (const [size, keep] of [
    ["none", 0],
    ["part", 60],
    ["all", undefined],
  ]) {
    NodeTest.test(`B3: a plan that was never published (${size} written) does not block`, () =>
      backlogPython(String.raw`
enable_retire()
snapshot, store = older[0], manifest_path.parent / DATABASE_RETIREMENT_STORE
plan = database_fresh_plan(sixth, database_selection([snapshot]))
for item in [plan['snapshots'][0]['pairFile']] + plan['snapshots'][0]['targets']: item['device'] = '1'
key = retirement_digest(plan)
store.mkdir()
scratch = database_scratch(store / (key + '.json'), key, 'intent')
scratch.write_bytes(database_record(plan, key, 'intent')[:${keep ?? "None"}])
assert offered() == older
ready = database_retirement_command(False, [snapshot], automatic=True)
assert ready['status'] == 'ready' and ready['planSha256'] != key and scratch.exists(), ready
done = database_retirement_command(True, [snapshot], ready['planSha256'], automatic=True, approved_hashes=ready['targetHashes'])
assert done['status'] == 'retired' and not scratch.exists() and offered() == older[1:], done
for name, raw in (('.' + key + '.json.intent-' + key + '.pending', b'foreign'), ('.' + key + '.json.retired-' + key + '.pending', b'')):
    (store / name).write_bytes(raw)
    assert propose_install_retention()['reason'] == 'database-retirement-pending:' + key, name
    (store / name).unlink()
`),
    );
  }

  for (const [effect, reached] of [
    [
      "bundle",
      "marker.exists() and not (previous_of('w1') / 'Contents' / 'MacOS' / 'Jones').exists()",
    ],
    ["bundle-gone", "marker.exists() and not previous_of('w1').exists()"],
    ["receipt", "marker.exists() and not (lone / 'receipt.json').exists()"],
    ["receipt-gone", "marker.exists() and not lone.exists()"],
  ]) {
    NodeTest.test(`B4: a stopped ${effect} removal finishes, a failed one never repeats`, () =>
      backlogPython(String.raw`
enable_retire()
lone, audit = manual / ('a' * 64), manifest_path.parent / 'jones-install-retention'
if '${effect}'.startswith('receipt'):
    shutil.copytree(manual / W['w1'], lone)
    durable(lone / 'receipt.json', {'protocol': 1, 'operation': 'manual-install', 'transactionId': 'a' * 64, 'phase': 'launched',
                                    'originalManifest': json.dumps(manifest_for(None)), 'pairedState': str(lone / 'previous-pair')})
    os.utime(lone / 'receipt.json', ns=(5 * 10 ** 17,) * 2)
    marker = audit / ('a' * 64 + '.json')
    for name in chain: shutil.rmtree(previous_of(name))
else: marker = audit / (W['w1'] + '.previous-bundle.json')
plan = install_retention_plan()
assert len(plan['candidates']) == ('${effect}'.startswith('receipt')), plan['candidates']
stopped_during(lambda: apply_install_retention(plan), lambda: ${reached})
renumber()
assert read(marker)['status'] == 'intent'
value = propose_install_retention()
assert value['status'] == 'held' and value['resumable'], value
intent = read(marker)
durable(marker, dict(intent, status='held'))
assert 'resumable' not in propose_install_retention()
before = tree()
assert resume_install_retention()['effects'] == [] and tree() == before
durable(marker, intent)
(audit / (marker.name + '.' + '0' * 32)).write_bytes(b'{')
assert resume_install_retention()['effects'] == [marker.stem]
assert read(marker)['status'] == 'removed' and not previous_of('w1').exists() and not lone.exists()
assert (manual / W['w1'] / 'receipt.json').exists() and offered() == older
if '${effect}'.startswith('bundle'): assert read(manual / W['w1'] / MANUAL_BUNDLE_RETIREMENT)['path'] == str(previous_of('w1'))
assert app.exists() and copy(running).exists()
`),
    );
  }

  const rolledBackSeed = String.raw`
def roll_back(digit, prior, at, marked=True, content=b'failed version'):
    # Shapes follow restore_pair: live files move into advanced-state and the saved pair moves back.
    automatic(digit, prior, at)
    directory = transactions / (digit * 64)
    advanced = directory / 'advanced-state'; advanced.mkdir(mode=0o700)
    for name in ('state.sqlite', 'state.sqlite-wal', 'settings.json'): (advanced / name).write_bytes(content)
    durable(advanced / 'retained.json', {'protocol': 1, 'previous': prior})
    for suffix in DATABASE_SUFFIXES: (directory / 'previous-pair' / ('state.sqlite' + suffix)).unlink()
    journal(digit, at, phase='rolled-back', message='Update rolled back: synthetic', **(set_aside(directory, prior) if marked else {}))
    return advanced
`;

  NodeTest.test(
    "B5: a failed version's set-aside database goes only after a later install, under approval",
    () =>
      backlogPython(String.raw`
${rolledBackSeed}
old = roll_back('7', sixth, 7 * 10 ** 18, marked=False)
new = roll_back('8', sixth, 8 * 10 ** 18)
recoveries = manifest_path.parent / 'jones-update-recoveries' / 'earlier' / 'trial'
recoveries.mkdir(parents=True); (recoveries / 'state.sqlite').write_bytes(b'recovered')
plan = install_retention_plan()
assert plan['databaseCandidates'] == older and plan['setAsideCandidates'] == [], plan['setAsideCandidates']
assert plan['uncovered'] == {'copies': 3, 'bytes': 4 * 14 + 9}, plan['uncovered']
ninth = automatic('9', sixth, 9 * 10 ** 18)
durable(manifest_path, ninth)
plan = install_retention_plan()
assert plan['databaseCandidates'] == older + [running], plan['databaseCandidates']
assert [(item['transactionId'], item['bytes']) for item in plan['setAsideCandidates']] == [('8' * 64, 28)], plan['setAsideCandidates']
assert plan['uncovered'] == {'copies': 2, 'bytes': 2 * 14 + 9}, plan['uncovered']
summary = install_retention_summary()
assert summary['setAside'] == 1 and summary['setAsideBytes'] == 28 and summary['keptBytes'] == 6, summary
before = tree()
try: apply_install_retention(plan)
except RuntimeError: pass
else: raise AssertionError('propose mode removed set-aside state')
assert tree() == before
# Anything that no longer matches what the rollback recorded stays.
path = new / 'state.sqlite'; info = path.stat()
path.write_bytes(b'edited version'); assert install_retention_plan()['setAsideCandidates'] == []
path.write_bytes(b'failed version'); os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
enable_retire()
for name in chain:
    if previous_of(name).exists(): shutil.rmtree(previous_of(name))
result = apply_install_retention(install_retention_plan())
assert result['setAside'] == ['8' * 64] and result['reclaimedSetAsideBytes'] == 28, result
assert sorted(child.name for child in new.iterdir()) == ['retained.json', 'settings.json']
assert (old / 'state.sqlite').exists() and (recoveries / 'state.sqlite').exists()
assert install_retention_plan()['setAsideCandidates'] == [] and offered() == older + [running]
`),
  );

  NodeTest.test(
    "B5: a stopped set-aside removal finishes and an unproved running copy keeps it",
    () =>
      backlogPython(String.raw`
${rolledBackSeed}
new = roll_back('8', sixth, 8 * 10 ** 18)
durable(manifest_path, automatic('9', sixth, 9 * 10 ** 18))
enable_retire()
for name in chain: shutil.rmtree(previous_of(name))
own = copy('warm:' + '9' * 64)
own.rename(root / 'saved'); assert install_retention_plan()['setAsideCandidates'] == []
(root / 'saved').rename(own)
plan = install_retention_plan()
stopped_during(lambda: apply_install_retention(plan), lambda: not (new / 'state.sqlite').exists())
assert (new / 'state.sqlite-wal').exists() and propose_install_retention()['resumable']
assert resume_install_retention()['effects'] == ['8' * 64 + '.set-aside']
assert not (new / 'state.sqlite-wal').exists() and own.exists() and install_retention_plan()['setAsideCandidates'] == []
`),
  );

  NodeTest.test("B6: an update that failed before its swap never blocks later cleanup", () =>
    backlogPython(String.raw`
automatic('7', sixth, 7 * 10 ** 18)
directory = transactions / ('7' * 64)
(directory / 'previous-pair' / 'pair.json').unlink()
value = read(directory / 'journal.json'); value.pop('pairedState'); durable(directory / 'journal.json', value)
journal('7', 7 * 10 ** 18, phase='rolled-back')
assert 'Incomplete warm recovery pair' in propose_install_retention()['reason']
journal('7', 7 * 10 ** 18, preEffect={'phase': 'quiescent', 'step': 'pair', 'reason': 'preparation-failed', 'relaunch': 'skipped'}, **set_aside(directory, sixth))
assert offered() == older and install_retention_plan()['setAsideCandidates'] == []
durable(manifest_path, automatic('8', sixth, 8 * 10 ** 18))
plan = install_retention_plan()
assert plan['databaseCandidates'] == older + [running] and [item['bytes'] for item in plan['setAsideCandidates']] == [6], plan
`),
  );

  NodeTest.test(
    "B7: an interrupted app and state retirement finishes after device renumbering",
    () =>
      python(String.raw`
${renumberSeed}
active, identifier, pair, previous = unreferenced_warm()
reserve = pair.parent / 'recovery-reserve.bin'; reserve.write_bytes(b'reserve'); info = reserve.stat()
durable(pair.parent / 'journal.json', dict(read(pair.parent / 'journal.json'),
        recoveryReserves=[{'path': str(reserve), 'bytes': 7, 'device': str(info.st_dev), 'inode': str(info.st_ino)}]))
approved = retirement_command('inspect-retirement', active, identifier)
assert approved['status'] == 'ready', approved
stopped_during(lambda: retirement_command('retire-transaction', active, identifier, approved['planSha256']),
               lambda: (pair.parent / 'retirement-intent.json').exists() and not (pair / 'state.sqlite').exists())
renumber()
again = retirement_command('inspect-retirement', active, identifier)
assert again['status'] == 'ready' and again['reconciliation'] and again['planSha256'] == approved['planSha256'], again
result = retirement_command('retire-transaction', active, identifier, approved['planSha256'])
assert result['status'] == 'retired' and not previous.exists() and not reserve.exists(), result
`),
  );

  NodeTest.test("B7: a settled aborted install stays settled after device renumbering", () =>
    backlogPython(String.raw`
directory = manual / ('a' * 64); directory.mkdir(mode=0o700)
durable(directory / 'receipt.json', {'protocol': 1, 'operation': 'manual-install', 'transactionId': 'a' * 64, 'phase': 'preparing',
        'planSha256': 'c' * 64, 'originalManifest': json.dumps(sixth)})
raw = (directory / 'receipt.json').read_bytes()
retained = {'transactionId': 'a' * 64, 'stoppedAt': 'preparing', 'directoryIdentity': retention_identity(directory), 'receipt': database_file(directory / 'receipt.json'),
            'receiptSha256': hashlib.sha256(raw).hexdigest(), 'reserves': [], 'pair': None, 'incoming': None}
_, record = manual_proof_record(directory, {'retained': retained, 'requestSha256': 'c' * 64})
publish_manual_abort(directory, record)
assert manual_settled(directory) and offered() == older
ready = database_retirement_command(False, [older[0]], automatic=False)
assert ready['status'] == 'ready', ready
renumber()
assert manual_settled(directory)
assert database_retirement_command(False, [older[0]])['status'] == 'ready'
durable(directory / 'receipt.json', dict(json.loads(raw), note=1))
try: assert not manual_settled(directory)
except RuntimeError: pass
`),
  );

  NodeTest.test(
    "B8: after installs, updates, a rollback and a stopped cleanup, one cleanup leaves one copy",
    () =>
      fixture(async (root) => {
        // Four manual installs, automatic updates 5 and 6, an update that rolled back, then update 9.
        const { manifestPath, calls, run } = await automaticRetentionFixture(
          root,
          `${backlogSeed}${historySeed}${rolledBackSeed}${String.raw`
attempt(); replaces('w1', gone)
roll_back('7', sixth, 7 * 10 ** 18, marked=False)
roll_back('8', sixth, 8 * 10 ** 18)
durable(manifest_path, automatic('9', sixth, 9 * 10 ** 18))
enable_retire()
snapshot = older[4]
ready = database_retirement_command(False, [snapshot], automatic=True)
stopped_during(lambda: database_retirement_command(True, [snapshot], ready['planSha256'], automatic=True, approved_hashes=ready['targetHashes']),
               lambda: (copy(snapshot).parent / DATABASE_RETIREMENT_MARKER).exists())
assert copy(snapshot).exists()
`}`,
        );
        const runtime = NodePath.dirname(manifestPath);
        const databases = async () =>
          (await NodeFSP.readdir(runtime, { recursive: true }))
            .filter((name) => name.endsWith("state.sqlite"))
            .sort();
        const warm = (digit) => `jones-updates/transactions/${digit.repeat(64)}`;
        const settings = NodePath.join(root, "userdata", "settings.json");
        const mode = (installRetention) =>
          NodeFSP.writeFile(settings, JSON.stringify({ storageCleanup: { installRetention } }));

        await mode("propose");
        const before = await databases();
        const waiting = await runBoundedInstallRetention({ manifestPath, helper: run });
        NodeAssert.strict.equal(waiting.status, "held", JSON.stringify(waiting));
        NodeAssert.strict.equal(waiting.resumable, true);
        NodeAssert.strict.deepEqual(await databases(), before);

        await mode("retire");
        calls.length = 0;
        const cleaned = await runBoundedInstallRetention({ manifestPath, helper: run });
        NodeAssert.strict.equal(cleaned.status, "retired", JSON.stringify(cleaned));
        NodeAssert.strict.deepEqual(cleaned.retiredDatabaseSnapshots, [
          `warm:${"5".repeat(64)}`,
          ...["1", "2", "3", "4"].map((digit) => `manual:${digit.repeat(64)}`),
          `warm:${"6".repeat(64)}`,
          `set-aside:${"8".repeat(64)}`,
        ]);
        NodeAssert.strict.equal(calls[1], "--resume-install-retention");
        // The running version's copy stays, and so does the state no rollback vouched for.
        NodeAssert.strict.deepEqual(await databases(), [
          `${warm("7")}/advanced-state/state.sqlite`,
          `${warm("9")}/previous-pair/state.sqlite`,
        ]);
        NodeAssert.strict.equal(cleaned.copies.offered, 0);
        NodeAssert.strict.equal(cleaned.copies.uncovered, 1);

        const again = await runBoundedInstallRetention({ manifestPath, helper: run });
        NodeAssert.strict.equal(again.status, "clean", JSON.stringify(again));
      }),
  );

  // A removed receipt takes its copy with it, so it needs the same proof as the copy.
  const wholeReceiptSeed = String.raw`
${historySeed}
def copies(): return sorted(path.parent.parent.name[0] for path in manifest_path.parent.rglob('state.sqlite'))
def cleanup():
    for _ in range(4):
        plan = propose_install_retention()
        if plan.get('status') == 'held' or not (plan['candidates'] or plan['bundleCandidates'] or plan['setAsideCandidates']): return
        apply_install_retention(plan)
enable_retire()
`;
  for (const [name, arrange] of Object.entries({
    "the running copy is damaged": `
replaces('x', gone)
(copy(running).parent / 'state.sqlite-wal').rename(root / 'saved')`,
    "the running install is unresolved": `
shutil.rmtree(updates)
durable(manifest_path, manifest_for('x')); rewrite('x', phase='held', stoppedAt='launch-intent')
replaces('w3', gone)`,
    "the app was replaced by hand twice": `
shutil.rmtree(updates)
adopted = lambda digit: dict(base, generation=digit * 64, transactionId='bootstrap')
durable(manifest_path.with_name(manifest_path.name + '.superseded'), adopted('e'))
durable(manifest_path, adopted('f'))`,
    "a finished install is newer": `
W['y'] = '7' * 64
earlier = manifest_for
prior_of = lambda name: 'sixth'
manifest_for = lambda name: sixth if name == 'sixth' else earlier(name)
install('y', 7 * 10 ** 18)
durable(manifest_path, sixth)`,
  }))
    NodeTest.test(`B9: whole receipts keep every copy while ${name}`, () =>
      backlogPython(String.raw`
${wholeReceiptSeed}${arrange}
before = copies()
cleanup()
assert len(before) >= 4 and copies() == before, (before, copies())
`),
    );

  NodeTest.test("B9: a gap in the lineage never lets startup retire a copy under Propose", () =>
    backlogPython(String.raw`
${historySeed}
W['y'] = '7' * 64
earlier = manifest_for
prior_of = lambda name: 'sixth' if name == 'y' else chain[chain.index(name) - 1] if chain.index(name) else None
manifest_for = lambda name: sixth if name == 'sixth' else earlier(name)
install('y', 7 * 10 ** 18)
ninth = automatic('9', manifest_for('y'), 9 * 10 ** 18)
durable(manifest_path, ninth)
replaces('y', gone)
for path in (updates / 'attempt-selections').iterdir():
    if read(path)['transactionId'][0] in '56': path.unlink()
assert install_retention_plan()['mode'] == 'propose'
assert install_retention_plan()['snapshot']['warmKeep'] == [digit * 64 for digit in '569']
for digit in '56':
    result = retirement_command('inspect-retirement', ninth, digit * 64)
    assert result['status'] != 'ready', result
`),
  );

  for (const [resumed, reader] of [
    [false, "database_target_digest"],
    [true, "database_target_digest"],
    [false, "database_stream_digest"],
    [true, "database_stream_digest"],
  ])
    NodeTest.test(
      `B9: choosing Propose during ${reader} stops ${resumed ? "a resumed" : "a fresh"} removal`,
      () =>
        backlogPython(String.raw`
enable_retire()
snapshot = older[4]
pair = copy(snapshot).parent
ready = database_retirement_command(False, [snapshot], automatic=True)
def work(): return database_retirement_command(True, [snapshot], ready['planSha256'], automatic=True, approved_hashes=ready['targetHashes'])
if ${resumed ? "True" : "False"}: stopped_during(work, lambda: (pair / DATABASE_RETIREMENT_MARKER).exists())
real = ${reader}
def withdrawn(path, metadata):
    if '${reader}' == 'database_stream_digest' and not any(pair.glob('.state.sqlite.retiring-*')): return real(path, metadata)
    durable(live / 'settings.json', {'storageCleanup': {'installRetention': 'propose'}})
    return real(path, metadata)
${reader} = withdrawn
if ${resumed ? "True" : "False"}:
    try: resume_install_retention()
    except RuntimeError as error: assert 'retirement-approval-withdrawn' in str(error), str(error)
    else: raise AssertionError('the removal ignored the withdrawn approval')
else:
    result = work()
    assert result['reason'] == 'retirement-approval-withdrawn', result
assert copy(snapshot).exists()
${reader} = real
# Settings that cannot be read are not an approval either.
enable_retire()
def unreadable(path, metadata):
    if '${reader}' == 'database_stream_digest' and not any(pair.glob('.state.sqlite.retiring-*')): return real(path, metadata)
    (live / 'settings.json').write_bytes(b'{')
    return real(path, metadata)
${reader} = unreadable
try: resume_install_retention()
except RuntimeError as error: assert 'retirement-approval-withdrawn' in str(error), str(error)
else: raise AssertionError('the removal ignored unreadable settings')
assert copy(snapshot).exists()
${reader} = real
durable(live / 'settings.json', {'storageCleanup': {'installRetention': 'propose'}})
value = propose_install_retention()
assert value['status'] == 'held' and value['resumable'] and value['mode'] == 'propose', value
enable_retire()
assert resume_install_retention()['effects'] == [snapshot] and not copy(snapshot).exists()
`),
    );

  NodeTest.test("B9: the size of a copy left alone never stops an approved removal", () =>
    backlogPython(String.raw`
enable_retire()
recovery = manifest_path.parent / 'jones-update-recoveries' / 'one'; recovery.mkdir(parents=True)
(recovery / 'statev2.sqlite').write_bytes(b'a')
plan, publish = install_retention_plan(), durable
def growing(path, value, exclusive=False):
    publish(path, value, exclusive)
    with open(recovery / 'statev2.sqlite', 'ab') as stream: stream.write(b'b')
durable = growing
assert len(apply_install_retention(plan)['bundles']) == len(plan['bundleCandidates']) > 0
durable = publish
assert propose_install_retention().get('status') != 'held' and (recovery / 'statev2.sqlite').exists()
`),
  );

  for (const [name, target, linked] of [
    ["a removal record", "status", true],
    ["a bundle marker", "effect", true],
    ["a bundle marker before its name", "effect", false],
  ])
    NodeTest.test(`B9: a stop while publishing ${name} finishes at the next start`, () =>
      backlogPython(String.raw`
enable_retire()
plan = install_retention_plan()
pid = os.fork()
if pid == 0:
    publish = durable
    def stopping(path, value, exclusive=False):
        if exclusive and value.get('effect') == ('previous-bundle' if '${target}' == 'status' else 'previous-bundle-retired'):
            scratch = path.with_name(path.name + '.' + 'a' * 32)
            publish(scratch, value)
            if ${linked ? "True" : "False"}: os.link(scratch, path)
            os._exit(91)
        publish(path, value, exclusive)
    durable = stopping
    apply_install_retention(plan)
    os._exit(92)
assert os.WEXITSTATUS(os.waitpid(pid, 0)[1]) == 91
value = propose_install_retention()
assert value['status'] == 'held' and value['resumable'], value
before = tree(); durable(live / 'settings.json', {})
try: resume_install_retention()
except (RuntimeError, SelectionRefused): pass
assert {key: item for key, item in tree().items() if 'userdata' not in key} == {key: item for key, item in before.items() if 'userdata' not in key}
enable_retire()
first = plan['bundleCandidates'][0]
assert resume_install_retention()['effects'] == [first['transactionId'] + '.previous-bundle']
assert not pathlib.Path(first['path']).exists() and propose_install_retention().get('status') != 'held'
assert not any(durable_scratch(path) for path in manifest_path.parent.rglob('*')) and offered() == older
`),
    );

  const loneSeed = String.raw`
def lone(letter, at, change=lambda pair: None, expected=None):
    directory = manual / (letter * 64); directory.mkdir()
    expected = expected or manifest_for(None)
    pair_state(expected, directory / 'previous-pair')
    durable(directory / 'receipt.json', {'protocol': 1, 'operation': 'manual-install', 'transactionId': letter * 64, 'phase': 'launched',
                                         'originalManifest': json.dumps(expected), 'pairedState': str(directory / 'previous-pair')})
    change(directory / 'previous-pair')
    os.utime(directory / 'receipt.json', ns=(at, at))
    return directory
`;

  NodeTest.test("B9: a whole receipt goes only when its own copy is proved too", () =>
    backlogPython(String.raw`
${wholeReceiptSeed}${loneSeed}
unproved = [
    lone('a', 5 * 10 ** 17, expected=dict(manifest_for(None), environmentId='before-reset')),
    lone('b', 6 * 10 ** 17, lambda pair: (pair / 'state.sqlite-wal').unlink()),
    lone('c', 7 * 10 ** 17, lambda pair: (pair / 'state.sqlite').rename(pair / 'state.sqlite.saved-by-hand')),
]
proved = lone('d', 8 * 10 ** 17)
assert [value['transactionId'] for value in install_retention_plan()['candidates']] == ['d' * 64]
cleanup()
assert all(path.exists() for path in unproved) and not proved.exists()
`),
  );

  NodeTest.test("B9: a receipt removal stopped after its copy still finishes", () =>
    backlogPython(
      String.raw`
${wholeReceiptSeed}${loneSeed}
directory = lone('d', 5 * 10 ** 17)
for name in chain: shutil.rmtree(previous_of(name))
plan = install_retention_plan()
remove_retention_tree = lambda path, identity, links=False: ((path / 'previous-pair' / 'state.sqlite').unlink(), os._exit(91))
pid = os.fork()
if pid == 0: apply_install_retention(plan); os._exit(92)
assert os.WEXITSTATUS(os.waitpid(pid, 0)[1]) == 91 and (directory / 'receipt.json').exists()
remove_retention_tree = finish_tree
value = propose_install_retention()
assert value['status'] == 'held' and value['resumable'], value
assert resume_install_retention()['effects'] == ['d' * 64] and not directory.exists()
assert offered() == older
`.replace(
        "remove_retention_tree = lambda",
        "finish_tree = remove_retention_tree\nremove_retention_tree = lambda",
      ),
    ),
  );

  for (const effect of ["bundle", "receipt"])
    for (const [name, change] of Object.entries({
      "a setting is saved":
        "durable(live / 'settings.json', {'storageCleanup': {'installRetention': 'retire'}, 'theme': 'dark'})",
      "a download finishes":
        "durable(updates / 'staging' / 'fresh.json', {'active': read(manifest_path), 'app': {'handle': 'f' * 64}})",
      "Propose is chosen": "durable(live / 'settings.json', {})",
      "a recovery check runs": "(transactions / '.jones-recovery-probe-x').mkdir(exist_ok=True)",
    }))
      for (const [moment, seam] of [
        ["before", "retention_effects"],
        ["during", "remove_retention_tree"],
      ])
        NodeTest.test(`B9: cleanup never sticks when ${name} ${moment} a ${effect} removal`, () =>
          backlogPython(String.raw`
${wholeReceiptSeed}${loneSeed}
target = previous_of('w1')
if '${effect}' == 'receipt':
    target = lone('d', 5 * 10 ** 17)
    for name in chain: shutil.rmtree(previous_of(name))
plan, real, busy = install_retention_plan(), ${seam}, []
audit = manifest_path.parent / 'jones-install-retention'
def during(*args, **kwargs):
    # The first comparison after the intent is published, or the removal itself.
    if not busy and audit.exists() and any(read(path)['status'] == 'intent' for path in audit.iterdir()):
        busy.append(True)
        ${change}
        if '${moment}' == 'before': raise RuntimeError('changed')
    return real(*args, **kwargs)
${seam} = during
try: result = apply_install_retention(plan)
except RuntimeError as error: assert '${moment}' == 'before' and str(error) == 'changed', str(error)
else: assert '${moment}' == 'during' and len(result['bundles'] + result['transactions']) == 1, result
${seam} = real
assert busy and target.exists() == ('${moment}' == 'before')
probe = transactions / '.jones-recovery-probe-x'
if probe.exists(): probe.rmdir()
enable_retire()
value = propose_install_retention()
assert value.get('status') != 'held', value
cleanup()
assert not target.exists() and offered() == older
`),
        );

  NodeTest.test(
    "#1067: explicit operator attestation reconciles an externally removed recovery pair and preserves protections",
    () =>
      lineagePython(String.raw`
${renumberSeed}
# w3 is pinned by .superseded, and its previous-pair was deleted outside the helper.
durable(manifest_path.with_name(manifest_path.name + '.superseded'), manifest_for('w3'))
# Add held and failed receipts that must remain rooted and protected throughout.
held_id, failed_id = 'a' * 64, 'b' * 64
for identifier, phase in ((held_id, 'held'), (failed_id, 'failed')):
    directory = manual / identifier
    directory.mkdir(mode=0o700)
    durable(directory / 'receipt.json', {'protocol': 1, 'operation': 'manual-install', 'transactionId': identifier,
                                         'phase': phase, 'originalManifest': json.dumps(manifest_for(None))})
shutil.rmtree(manual / W['w3'] / 'previous-pair')
before = tree()
blocked = propose_install_retention()
assert blocked['status'] == 'held' and W['w3'] in blocked['reason'] and 'lacks its recovery pair' in blocked['reason'], blocked
assert tree() == before
# Operator inspects and applies explicit attestation bound to receipt digest and identities.
ready = pair_attestation_command(W['w3'], apply=False)
assert ready['status'] == 'ready' and ready['transactionId'] == W['w3'] and database_hex(ready['planSha256']), ready
refused = pair_attestation_command(W['w3'], plan_sha256='0' * 64, apply=True)
assert refused['status'] == 'refused' and refused['reason'] == 'plan-changed', refused
assert not (manual / W['w3'] / MANUAL_PAIR_ATTESTATION).exists()
attested = pair_attestation_command(W['w3'], plan_sha256=ready['planSha256'], apply=True)
assert attested['status'] == 'attested' and attested['planSha256'] == ready['planSha256'], attested
assert pair_attestation_command(W['w3'], apply=False)['status'] == 'attested'
assert pair_attestation_command(W['w3'], plan_sha256=ready['planSha256'], apply=True)['status'] == 'attested'
# Propose now succeeds, plans unrelated intact generations, and keeps active-rollback, pins, and held/failed roots.
plan = propose_install_retention()
assert plan.get('status') is None and plan['rollbackAnchor'] == 'manual-' + W['x'], plan
assert plan['keptBytes'] > 0
assert sorted(plan['databaseCandidates']) == sorted(['manual:' + W['w1'], 'manual:' + W['w2']]), plan
assert plan['preservedDatabases'] == [], plan['preservedDatabases']
assert bundle_ids(plan) == sorted([W['w1'], W['w2']]), plan['bundleCandidates']
for keep_id in (W['x'], W['w3'], held_id, failed_id):
    assert keep_id in plan['keep'], (keep_id, plan['keep'])
assert any(r['transactionId'] == W['w3'] and r.get('pairAttestationSha256') == attested['attestationSha256']
           for r in plan['snapshot']['records']), plan['snapshot']['records']
# Volume device renumbering preserves attestation validity, command idempotency, and scratch recovery.
renumber()
assert propose_install_retention().get('status') is None
assert pair_attestation_command(W['w3'], apply=False)['status'] == 'attested'
assert pair_attestation_command(W['w3'], plan_sha256=ready['planSha256'], apply=True)['status'] == 'attested'
renum_scratch = manual / W['w3'] / (MANUAL_PAIR_ATTESTATION + '.' + '9' * 32)
os.link(manual / W['w3'] / MANUAL_PAIR_ATTESTATION, renum_scratch)
renum_ready = pair_attestation_command(W['w3'], apply=False)
assert renum_ready['status'] == 'ready' and renum_ready['planSha256'] == ready['planSha256'] and renum_scratch.exists(), renum_ready
assert pair_attestation_command(W['w3'], plan_sha256=renum_ready['planSha256'], apply=True)['status'] == 'attested'
assert not renum_scratch.exists() and propose_install_retention().get('status') is None
# Database retirement still refuses while held/failed manual receipts remain unsettled.
enable_retire()
assert database_retirement_command(False, ['manual:' + W['w1']], automatic=True)['reason'] == 'reconciliation-required'
assert (manual / held_id / 'receipt.json').exists() and (manual / failed_id / 'receipt.json').exists()
# Once unrelated held/failed receipts are cleared, automatic database retirement succeeds for w1/w2 while keeping w3 & x protected.
shutil.rmtree(manual / held_id); shutil.rmtree(manual / failed_id)
for name in ('w1', 'w2'):
    snapshot = 'manual:' + W[name]
    inspected = database_retirement_command(False, [snapshot], automatic=True)
    assert inspected['status'] == 'ready', inspected
    retired = database_retirement_command(True, [snapshot], inspected['planSha256'], automatic=True, approved_hashes=inspected['targetHashes'])
    assert retired['status'] == 'retired', retired
assert (manual / W['x'] / 'previous-pair' / 'state.sqlite').exists()
assert previous_of('w3').exists() and previous_of('x').exists()
`),
  );

  NodeTest.test(
    "#1067: attestation refuses protected generations, intact pairs, and detects tampering",
    () =>
      lineagePython(String.raw`
# Intact pair is refused.
intact = pair_attestation_command(W['w2'], apply=False)
assert intact['status'] == 'refused' and intact['reason'] == 'previous-pair-present', intact
# Empty previous-pair directory is also refused.
for child in list((manual / W['w2'] / 'previous-pair').iterdir()): child.unlink()
empty_dir = pair_attestation_command(W['w2'], apply=False)
assert empty_dir['status'] == 'refused' and empty_dir['reason'] == 'previous-pair-present', empty_dir
shutil.rmtree(manual / W['w2'] / 'previous-pair')
# Restore w2's pair temporarily so active-rollback check isolates W['x'] cleanly.
pair_state(manifest_for('w1'), manual / W['w2'] / 'previous-pair')
# Active rollback is refused by the command AND rejected even if hand-written on disk.
shutil.rmtree(manual / W['x'] / 'previous-pair')
active_refused = pair_attestation_command(W['x'], apply=False)
assert active_refused['status'] == 'refused' and active_refused['reason'] == 'active-rollback-protected', active_refused
x_dir = manual / W['x']
x_raw = (x_dir / 'receipt.json').read_bytes()
durable(x_dir / MANUAL_PAIR_ATTESTATION, {
    'protocol': 1, 'operation': 'install-retention', 'effect': 'previous-pair-removed-externally', 'store': 'manual',
    'transactionId': W['x'], 'receiptSha256': hashlib.sha256(x_raw).hexdigest(),
    'directoryIdentity': retention_identity(x_dir), 'receiptIdentity': (x_dir / 'receipt.json').lstat().st_ino,
})
held_active = propose_install_retention()
assert held_active['status'] == 'held' and W['x'] in held_active['reason'] and 'lacks its recovery pair' in held_active['reason'], held_active
(x_dir / MANUAL_PAIR_ATTESTATION).unlink()
pair_state(manifest_for('w3'), x_dir / 'previous-pair')
shutil.rmtree(manual / W['w2'] / 'previous-pair')
# Held/failed receipt and recoveryReserveCleanup=held receipt are refused by command and rejected on disk.
for phase_id, fields, expected_reason in (
    ('c' * 64, {'phase': 'held'}, 'receipt-not-launched'),
    ('d' * 64, {'phase': 'failed'}, 'receipt-not-launched'),
    ('e' * 64, {'phase': 'launched', 'recoveryReserveCleanup': 'held'}, 'recovery-reserve-cleanup-held'),
):
    directory = manual / phase_id
    directory.mkdir(mode=0o700)
    durable(directory / 'receipt.json', dict({'protocol': 1, 'operation': 'manual-install', 'transactionId': phase_id,
                                              'originalManifest': json.dumps(manifest_for(None))}, **fields))
    res = pair_attestation_command(phase_id, apply=False)
    assert res['status'] == 'refused' and res['reason'] == expected_reason, (phase_id, res)
    raw = (directory / 'receipt.json').read_bytes()
    durable(directory / MANUAL_PAIR_ATTESTATION, {
        'protocol': 1, 'operation': 'install-retention', 'effect': 'previous-pair-removed-externally', 'store': 'manual',
        'transactionId': phase_id, 'receiptSha256': hashlib.sha256(raw).hexdigest(),
        'directoryIdentity': retention_identity(directory), 'receiptIdentity': (directory / 'receipt.json').lstat().st_ino,
    })
    held_prot = propose_install_retention()
    assert held_prot['status'] == 'held' and ('pair-attestation-mismatch:manual:' + phase_id + ':receipt') in held_prot['reason'], (phase_id, held_prot)
    shutil.rmtree(directory)
# Validly attest w2, then verify tampering, copying, pair recreation, and rollback-to-w2 all hold.
ready = pair_attestation_command(W['w2'], apply=False)
assert ready['status'] == 'ready', ready
assert pair_attestation_command(W['w2'], plan_sha256=ready['planSha256'], apply=True)['status'] == 'attested'
marker_path = manual / W['w2'] / MANUAL_PAIR_ATTESTATION
saved_marker = marker_path.read_bytes()
# 1. Recreating previous-pair invalidates attestation.
(manual / W['w2'] / 'previous-pair').mkdir(mode=0o700)
h = propose_install_retention()
assert h['status'] == 'held' and ('pair-attestation-mismatch:manual:' + W['w2'] + ':previousPair.present') in h['reason'], h
(manual / W['w2'] / 'previous-pair').rmdir()
# 2. Tampering with extra key, bool protocol, symlink, hardlink, or directory holds.
durable(marker_path, dict(read(marker_path), extra=True))
h = propose_install_retention()
assert h['status'] == 'held' and ('pair-attestation-mismatch:manual:' + W['w2'] + ':schema') in h['reason'], h
durable(marker_path, dict(read(marker_path), protocol=True))
marker_val = read(marker_path); marker_val.pop('extra', None)
durable(marker_path, marker_val)
h = propose_install_retention()
assert h['status'] == 'held' and ('pair-attestation-mismatch:manual:' + W['w2'] + ':protocol') in h['reason'], h
marker_path.unlink()
outside = root / 'outside-attestation.json'; outside.write_bytes(saved_marker)
marker_path.symlink_to(outside)
h = propose_install_retention()
assert h['status'] == 'held' and ('pair-attestation-mismatch:manual:' + W['w2'] + ':marker') in h['reason'], h
marker_path.unlink()
os.link(outside, marker_path)
h = propose_install_retention()
assert h['status'] == 'held' and ('pair-attestation-mismatch:manual:' + W['w2'] + ':marker') in h['reason'], h
marker_path.unlink(); outside.unlink()
marker_path.mkdir(mode=0o700)
h = propose_install_retention()
assert h['status'] == 'held' and ('pair-attestation-mismatch:manual:' + W['w2'] + ':marker') in h['reason'], h
marker_path.rmdir()
marker_path.write_bytes(saved_marker)
# 3. Copying attestation to w3 (after deleting w3's pair) fails transactionId check.
shutil.rmtree(manual / W['w3'] / 'previous-pair')
(manual / W['w3'] / MANUAL_PAIR_ATTESTATION).write_bytes(saved_marker)
h = propose_install_retention()
assert h['status'] == 'held' and ('pair-attestation-mismatch:manual:' + W['w3'] + ':transactionId') in h['reason'], h
(manual / W['w3'] / MANUAL_PAIR_ATTESTATION).unlink()
pair_state(manifest_for('w2'), manual / W['w3'] / 'previous-pair')
# 4. In-place receipt.json edit (same inode) fails receiptSha256; replacing receipt.json (same bytes, new inode) fails receiptIdentity.
w2_receipt = manual / W['w2'] / 'receipt.json'
w2_raw = w2_receipt.read_bytes()
with open(w2_receipt, 'r+b') as stream:
    edited = json.dumps(dict(json.loads(w2_raw), note='edited'), sort_keys=True).encode()
    stream.seek(0); stream.write(edited); stream.truncate()
h = propose_install_retention()
assert h['status'] == 'held' and ('pair-attestation-mismatch:manual:' + W['w2'] + ':receiptSha256') in h['reason'], h
with open(w2_receipt, 'r+b') as stream:
    stream.seek(0); stream.write(w2_raw); stream.truncate()
assert propose_install_retention().get('status') is None
w2_receipt.rename(root / 'saved-w2-receipt')
w2_receipt.write_bytes(w2_raw)
h = propose_install_retention()
assert h['status'] == 'held' and ('pair-attestation-mismatch:manual:' + W['w2'] + ':receiptIdentity') in h['reason'], h
w2_receipt.unlink()
(root / 'saved-w2-receipt').rename(w2_receipt)
assert propose_install_retention().get('status') is None
# 4b. Interrupted attestation scratch recovery (pre-link and post-link) in default Propose mode:
# inspect stays read-only and returns ready, wrong plan_sha256 refuses without mutating disk, and rogue/multi-dot scratches are refused.
pre_scratch = manual / W['w2'] / (MANUAL_PAIR_ATTESTATION + '.' + '1' * 32)
marker_path.unlink()
pre_scratch.write_bytes(b'{')
assert propose_install_retention()['status'] == 'held'
inspect_pre = pair_attestation_command(W['w2'], apply=False)
assert inspect_pre['status'] == 'ready' and inspect_pre['planSha256'] == ready['planSha256'] and pre_scratch.exists(), inspect_pre
wrong_pre = pair_attestation_command(W['w2'], plan_sha256='0' * 64, apply=True)
assert wrong_pre['status'] == 'refused' and wrong_pre['reason'] == 'plan-changed' and pre_scratch.exists(), wrong_pre
assert propose_install_retention()['status'] == 'held'
retry_pre = pair_attestation_command(W['w2'], plan_sha256=inspect_pre['planSha256'], apply=True)
assert retry_pre['status'] == 'attested' and not pre_scratch.exists(), retry_pre
assert propose_install_retention().get('status') is None
post_scratch = manual / W['w2'] / (MANUAL_PAIR_ATTESTATION + '.' + '2' * 32)
os.link(marker_path, post_scratch)
assert propose_install_retention()['status'] == 'held'
inspect_post = pair_attestation_command(W['w2'], apply=False)
assert inspect_post['status'] == 'ready' and inspect_post['planSha256'] == ready['planSha256'] and post_scratch.exists(), inspect_post
wrong_post = pair_attestation_command(W['w2'], plan_sha256='0' * 64, apply=True)
assert wrong_post['status'] == 'refused' and wrong_post['reason'] == 'plan-changed' and post_scratch.exists(), wrong_post
assert propose_install_retention()['status'] == 'held'
retry_post = pair_attestation_command(W['w2'], plan_sha256=inspect_post['planSha256'], apply=True)
assert retry_post['status'] == 'attested' and not post_scratch.exists(), retry_post
assert propose_install_retention().get('status') is None
# Multi-dot unrelated filename and rogue hardlink are refused without unlinking.
multidot = manual / W['w2'] / (MANUAL_PAIR_ATTESTATION + '.unrelated.json.' + '4' * 32)
multidot.write_text('{}')
multi_res = pair_attestation_command(W['w2'], plan_sha256=ready['planSha256'], apply=True)
assert multi_res['status'] == 'refused' and multi_res['reason'] == 'unknown-payload' and multidot.exists(), multi_res
multidot.unlink()
rogue_target = root / 'unrelated.txt'; rogue_target.write_text('keep')
rogue_scratch = manual / W['w2'] / (MANUAL_PAIR_ATTESTATION + '.' + '3' * 32)
os.link(rogue_target, rogue_scratch)
rogue_res = pair_attestation_command(W['w2'], plan_sha256=ready['planSha256'], apply=True)
assert rogue_res['status'] == 'refused' and rogue_res['reason'] == 'unknown-payload' and rogue_scratch.exists(), rogue_res
rogue_scratch.unlink(); rogue_target.unlink()
# 5. Detached unreferenced receipt newer than anchor stays in keep even when attested.
detached_id = 'f' * 64
detached_dir = manual / detached_id
detached_dir.mkdir(mode=0o700)
durable(detached_dir / 'receipt.json', {'protocol': 1, 'operation': 'manual-install', 'transactionId': detached_id,
                                        'phase': 'launched', 'originalManifest': json.dumps(manifest_for(None))})
os.utime(detached_dir / 'receipt.json', ns=(9 * 10 ** 18, 9 * 10 ** 18))
det_ready = pair_attestation_command(detached_id, apply=False)
assert det_ready['status'] == 'ready', det_ready
assert pair_attestation_command(detached_id, plan_sha256=det_ready['planSha256'], apply=True)['status'] == 'attested'
plan = propose_install_retention()
assert plan.get('status') is None and detached_id in plan['keep'] and all(c['transactionId'] != detached_id for c in plan['candidates']), plan
# 6. Rolling active back to an attested generation still holds active-rollback.
durable(manifest_path, manifest_for('w2'))
h = propose_install_retention()
assert h['status'] == 'held' and W['w2'] in h['reason'] and 'lacks its recovery pair' in h['reason'], h
`),
  );

  NodeTest.test(
    "#1067: CLI --inspect-pair-attestation and --attest-pair-removed enforce lock, args, and end-to-end flow",
    () =>
      fixture(async (root) => {
        const helper = NodePath.join(root, "helper.py");
        if (NodeProcess.platform !== "linux") {
          await NodeFSP.writeFile(helper, jonesNativeHelperSource.replace(platformGuard, "\n"));
        }
        await runHelperPython(
          `${lineageSeed}\n` +
            String.raw`
helper = sys.argv[2]
durable(manifest_path.with_name(manifest_path.name + '.superseded'), manifest_for('w3'))
shutil.rmtree(manual / W['w3'] / 'previous-pair')
def run_cli(*args):
    if '_run_helper_cli_result' in globals():
        return _run_helper_cli_result([helper, '--manifest', str(manifest_path)] + list(args), 20)
    return subprocess.run([sys.executable, '-B', helper, '--manifest', str(manifest_path)] + list(args), capture_output=True, text=True, timeout=20)
# Busy activation lock returns JSON refused/busy.
busy = run_cli('--inspect-pair-attestation', W['w3'])
assert busy.returncode == 0 and json.loads(busy.stdout) == {'protocol': 1, 'operation': 'pair-attestation', 'transactionId': W['w3'], 'status': 'refused', 'reason': 'busy'}, (busy.stdout, busy.stderr)
lock.close()
# Misused CLI flags (including empty string) fail with exit code 2.
for bad in (
    ['--inspect-pair-attestation', ''],
    ['--attest-pair-removed', ''],
    ['--inspect-pair-attestation', 'not-hex'],
    ['--inspect-pair-attestation', W['w3'], '--plan-sha256', '0' * 64],
    ['--attest-pair-removed', W['w3']],
    ['--attest-pair-removed', W['w3'], '--plan-sha256', 'short'],
    ['--attest-pair-removed', W['w3'], '--plan-sha256', '0' * 64, '--fix'],
):
    res = run_cli(*bad)
    assert res.returncode == 2, (bad, res.returncode, res.stdout, res.stderr)
# Before attestation, --inspect-install-retention holds naming W['w3'].
held = json.loads(run_cli('--inspect-install-retention').stdout)
assert held['status'] == 'held' and W['w3'] in held['reason'], held
# Read-only --inspect-pair-attestation does not mutate unrelated runtime scratch files.
runtime_scratch = manifest_path.with_name(manifest_path.name + '.' + 'a' * 32)
runtime_scratch.write_text('{}')
inspected = json.loads(run_cli('--inspect-pair-attestation', W['w3']).stdout)
assert inspected['status'] == 'ready' and inspected['transactionId'] == W['w3'], inspected
assert runtime_scratch.exists()
runtime_scratch.unlink()
applied = json.loads(run_cli('--attest-pair-removed', W['w3'], '--plan-sha256', inspected['planSha256']).stdout)
assert applied['status'] == 'attested' and applied['planSha256'] == inspected['planSha256'], applied
plan = json.loads(run_cli('--inspect-install-retention').stdout)
assert plan.get('status') is None and plan['rollbackAnchor'] == 'manual-' + W['x'], plan
assert sorted(plan['databaseCandidates']) == sorted(['manual:' + W['w1'], 'manual:' + W['w2']]), plan
doctor = json.loads(run_cli('--install-doctor').stdout)
assert doctor['status'] == 'clean' and doctor['installRetention']['status'] == 'proposed', doctor
`,
          [root, helper],
          60000,
        );
      }),
  );
});
