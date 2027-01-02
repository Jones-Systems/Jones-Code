import { jonesIdentityBootstrapSource, jonesSigningSource } from "./jonesSigningSource.ts";
import { jonesPairedStateSource } from "./jonesPairedStateSource.ts";

/** Kept outside the app bundle before handoff so quitting Electron cannot stop activation. */
export const jonesNativeHelperSource = String.raw`#!/usr/bin/env python3
import argparse, contextlib, errno, fcntl, hashlib, json, os, pathlib, signal, sqlite3, subprocess, sys, time, uuid, shutil, stat, plistlib, struct

PROTOCOL = 1
STARTUP_GATE_PROTOCOL = 1
SETTINGS = ('settings.json', 'desktop-settings.json', 'client-settings.json', 'saved-environments.json', 'environment-id')
TRANSIENT_PROFILE = {'SingletonLock', 'SingletonCookie', 'SingletonSocket'}
RECOVERY_HEADROOM = 256 * 1024 * 1024

${jonesSigningSource}

def read(path):
    with open(path, 'r', encoding='utf8') as stream:
        return json.load(stream)

def durable(path, value, exclusive=False):
    path = pathlib.Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    scratch = path.with_name(path.name + '.' + uuid.uuid4().hex)
    try:
        with open(scratch, 'x', encoding='utf8') as stream:
            os.chmod(scratch, 0o600)
            json.dump(value, stream, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        if exclusive:
            os.link(scratch, path)
            scratch.unlink()
        else:
            os.replace(scratch, path)
        descriptor = os.open(path.parent, os.O_RDONLY)
        try: os.fsync(descriptor)
        finally: os.close(descriptor)
    finally:
        if scratch.exists(): scratch.unlink()

def durable_scratch(path):
    # A stopped writer can leave this scratch beside the record; only the record is evidence.
    stem, _, suffix = path.name.rpartition('.')
    return stem.endswith('.json') and len(suffix) == 32 and all(c in '0123456789abcdef' for c in suffix)

def selection_name(name):
    return len(name) == 110 and name[40] == '-' and name.endswith('.json') and all(c in '0123456789abcdef' for c in name[:40] + name[41:105])

def drop_scratch_name(path, info):
    # A write that stopped just after it named the finished file leaves the name it was written under.
    # Any other second name stays, and the file stays refused.
    if info.st_nlink == 2:
        for scratch in list(path.parent.iterdir()):
            if durable_scratch(scratch) and scratch.name.rpartition('.')[0] == path.name and os.path.samestat(scratch.lstat(), info):
                scratch.unlink()
                sync_parent(path)
    return path.lstat().st_nlink == 1

def clear_interrupted_writes():
    # Most writers hold the activation lock, so under that lock they are gone. The app and its server
    # write some records without it, and write one again when it is cleared away unfinished.
    # Whatever is not exactly such a leftover stays, and every reader still refuses it.
    staging = manifest_path.parent / 'jones-updates' / 'staging'
    published = [path for folder in (manifest_path.parent, staging) if folder.is_dir() and not folder.is_symlink() for path in folder.iterdir()]
    for path in published:
        if durable_scratch(path) and stat.S_ISREG(path.lstat().st_mode):
            record = path.with_name(path.name.rpartition('.')[0])
            if record == manifest_path or (path.parent == staging and selection_name(record.name)): path.unlink()
    root = manifest_path.parent / 'jones-updates' / 'transactions'
    if root.is_symlink() or not root.is_dir(): return
    transactions = [path for path in root.iterdir() if database_hex(path.name)]
    retired = root.with_name('retired-preparations')
    if retired.is_dir() and not retired.is_symlink(): transactions += [path for path in retired.iterdir() if database_hex(path.name)]
    for folder in [root] + transactions + [path / name for path in transactions for name in ('previous-pair', 'advanced-state')]:
        if folder.is_symlink() or not folder.is_dir(): continue
        for path in list(folder.iterdir()):
            if durable_scratch(path) and path.name.rpartition('.')[0] in UPDATE_RECORDS and stat.S_ISREG(path.lstat().st_mode): path.unlink()
            elif path.name.startswith('.jones-recovery-probe-') and stat.S_ISDIR(path.lstat().st_mode):
                files = list(path.iterdir())
                if any(file.name not in ('source', 'clone') or not stat.S_ISREG(file.lstat().st_mode) for file in files): continue
                for file in files: file.unlink()
                path.rmdir()

def digest(path):
    result = hashlib.sha256()
    with open(path, 'rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''): result.update(block)
    return result.hexdigest()

def app_digest(root, opaque_profile=False, original_directories=None):
    root = pathlib.Path(root).resolve()
    result = hashlib.sha256()
    # A recovery digest must include every entry. Path.rglob can suppress listing errors.
    entries = []
    directories = [root]
    while directories:
        with os.scandir(directories.pop()) as children:
            for child in children:
                if len(entries) >= 200000: raise RuntimeError('Native app exceeds its file-count bound.')
                entry = pathlib.Path(child.path)
                info = entry.lstat()
                entries.append((entry, info))
                if stat.S_ISDIR(info.st_mode): directories.append(entry)
    entries.sort(key=lambda item: item[0].relative_to(root).as_posix().encode('utf8'))
    total_bytes = 0
    for entry, info in entries:
        relative = entry.relative_to(root).as_posix()
        if stat.S_ISLNK(info.st_mode):
            target = os.readlink(entry)
            if not opaque_profile and not entry.resolve().is_relative_to(root): raise RuntimeError('App symlink escapes the staged app.')
            record = ['link', relative, target]
        elif stat.S_ISREG(info.st_mode):
            total_bytes += info.st_size
            if total_bytes > 8 * 1024 * 1024 * 1024: raise RuntimeError('Native app exceeds its payload-size bound.')
            record = ['file', relative, info.st_mode & 0o777, digest(entry)]
        elif stat.S_ISDIR(info.st_mode):
            mode = info.st_mode & 0o777
            if original_directories is not None:
                original = (original_directories / relative).lstat()
                manual_check(stat.S_ISDIR(original.st_mode) and mode in (original.st_mode & 0o777, original.st_mode & 0o700))
                mode = original.st_mode & 0o777
            record = ['directory', relative, mode]
        else: raise RuntimeError('Unexpected app payload file type.')
        result.update((json.dumps(record, separators=(',', ':'), ensure_ascii=False) + '\n').encode())
    return result.hexdigest()

${jonesPairedStateSource.syncTree}

def warm_intent_shape(value):
    keys = {'protocol', 'transactionId', 'expected', 'staged', 'continuationReceipt', 'processes', 'listener'}
    if 'stateRecovery' in value:
        if value['stateRecovery'] != 'clone-required': return False
        keys.add('stateRecovery')
    return set(value) == keys

def same_binding(left, right):
    return left == right and left.get('protocol') == PROTOCOL and left.get('owner') == 'desktop'

class KernelProcessError(RuntimeError):
    def __init__(self, error, call, number=None):
        self.diagnostic = {'error': error, 'call': call, 'errno': number}
        super().__init__(error)

def kernel_process_pid(value):
    if not value or len(value) > 10 or any(c < '0' or c > '9' for c in value) or not 0 < int(value) <= 2147483647:
        raise argparse.ArgumentTypeError('pid must be a positive decimal integer <= 2147483647')
    return int(value)

def kernel_process_sample(pid):
    import ctypes, errno
    if type(pid) is not int or not 0 < pid <= 2147483647:
        raise KernelProcessError('process-inspection-failed', 'validate-pid')
    if sys.platform != 'darwin':
        raise KernelProcessError('unsupported-platform', 'libSystem')
    class ProcBsdinfo(ctypes.Structure):
        _fields_ = [(name, ctypes.c_uint32) for name in (
            'pbi_flags', 'pbi_status', 'pbi_xstatus', 'pbi_pid', 'pbi_ppid',
            'pbi_uid', 'pbi_gid', 'pbi_ruid', 'pbi_rgid', 'pbi_svuid', 'pbi_svgid', 'rfu_1')]
        _fields_ += [('pbi_comm', ctypes.c_char * 16), ('pbi_name', ctypes.c_char * 32)]
        _fields_ += [(name, ctypes.c_uint32) for name in ('pbi_nfiles', 'pbi_pgid', 'pbi_pjobc', 'e_tdev', 'e_tpgid')]
        _fields_ += [('pbi_nice', ctypes.c_int32), ('pbi_start_tvsec', ctypes.c_uint64), ('pbi_start_tvusec', ctypes.c_uint64)]
    # Public proc_info.h layout across the supported Ventura+ dependency floor.
    offsets = {'pbi_status': 4, 'pbi_pid': 12, 'pbi_ppid': 16, 'pbi_uid': 20,
               'pbi_comm': 48, 'pbi_name': 64, 'pbi_nfiles': 96, 'pbi_nice': 116,
               'pbi_start_tvsec': 120, 'pbi_start_tvusec': 128}
    if ctypes.sizeof(ProcBsdinfo) != 136 or any(getattr(ProcBsdinfo, name).offset != offset for name, offset in offsets.items()):
        raise KernelProcessError('process-inspection-failed', 'proc_bsdinfo-layout')
    try:
        lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
        lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
        lib.proc_pidinfo.restype = ctypes.c_int
        lib.proc_pidpath.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
        lib.proc_pidpath.restype = ctypes.c_int
    except (OSError, AttributeError) as error:
        raise KernelProcessError('process-inspection-failed', 'libSystem', getattr(error, 'errno', None)) from None
    def checked_call(name, *arguments):
        ctypes.set_errno(0)
        try: result = getattr(lib, name)(*arguments)
        except OSError as error:
            number = error.errno
            raise KernelProcessError('process-exited' if number == errno.ESRCH else 'process-inspection-failed', name, number) from None
        number = ctypes.get_errno()
        if result <= 0:
            raise KernelProcessError('process-exited' if number == errno.ESRCH else 'process-inspection-failed', name, number or None)
        return result
    def bsd():
        sample = ProcBsdinfo()
        size = checked_call('proc_pidinfo', pid, 3, 0, ctypes.byref(sample), ctypes.sizeof(sample))
        if size != 136 or sample.pbi_pid != pid or not 0 <= sample.pbi_start_tvusec < 1000000:
            raise KernelProcessError('process-inspection-failed', 'proc_pidinfo')
        if sample.pbi_status == 5:
            raise KernelProcessError('process-exited', 'proc_pidinfo')
        return (sample.pbi_pid, sample.pbi_start_tvsec, sample.pbi_start_tvusec, sample.pbi_ppid)
    def executable():
        buffer = ctypes.create_string_buffer(b'\xff' * 4096, 4096)
        size = checked_call('proc_pidpath', pid, buffer, 4096)
        if size >= 4096 or buffer.raw[size] != 0 or b'\0' in buffer.raw[:size]:
            raise KernelProcessError('process-inspection-failed', 'proc_pidpath')
        try: value = buffer.raw[:size].decode('utf8', errors='strict')
        except UnicodeDecodeError: raise KernelProcessError('process-inspection-failed', 'proc_pidpath') from None
        if not value.startswith('/'):
            raise KernelProcessError('process-inspection-failed', 'proc_pidpath')
        return value
    first = bsd()
    path = executable()
    if bsd() != first:
        raise KernelProcessError('process-inspection-failed', 'proc_pidinfo')
    if executable() != path:
        raise KernelProcessError('process-inspection-failed', 'proc_pidpath')
    # A bounded stable observation, not a live process handle or signal authority.
    return {'pid': first[0], 'startSec': first[1], 'startUsec': first[2], 'executable': path}, first[3]

def kernel_process_identity(pid):
    return kernel_process_sample(pid)[0]


def process_identity(pid, deadline=None):
    result = subprocess.run(['/bin/ps', '-p', str(pid), '-o', 'lstart=', '-o', 'command='], capture_output=True, text=True, timeout=None if deadline is None else max(0.001, deadline - time.monotonic()))
    if result.returncode == 1 and not result.stdout.strip() and not result.stderr.strip(): return None
    if result.returncode != 0 or result.stderr.strip() or len(result.stdout.strip().splitlines()) != 1:
        raise RuntimeError('Process inspection failed; signal withheld.')
    return result.stdout.strip()

def process_start(pid, deadline=None):
    result = subprocess.run(['/bin/ps', '-p', str(pid), '-o', 'lstart=', '-o', 'stat='], capture_output=True, text=True, timeout=None if deadline is None else max(0.001, deadline - time.monotonic()))
    if result.returncode == 1 and not result.stdout.strip() and not result.stderr.strip(): return None
    fields = result.stdout.strip().rsplit(None, 1)
    if result.returncode != 0 or result.stderr.strip() or len(result.stdout.strip().splitlines()) != 1 or len(fields) != 2:
        raise RuntimeError('Process inspection failed; signal withheld.')
    birth, status = fields
    if status[0] not in 'DIRSTUWXYZt' or any(flag not in '<>AELNSTVWXslN+' for flag in status[1:]):
        raise RuntimeError('Process inspection failed; signal withheld.')
    return status, ' '.join(birth.split())

def alive(proof, deadline=None):
    if valid_kernel_process(proof):
        if deadline is not None and time.monotonic() >= deadline:
            raise KernelProcessError('process-inspection-failed', 'deadline')
        try: current = kernel_process_identity(proof['pid'])
        except KernelProcessError as failure:
            if failure.diagnostic['error'] == 'process-exited': return False
            raise
        if deadline is not None and time.monotonic() > deadline:
            raise KernelProcessError('process-inspection-failed', 'deadline')
        return current == proof
    if not valid_legacy_processes([proof]): raise SelectionRefused('unknown-state')
    identity = process_identity(proof['pid']) if deadline is None else process_identity(proof['pid'], deadline)
    if identity is None: return False
    if identity == proof['identity']: return True
    start = process_start(proof['pid']) if deadline is None else process_start(proof['pid'], deadline)
    if start is None: return False
    # lstart is locale-owned text. An unreaped exit retains that complete birth
    # field while losing its command; both observations must retain the binding.
    prefix = start[1] + ' '
    if start[0].startswith('Z') and all(' '.join(value.split()).startswith(prefix) for value in (identity, proof['identity'])): return False
    raise RuntimeError('Process identity changed; signal withheld.')

HELPER_EXIT_SECONDS = 10
QUIESCENCE_SETTLE_SECONDS = 5
# The backend must finish database migrations before it can publish its trial receipt.
TRIAL_READINESS_SECONDS = 15 * 60
EXTENDED_TRIAL_READINESS_SECONDS = 30 * 60

def migration_seconds(value):
    if not value.isascii() or not value.isdecimal() or value.startswith('0') or len(value) > 4 or int(value) > EXTENDED_TRIAL_READINESS_SECONDS:
        raise argparse.ArgumentTypeError('Expected 1 to 1800 whole seconds.')
    return int(value)

def unique_trial_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs): raise ValueError('Duplicate migration control field.')
    return fields

class MigrationTrial:
    # The activation thread alone admits requests, measures time and publishes
    # the manifest. Neither a queued message nor a client timeout is a decision.
    def __init__(self, intent, seconds):
        expected, staged = intent['expected'], intent['staged']
        home = pathlib.Path(expected['home']).resolve(strict=True)
        if home.stat().st_uid != os.getuid() or home / 'runtime' != manifest_path.parent:
            raise RuntimeError('Migration control requires the native home owner.')
        # Short, canonical, per-home address even on Darwin's 104-byte sun_path.
        key = hashlib.sha256(str(home).encode()).hexdigest()[:32]
        self.directory = pathlib.Path('/tmp') / ('jones-trial-' + str(os.getuid()) + '-' + key)
        self.path = self.directory / 'control.sock'
        self.listener = self.bound = None
        self.initial = self.budget = seconds
        self.stopped = False
        self.accepted = {}
        # Bind a fresh trial to the entire immutable intent, including the old
        # generation, profile, home, environment and exact staged artifact.
        trial = hashlib.sha256(uuid.uuid4().bytes + json.dumps(intent, sort_keys=True).encode()).hexdigest()
        self.binding = dict(trialId=trial, transactionId=intent['transactionId'], environmentId=expected['environmentId'])
        self.details = dict(self.binding, generation=expected['generation'], profile=expected['profile'],
                            stagedHandle=staged['handle'], version=staged['version'],
                            sourceSha=staged['sourceSha'], sourceTree=staged['sourceTree'])

    def private_directory(self):
        info = self.directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise RuntimeError('Migration control directory is not private.')

    def bind(self):
        import socket
        self.directory.mkdir(mode=0o700, exist_ok=True)
        self.private_directory()
        # Only this home's activation lock holder can own a helper here.
        if os.path.lexists(self.path):
            old = self.path.lstat()
            if not stat.S_ISSOCK(old.st_mode) or old.st_uid != os.getuid() or old.st_nlink != 1:
                raise RuntimeError('Unexpected migration control endpoint.')
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
                probe.settimeout(0.1)
                try: probe.connect(str(self.path))
                except ConnectionRefusedError: pass
                else: raise RuntimeError('Migration control endpoint already active.')
            if not os.path.samestat(old, self.path.lstat()): raise RuntimeError('Migration control changed.')
            self.path.unlink()
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.listener.bind(str(self.path))
        self.bound = self.path.lstat()
        self.path.chmod(0o600)
        self.listener.setblocking(False)

    def start(self, started):
        self.started = started
        self.listener.listen(8)

    def close(self):
        if self.listener is None: return
        try:
            self.listener.close()
            if self.bound is not None and os.path.samestat(self.bound, self.path.lstat()):
                self.path.unlink()
                self.directory.rmdir()
        except OSError: pass  # Never change activation or recovery on cleanup failure.
        finally: self.listener = None

    def decide(self, request):
        import re
        if not isinstance(request, dict): raise ValueError()
        action, rid = request.get('action'), request.get('requestId')
        if (type(request.get('protocol')) is not int or request['protocol'] != 1 or
            not isinstance(rid, str) or not re.fullmatch('[a-zA-Z0-9_-]{1,128}', rid) or
            action not in ('status', 'extend', 'stop')): raise ValueError()
        reply = dict(protocol=1, requestId=rid, action=action)
        fields = set(reply)
        seconds = request.get('seconds')
        if action != 'status':
            fields.update(self.binding)
            fields.add('seconds' if action == 'extend' else 'confirm')
            if any(request.get(k) != v for k, v in self.binding.items()):
                return dict(reply, result='stale')
        if (set(request) != fields or (action == 'stop' and request['confirm'] is not True) or
            (action == 'extend' and (type(seconds) is not int or not 1 <= seconds <= EXTENDED_TRIAL_READINESS_SECONDS))):
            return dict(reply, result='invalid')
        prior = self.accepted.get(rid)
        if prior is not None and prior != (action, seconds):
            return dict(reply, result='conflict')
        elapsed = time.monotonic() - self.started
        if self.stopped or elapsed >= self.budget: return dict(reply, result='closed')
        if action != 'status' and prior is None:
            if action == 'extend':
                if self.budget + seconds > EXTENDED_TRIAL_READINESS_SECONDS:
                    return dict(reply, result='limit')
                self.budget += seconds
            else: self.stopped = True
            # Positive increments bound this map to at most 1800 entries.
            self.accepted[rid] = (action, seconds)
        return dict(reply, **self.details, result='status' if action == 'status' else 'accepted',
                    replayed=prior is not None, seconds=seconds, stopAccepted=self.stopped,
                    initialSeconds=self.initial, budgetSeconds=self.budget, maxSeconds=EXTENDED_TRIAL_READINESS_SECONDS,
                    elapsedSeconds=int(elapsed), remainingSeconds=self.budget - int(elapsed),
                    checkpointSeconds=90, checkpointReached=elapsed >= 90)

    def poll(self):
        # Bound both batch size and time per frame. The private 0700 directory
        # protects the socket even where socket permissions are ignored.
        for _ in range(8):
            if self.stopped: return
            try: client, _ = self.listener.accept()
            except BlockingIOError: return
            with client:
                self.private_directory()
                if not os.path.samestat(self.bound, self.path.lstat()):
                    raise RuntimeError('Migration control changed.')
                try:
                    end = time.monotonic() + 0.05
                    data = b''
                    while b'\n' not in data:
                        remaining = end - time.monotonic()
                        if remaining <= 0 or len(data) >= 4096: raise ValueError()
                        client.settimeout(remaining)
                        chunk = client.recv(4096 - len(data))
                        if not chunk: raise ValueError()
                        data += chunk
                    if data.index(b'\n') != len(data) - 1: raise ValueError()
                    reply = self.decide(json.loads(data.decode(), object_pairs_hook=unique_trial_fields))
                    client.sendall(json.dumps(reply).encode() + b'\n')
                except (OSError, ValueError, RecursionError): pass  # A lost reply cannot undo acceptance.

    def require_open(self):
        if self.stopped: raise RuntimeError('Owner requested migration stop before commit.')
        if time.monotonic() >= self.started + self.budget: raise RuntimeError('Candidate did not prove native readiness.')

def kernel_child_pids(pid):
    import ctypes
    if type(pid) is not int or not 0 < pid <= 2147483647: raise KernelProcessError('process-inspection-failed', 'validate-pid')
    if sys.platform != 'darwin': raise KernelProcessError('unsupported-platform', 'libSystem')
    try:
        lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
        lib.proc_listchildpids.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
        lib.proc_listchildpids.restype = ctypes.c_int
    except (OSError, AttributeError) as error:
        raise KernelProcessError('process-inspection-failed', 'libSystem', getattr(error, 'errno', None)) from None
    buffer = (ctypes.c_int * 1024)()
    ctypes.set_errno(0)
    count = lib.proc_listchildpids(pid, buffer, ctypes.sizeof(buffer))
    if count < 0 or count >= len(buffer):
        raise KernelProcessError('process-inspection-failed', 'proc_listchildpids', ctypes.get_errno() or None)
    return sorted({value for value in buffer[:count] if 0 < value <= 2147483647})

def owned_helper_processes(proof):
    # Electron helpers (GPU, network, renderer) run other executables and are
    # absent from captured plans. Only exact kernel lineage from a live captured
    # process selects one: each child's own kernel parent PID must name its
    # parent. Names and paths never select a process, and helpers are only
    # awaited, never signaled. Inspection gaps fall back to quiescence proof.
    if not valid_kernel_process(proof): return []
    helpers, frontier, seen = [], [proof['pid']], {proof['pid'], os.getpid()}
    try:
        while frontier and len(helpers) < 256:
            parent = frontier.pop()
            for child in kernel_child_pids(parent):
                if child in seen: continue
                seen.add(child)
                try: identity, ppid = kernel_process_sample(child)
                except KernelProcessError: continue
                if ppid != parent: continue
                helpers.append(identity)
                frontier.append(child)
    except KernelProcessError: pass
    return helpers

def helper_running(identity):
    try: return alive(identity)
    except KernelProcessError: return False

def stop_exact(proofs):
    if proofs and not valid_process_proofs(proofs): raise SelectionRefused('unknown-state')
    helpers = []
    for proof in proofs:
        if alive(proof):
            helpers += owned_helper_processes(proof)
            os.kill(proof['pid'], signal.SIGTERM)
    deadline = time.monotonic() + 90
    while any(alive(proof) for proof in proofs):
        if time.monotonic() >= deadline: raise RuntimeError('Owned native writers did not stop; recovery held.')
        time.sleep(0.1)
    if helpers:
        # Bounded: a helper that outlives this wait is judged by quiescence.
        deadline = time.monotonic() + HELPER_EXIT_SECONDS
        while any(helper_running(helper) for helper in helpers) and time.monotonic() < deadline:
            time.sleep(0.1)

class QuiescenceError(RuntimeError):
    def __init__(self, message, error, descriptors, attempts=1):
        self.descriptors = descriptors
        self.diagnostic = {'error': error, 'call': 'lsof', 'attempts': attempts}
        self.record_attempts(attempts)
        super().__init__(message)
    def record_attempts(self, attempts):
        # Flat str/int values fit every receipt and journal diagnostics record.
        self.diagnostic['attempts'] = attempts
        self.diagnostic['descriptorCount'] = len(self.descriptors)
        summary = '; '.join(' '.join(key + '=' + str(entry[key]) for key in ('pid', 'command', 'fd', 'type', 'access', 'path'))
                            for entry in self.descriptors[:8])
        if len(self.descriptors) > 8: summary += '; +' + str(len(self.descriptors) - 8) + ' more'
        self.diagnostic['descriptors'] = summary[:1024]

def quiescence_label(value, limit):
    # Process names and paths are user-controlled text; keep a bounded, printable label.
    if value is None: return 'unknown'
    text = ''.join(c if c.isascii() and (c.isalnum() or c in ' ._+-()') else '?' for c in value)[:limit]
    return text or 'unknown'

def quiescence_path(name, roots):
    # Record only the first component below the owned state or profile root,
    # never nested store names, origins or file contents.
    if name is None: return 'unknown'
    path = pathlib.PurePosixPath(name)
    for root in roots:
        try: relative = path.relative_to(root)
        except ValueError: continue
        return quiescence_label(relative.parts[0] if relative.parts else '.', 64)
    return 'other'

def quiescence_observation(expected):
    database = pathlib.Path(expected['databasePath'])
    profile = pathlib.Path(expected['profile'])
    files = [database, pathlib.Path(str(database) + '-wal'), pathlib.Path(str(database) + '-shm')]
    files += [database.parent / name for name in SETTINGS]
    existing = [str(path) for path in files if database_present(path)]
    if not existing: raise RuntimeError('Native database files are missing; writer inspection held.')
    # Chromium stores are not a fixed filename list. Inspect the profile tree
    # as well as SQLite/settings; this observes outsiders without excluding them.
    result = subprocess.run(['/usr/sbin/lsof', '-F', 'pcfatn', '+D', str(profile), '--'] + existing, capture_output=True, text=True, timeout=30)
    if result.returncode not in (0, 1): raise RuntimeError('Native file-writer inspection failed.')
    if result.stderr.strip() and (any(path in result.stderr for path in existing + [str(profile)]) or not all(line.startswith("lsof: WARNING: can't stat()") or line.strip() == 'Output information may be incomplete.' for line in result.stderr.splitlines() if line.strip())):
        # A helper deleting profile files while it exits can race lsof's stat.
        raise QuiescenceError('Native file-writer inspection was incomplete.', 'inspection-incomplete', [])
    roots = sorted({str(profile), str(database.parent)}, key=len, reverse=True)
    findings = []
    process, descriptor = None, None
    def close_descriptor():
        if descriptor is None: return
        access = descriptor.get('access')
        reason = 'access-missing' if access is None else 'writer' if access in ('w', 'u') else None if access == 'r' else 'access-unknown'
        if reason is not None:
            findings.append({'reason': reason, 'pid': process['pid'] if process else 'unknown',
                             'command': quiescence_label(process.get('command') if process else None, 32),
                             'fd': quiescence_label(descriptor.get('fd'), 16), 'type': quiescence_label(descriptor.get('type'), 16),
                             'access': {None: 'missing', 'w': 'w', 'u': 'u', '': 'blank', ' ': 'blank'}.get(access, quiescence_label(access, 4)),
                             'path': quiescence_path(descriptor.get('name'), roots)})
    for line in result.stdout.splitlines():
        if line.startswith('p'):
            close_descriptor()
            if not line[1:].isdigit(): raise RuntimeError('Native file-writer output was invalid.')
            process, descriptor = {'pid': int(line[1:])}, None
        elif line.startswith('f'):
            close_descriptor()
            descriptor = {'fd': line[1:]}
        elif line[:1] in ('a', 't', 'n', 'c') and (descriptor is not None or line[0] == 'c'):
            if line[0] == 'c':
                if process is None or descriptor is not None: raise RuntimeError('Native file-writer output was invalid.')
                process['command'] = line[1:]
            else: descriptor[{'a': 'access', 't': 'type', 'n': 'name'}[line[0]]] = line[1:]
        elif line: raise RuntimeError('Native file-writer output was invalid.')
    close_descriptor()
    # lsof exits 1 when any requested item is unmatched, even if other items
    # produced valid output; the parse above accepts only read-only access.
    if any(item['reason'] == 'writer' for item in findings):
        raise QuiescenceError('Native state still has open writers; recovery held.', 'descriptor-writer', findings)
    if any(item['reason'] == 'access-unknown' for item in findings):
        raise QuiescenceError('Native descriptor access is unknown; recovery held.', 'descriptor-access-unknown', findings)
    if findings:
        raise QuiescenceError('Native descriptor access is missing; recovery held.', 'descriptor-access-missing', findings)

def prove_quiescence(expected):
    # Exiting Electron helpers can briefly keep mapped or open profile files
    # after their parent stops. Recheck for a bounded window; only a complete,
    # read-only observation passes. Inspection failures are not retried.
    attempts, delay, deadline = 0, 0.25, None
    while True:
        attempts += 1
        try: return quiescence_observation(expected)
        except QuiescenceError as failure:
            now = time.monotonic()
            if deadline is None: deadline = now + QUIESCENCE_SETTLE_SECONDS
            if now + delay > deadline:
                failure.record_attempts(attempts)
                raise
        time.sleep(delay)
        delay = min(delay * 2, 1.0)


def preserve_restart_tunnel(expected, transaction_id):
    marker = pathlib.Path(expected['home']) / 'runtime' / 'desktop-update-restart'
    try:
        with open(marker, 'x', encoding='utf8') as stream:
            os.chmod(marker, 0o600)
            stream.write(transaction_id)
            stream.flush(); os.fsync(stream.fileno())
    except FileExistsError:
        pass  # Preserve an occupied marker; the backend consumes its own protocol marker.

def verify_app(staged, expected):
    if type(staged.get('startupGateProtocol')) is not int or staged['startupGateProtocol'] != STARTUP_GATE_PROTOCOL:
        raise RuntimeError('The staged candidate does not prove the required startup gate.')
    if expected.get('bundleIdentifier') is not None and staged.get('bundleIdentifier') != expected['bundleIdentifier']:
        raise RuntimeError('The staged app has a different bundle identity.')
    receipt = read(staged['receiptPath'])
    if receipt['app'] != staged: raise RuntimeError('Staged handle no longer binds its receipt.')
    candidate = receipt['candidate']
    if candidate['repository'] != 'Jones-Systems/Jones-Code' or candidate['source'] != staged['sourceSha'] or candidate['tree'] != staged['sourceTree']:
        raise RuntimeError('Staged app is not source-qualified.')
    artifact = receipt['artifact']
    if artifact['candidate'] != candidate or candidate['installedSource'] != expected['sourceSha']:
        raise RuntimeError('Staged artifact does not descend the active source.')

${jonesPairedStateSource.copyAndTopology}

def native_writer_lease_paths(expected):
    home = pathlib.Path(expected['home']).resolve(strict=True)
    profile = pathlib.Path(expected['profile']).resolve(strict=True)
    profile_hash = hashlib.sha256(str(profile).encode()).hexdigest()
    return sorted(((home / 'runtime' / 'jones-native-writer.sqlite', 'home:' + str(home)),
                   (profile.parent / ('.jones-profile-writer-' + profile_hash + '.sqlite'), 'profile:' + str(profile))))

def native_lease_identity(path, scope):
    info = path.lstat()
    witness = read(str(path) + '.identity.json')
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid() or info.st_mode & 0o077 or witness != {'protocol': 1, 'scope': scope, 'device': str(info.st_dev), 'inode': str(info.st_ino)}:
        raise RuntimeError('Native lease inode changed; reconciliation required.')
    return info.st_dev, info.st_ino

def initialize_native_lease(path, scope):
    if path.exists() or path.is_symlink(): return
    if pathlib.Path(str(path) + '.identity.json').exists(): raise RuntimeError('Native lease disappeared; reconciliation required.')
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    scratch = path.with_name(path.name + '.' + uuid.uuid4().hex + '.pending')
    descriptor = os.open(scratch, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
    os.close(descriptor)
    try:
        connection = sqlite3.connect(scratch, isolation_level=None)
        try:
            connection.execute('PRAGMA journal_mode = DELETE')
            connection.execute('PRAGMA synchronous = FULL')
            connection.execute('CREATE TABLE jones_native_writer_lease (protocol INTEGER, scope TEXT)')
            connection.execute('INSERT INTO jones_native_writer_lease VALUES (1, ?)', (scope,))
        finally: connection.close()
        descriptor = os.open(scratch, os.O_RDONLY)
        try: os.fsync(descriptor)
        finally: os.close(descriptor)
        try: os.link(scratch, path)
        except FileExistsError: return
        scratch.unlink()
        sync_parent(path)
        info = path.lstat()
        witness = pathlib.Path(str(path) + '.identity.json')
        try: durable(witness, {'protocol': 1, 'scope': scope, 'device': str(info.st_dev), 'inode': str(info.st_ino)}, True)
        except Exception:
            # Nobody can hold a lease without its witness, and every later attempt would refuse it.
            if not witness.exists(): path.unlink()
            raise
    finally:
        if scratch.exists(): scratch.unlink()

def release_writer_exclusion(connections):
    while connections:
        connections[-1].close()
        connections.pop()

def acquire_writer_exclusion(expected, initialize=True):
    connections = []
    try:
        for path, scope in native_writer_lease_paths(expected):
            if initialize: initialize_native_lease(path, scope)
            identity = native_lease_identity(path, scope)
            connection = sqlite3.connect(path.as_uri() + '?mode=rw', uri=True, timeout=0, isolation_level=None)
            connections.append(connection)
            if connection.execute('PRAGMA journal_mode').fetchone() != ('delete',):
                raise RuntimeError('Native leases require rollback journal mode.')
            connection.execute('BEGIN EXCLUSIVE')
            if connection.execute('SELECT protocol, scope FROM jones_native_writer_lease').fetchall() != [(1, scope)] or native_lease_identity(path, scope) != identity:
                raise RuntimeError('Native writer lease identity changed.')
        return connections
    except Exception:
        release_writer_exclusion(connections)
        raise

${jonesPairedStateSource.recoveryAndPair}

${jonesPairedStateSource.syncParent}

def asar_metadata(archive):
    descriptor = os.open(archive, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > 2 * 1024 * 1024 * 1024:
            raise RuntimeError('App metadata archive is not a bounded regular file.')
        prefix = stream.read(16)
        if len(prefix) != 16: raise RuntimeError('App metadata archive is truncated.')
        size, header_size, _, json_size = struct.unpack('<IIII', prefix)
        if size != 4 or header_size < 8 or header_size > 16 * 1024 * 1024 or json_size > header_size - 8 or 8 + header_size > info.st_size:
            raise RuntimeError('App metadata archive header is invalid.')
        entry = json.loads(stream.read(json_size))['files']['package.json']
        offset, length = entry.get('offset'), entry.get('size')
        if entry.get('unpacked') is True or 'link' in entry or not isinstance(offset, str) or not offset.isascii() or not offset.isdigit() or type(length) is not int or length < 1 or length > 1024 * 1024:
            raise RuntimeError('App package metadata is not a bounded packed file.')
        position = 8 + header_size + int(offset)
        if position + length > info.st_size: raise RuntimeError('App package metadata exceeds its archive.')
        stream.seek(position)
        return json.loads(stream.read(length))

def bundle_identity(active, stable=True):
    app = pathlib.Path(active['appPath'])
    if not stat.S_ISDIR(app.lstat().st_mode) or (stable and any(part in ('AppTranslocation', 'Volumes', 'tmp', 'jones-updates') for part in app.parts)):
        raise RuntimeError('Move Jones Code to a stable writable Applications folder before updating.')
    with open(app / 'Contents/Info.plist', 'rb') as stream: info = plistlib.load(stream)
    executable = app / 'Contents/MacOS' / info['CFBundleExecutable']
    if info['CFBundleShortVersionString'] != active['version'] or str(executable) != active['executablePath'] or (active.get('bundleIdentifier') is not None and info['CFBundleIdentifier'] != active['bundleIdentifier']):
        raise RuntimeError('Native bundle identity changed; launch held.')
    metadata = asar_metadata(app / 'Contents/Resources/app.asar')
    source = metadata.get('jonesSource', {})
    if metadata.get('version') != active['version'] or source.get('repository') != 'Jones-Systems/Jones-Code' or source.get('sha') != active['sourceSha'] or source.get('tree') != active['sourceTree']:
        raise RuntimeError('Native app source or version changed; launch held.')
    if not os.access(app.parent, os.W_OK): raise RuntimeError('The stable app folder is not writable; native authorization is required.')
    return info['CFBundleIdentifier']

def native_authority_transition(expected, candidate, operation, guard=None):
    # Only the source-qualified candidate backend is executed; the stopped old
    # bundle may predate this command. No shell or ordinary server startup runs.
    bundle_identity(candidate, stable=False)
    if app_digest(candidate['appPath']) != candidate['appDigest']:
        raise RuntimeError('Native authority backend changed; restore held.')
    app = pathlib.Path(candidate['appPath'])
    executable = pathlib.Path(candidate['executablePath'])
    resources = app / 'Contents/Resources'
    for path in (app, app / 'Contents', app / 'Contents/MacOS', resources, executable, resources / 'app.asar'):
        info = path.lstat()
        if path.is_symlink() or path.resolve(strict=True) != path or info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise RuntimeError('Native authority backend is not owner-controlled.')
        if path in (executable, resources / 'app.asar'):
            if not stat.S_ISREG(info.st_mode): raise RuntimeError('Native authority backend is not regular.')
        elif not stat.S_ISDIR(info.st_mode): raise RuntimeError('Native authority backend directory changed.')
    if not os.access(executable, os.X_OK): raise RuntimeError('Native authority backend is not executable.')
    request = {'protocol': 1, 'operation': operation, 'baseDir': expected['home'],
               'databasePath': expected['databasePath'], 'environmentId': expected['environmentId'],
               'candidate': {key: candidate[key] for key in ('version', 'sourceSha', 'sourceTree')}}
    if operation == 'advance': request['guard'] = guard
    payload = json.dumps(request).encode('utf8')
    if len(payload) > 16384: raise RuntimeError('Native authority request exceeds its bound.')
    env = dict(os.environ, ELECTRON_RUN_AS_NODE='1')
    for name in ('T3CODE_JONES_TRIAL_DESCRIPTOR', 'T3CODE_JONES_COLD_CHANNEL_FD', 'T3CODE_JONES_COLD_TRIAL_DESCRIPTOR'):
        env.pop(name, None)
    try:
        result = subprocess.run([str(executable), str(resources / 'app.asar/apps/server/dist/bin.mjs'),
                                 '__jones-native-authority-transition'], input=payload, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, env=env, timeout=30, check=False)
        if result.returncode != 0 or len(result.stdout) > 16384: raise ValueError('unknown result')
        response = json.loads(result.stdout.decode('utf8'))
        if not isinstance(response, dict) or type(response.get('protocol')) is not int or response['protocol'] != 1 or response.get('operation') != operation:
            raise ValueError('unknown result')
        if operation == 'fence':
            if set(response) != {'protocol', 'operation', 'guard'}: raise ValueError('unknown result')
            observed = response['guard']
            if not isinstance(observed, dict): raise ValueError('unknown guard')
            if observed == {'kind': 'absent'}: return observed
            fields = {'kind', 'environmentId', 'authorityNamespace', 'storeGeneration', 'transitionId', 'recordSha256'}
            if set(observed) != fields or observed['kind'] != 'fenced' or observed['environmentId'] != expected['environmentId']:
                raise ValueError('unknown guard')
            if type(observed['storeGeneration']) is not int or not 1 <= observed['storeGeneration'] < 9007199254740991:
                raise ValueError('unknown generation')
            for value, prefix in ((observed['authorityNamespace'], 't3-native:'), (observed['transitionId'], '')):
                if not isinstance(value, str) or not value.startswith(prefix): raise ValueError('unknown guard')
                identity = uuid.UUID(value[len(prefix):])
                if identity.version != 4 or str(identity) != value[len(prefix):]: raise ValueError('unknown guard')
            digest_value = observed['recordSha256']
            if not isinstance(digest_value, str) or len(digest_value) != 64 or any(char not in '0123456789abcdef' for char in digest_value):
                raise ValueError('unknown guard')
            return observed
        if guard == {'kind': 'absent'}:
            if response != {'protocol': 1, 'operation': 'advance', 'state': 'absent'}: raise ValueError('unknown result')
        elif set(response) != {'protocol', 'operation', 'state', 'authorityNamespace', 'storeGeneration'} or response['state'] != 'advanced' or response['authorityNamespace'] != guard['authorityNamespace'] or type(response['storeGeneration']) is not int or response['storeGeneration'] != guard['storeGeneration'] + 1:
            raise ValueError('unknown result')
        return response
    except Exception:
        # A lost response can follow a committed transition. Never replay it or
        # infer that the old generation is safe to launch.
        raise RuntimeError('Native authority transition outcome is unknown; restore held.') from None

def previous_bundle_paths(expected):
    stable = pathlib.Path(expected['appPath'])
    generation = expected['generation']
    if not isinstance(generation, str) or not generation or any(not (c.isascii() and (c.isalnum() or c in '_-')) for c in generation):
        raise RuntimeError('Unknown rollback generation; preserved.')
    return (manifest_path.parent / 'jones-rollbacks' / generation / stable.name,
            stable.with_name(stable.name + '.jones-previous-' + generation))

def recorded_previous_bundle(expected, record):
    current, legacy = previous_bundle_paths(expected)
    path = record.get('previousBundle', str(current))
    if path == str(current): return current
    if path == str(legacy): return legacy
    raise RuntimeError('Unknown previous bundle binding; preserved.')

def private_rollback_directory(path):
    identity = retention_identity(path)
    if path.stat().st_mode & 0o077:
        raise RuntimeError('Rollback directory is not private; preserved.')
    return identity

def rollback_path_exists(path):
    try: path.lstat()
    except FileNotFoundError: return False
    return True

def rollback_wrapper_identity(previous):
    wrapper = previous.parent
    root = wrapper.parent
    if root != manifest_path.parent / 'jones-rollbacks' or not rollback_path_exists(root): return None
    root_identity = private_rollback_directory(root)
    if rollback_path_exists(wrapper):
        identity = private_rollback_directory(wrapper)
        if identity[0] != root_identity[0]:
            raise RuntimeError('Rollback directory is on a different volume; preserved.')
        return identity
    return None

def existing_previous_bundles(expected):
    current, legacy = previous_bundle_paths(expected)
    rollback_wrapper_identity(current)
    return [path for path in (current, legacy) if rollback_path_exists(path)]

def require_empty_rollback_slot(expected, previous):
    if existing_previous_bundles(expected) or (rollback_path_exists(previous.parent) and any(previous.parent.iterdir())):
        raise RuntimeError('An occupied bundle generation requires reconciliation; it was preserved.')

def prepare_rollback_root(previous, stable):
    root = previous.parent.parent
    retention_identity(root.parent)
    root.mkdir(mode=0o700, exist_ok=True)
    device, _ = private_rollback_directory(root)
    if device != stable.parent.stat().st_dev:
        raise RuntimeError('The installed app and rollback store must be on the same volume.')
    marker = root / '.metadata_never_index'
    try: descriptor = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except FileExistsError:
        info = marker.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1 or info.st_size != 0 or info.st_mode & 0o022:
            raise RuntimeError('Rollback indexing marker is unknown; preserved.')
    else:
        try: os.fsync(descriptor)
        finally: os.close(descriptor)
    sync_parent(marker)
    sync_parent(root)

def remove_rollback_wrapper(previous, identity):
    if identity is None: return
    if rollback_wrapper_identity(previous) != identity:
        raise RuntimeError('Rollback directory changed; preserved.')
    previous.parent.rmdir()
    sync_parent(previous.parent)

def prepare_bundle(expected, staged, transaction_id):
    stable = pathlib.Path(expected['appPath'])
    incoming = stable.with_name(stable.name + '.jones-incoming-' + transaction_id)
    previous, _ = previous_bundle_paths(expected)
    if os.path.lexists(incoming):
        raise RuntimeError('An occupied bundle generation requires reconciliation; it was preserved.')
    require_empty_rollback_slot(expected, previous)
    prepare_rollback_root(previous, stable)
    clone_tree(staged['appPath'], incoming)
    if app_digest(incoming) != staged['appDigest']: raise RuntimeError('Staged app integrity changed during bundle preparation.')
    sync_tree(incoming)
    sync_parent(incoming)
    return incoming, previous

def swap_bundle(expected, incoming, previous, bootstrap=False):
    (verify_identity_bootstrap if bootstrap else verify_signing_transition)(expected, incoming)
    stable = pathlib.Path(expected['appPath'])
    current, _ = previous_bundle_paths(expected)
    if previous != current: raise RuntimeError('Unknown previous bundle binding; preserved.')
    require_empty_rollback_slot(expected, previous)
    prepare_rollback_root(previous, stable)
    previous.parent.mkdir(mode=0o700, exist_ok=True)
    wrapper_identity = rollback_wrapper_identity(previous)
    try:
        sync_parent(previous.parent)
        if rollback_wrapper_identity(previous) != wrapper_identity or rollback_path_exists(previous):
            raise RuntimeError('Rollback directory changed; preserved.')
        os.rename(stable, previous)
    except Exception:
        if not rollback_path_exists(previous): remove_rollback_wrapper(previous, wrapper_identity)
        raise
    try:
        sync_parent(previous)
        sync_parent(stable)
        os.rename(incoming, stable)
        sync_parent(stable)
    except Exception:
        if not os.path.lexists(stable) and rollback_path_exists(previous):
            if rollback_wrapper_identity(previous) != wrapper_identity:
                raise RuntimeError('Rollback directory changed; preserved.')
            os.rename(previous, stable)
            sync_parent(stable)
            remove_rollback_wrapper(previous, wrapper_identity)
        raise

def discard_rolled_back_copy(expected, tx, incoming):
    # A settled rollback restores nothing from the staged copy, which Spotlight would keep offering
    # beside the installed app. Remove only this transaction's own copy. Any doubt leaves it for an
    # approved retirement, and a failure here must never affect the rollback.
    try:
        stable = pathlib.Path(expected['appPath'])
        if incoming is None or incoming != stable.with_name(stable.name + '.jones-incoming-' + tx.name): return
        journal, _, _ = bounded_native_json(tx / 'journal.json')
        if journal.get('phase') != 'rolled-back' or journal['intent']['transactionId'] != tx.name or journal['intent']['expected'] != expected: return
        if not same_binding(read(manifest_path), expected) or existing_previous_bundles(expected) or not stable.is_dir(): return
        if os.path.lexists(incoming): remove_retention_tree(incoming, retention_identity(incoming), links=True)
    except Exception: pass

def verify_bundle_generation(app, expected_digest):
    if app.is_symlink() or not app.is_dir() or app_digest(app) != expected_digest:
        raise RuntimeError('Native bundle digest changed; paired rollback held.')

def installed_bundle_digest(expected, captured_digest=None):
    stable = pathlib.Path(expected['appPath'])
    known_digest = captured_digest if captured_digest is not None else expected.get('appDigest')
    if known_digest is None:
        bundle_identity(expected)
        return app_digest(stable)
    verify_bundle_generation(stable, known_digest)
    return known_digest

def prove_bundle_rollback(expected, rollback_digest, staged, incoming, previous):
    stable = pathlib.Path(expected['appPath'])
    recorded_previous_bundle(expected, {'previousBundle': str(previous)})
    rollback_wrapper_identity(previous)
    if not rollback_path_exists(previous):
        verify_bundle_generation(stable, rollback_digest)
        verify_rollback_signature(expected, stable)
        return False
    if incoming.exists() or incoming.is_symlink():
        raise RuntimeError('Occupied trial bundle path; rollback held.')
    verify_bundle_generation(previous, rollback_digest)
    verify_rollback_signature(expected, previous)
    verify_bundle_generation(stable, staged['appDigest'])
    return True

def restore_bundle(expected, incoming, previous):
    stable = pathlib.Path(expected['appPath'])
    recorded_previous_bundle(expected, {'previousBundle': str(previous)})
    wrapper_identity = rollback_wrapper_identity(previous)
    verify_rollback_signature(expected, previous)
    os.rename(stable, incoming)
    sync_parent(stable)
    os.rename(previous, stable)
    sync_parent(stable)
    remove_rollback_wrapper(previous, wrapper_identity)

def launch(active, descriptor=None):
    # LaunchServices makes Jones its own responsible process, as a Dock launch does.
    # Direct exec inherited this helper's environment and its invoker's privacy
    # attribution. One attempt, no fallback: an unproved outcome raises to the caller's hold.
    env = {'T3CODE_HOME': active['home'], 'T3CODE_DESKTOP_USER_DATA_DIR': active['profile'],
           'T3CODE_JONES_ACTIVE_MANIFEST': str(manifest_path), 'T3CODE_JONES_ACTIVE_GENERATION': active['generation']}
    if 'T3CODE_NATIVE_AUTHORITY_STATE_DIR' in os.environ:
        env['T3CODE_NATIVE_AUTHORITY_STATE_DIR'] = os.environ['T3CODE_NATIVE_AUTHORITY_STATE_DIR']
    if descriptor:
        env['T3CODE_JONES_TRIAL_DESCRIPTOR'] = str(descriptor)
        env['T3CODE_PORT'] = str(read(descriptor)['listener'].rsplit(':', 1)[1])
    reply = launch_services({'appPath': active['appPath'], 'environment': env})
    if reply.get('status') != 'launched':
        raise RuntimeError('LaunchServices did not launch Jones Code (' + str(reply.get('status')) + ' ' + str(reply.get('domain', '')) + ' ' + str(reply.get('code', '')) + '); OS consent may be required.')
    pid, bundle, executable = reply.get('pid'), reply.get('bundlePath'), reply.get('executablePath')
    if type(pid) is not int or pid <= 0 or not (isinstance(bundle, str) and bundle and isinstance(executable, str) and executable) \
            or os.path.realpath(bundle) != os.path.realpath(active['appPath']) or os.path.realpath(executable) != os.path.realpath(active['executablePath']):
        raise RuntimeError('LaunchServices did not prove the launched Jones Code; launch effect is unknown.')
    try: identity, _ = kernel_process_sample(pid)
    except KernelProcessError as failure:
        if failure.diagnostic['error'] != 'process-exited': raise
        raise RuntimeError('Native app exited before its identity was captured; OS consent may be required.') from None
    try: matches = os.path.samefile(identity['executable'], active['executablePath'])
    except OSError: matches = False
    if not matches:
        raise RuntimeError('Launched process identity does not match Jones Code; launch effect is unknown.')
    return identity

LAUNCH_SERVICES_SCRIPT = r'''ObjC.import("AppKit");
function reply(value) {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, function (c) {
    return "\\u" + ("000" + c.charCodeAt(0).toString(16)).slice(-4);
  });
}
function run(argv) {
  var request = JSON.parse(argv[0]);
  var workspace = $.NSWorkspace.sharedWorkspace;
  var key = $.NSWorkspaceLaunchConfigurationEnvironment;
  if (typeof workspace.launchApplicationAtURLOptionsConfigurationError !== "function" ||
      key === undefined || key.isNil())
    return reply({protocol: 1, status: "unavailable"});
  if (request.probe === true)
    return reply({protocol: 1, status: "available"});
  var error = Ref();
  var app = workspace.launchApplicationAtURLOptionsConfigurationError(
    $.NSURL.fileURLWithPathIsDirectory(request.appPath, true),
    0x80000 | 0x10000 | 0x100,
    $.NSDictionary.dictionaryWithObjectForKey($(request.environment), key),
    error);
  if (app.isNil()) {
    var cause = error[0];
    return reply({
      protocol: 1, status: "failed",
      domain: cause.isNil() ? "" : cause.domain.js,
      code: cause.isNil() ? 0 : cause.code
    });
  }
  return reply({
    protocol: 1, status: "launched", pid: app.processIdentifier,
    bundlePath: app.bundleURL.isNil() ? "" : app.bundleURL.path.js,
    executablePath: app.executableURL.isNil() ? "" : app.executableURL.path.js
  });
}
'''

def launch_services(request):
    env = {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin'}
    env.update((name, os.environ[name]) for name in ('HOME', 'TMPDIR', 'USER', 'LOGNAME') if name in os.environ)
    try:
        result = subprocess.run(['/usr/bin/osascript', '-l', 'JavaScript', '-e', LAUNCH_SERVICES_SCRIPT, json.dumps(request, sort_keys=True)],
                                env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
        if result.returncode != 0 or len(result.stdout) > 16384: raise ValueError('reply')
        reply = json.loads(result.stdout.decode('ascii'))
    except Exception as error:
        raise RuntimeError('LaunchServices request was not proved (' + type(error).__name__ + '); launch effect is unknown.') from None
    if not isinstance(reply, dict) or type(reply.get('protocol')) is not int or reply['protocol'] != 1:
        raise RuntimeError('LaunchServices reply is unknown; launch effect is unknown.')
    return reply

def launch_services_available():
    try: return launch_services({'probe': True}) == {'protocol': 1, 'status': 'available'}
    except Exception: return False

class SelectionRefused(Exception):
    def __init__(self, reason): self.reason = reason

def bounded_native_json(path, limit=1024 * 1024):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_size > limit:
            raise SelectionRefused('unknown-state')
        raw = stream.read(limit + 1)
        if len(raw) > limit: raise SelectionRefused('unknown-state')
    value = json.loads(raw)
    if not isinstance(value, dict): raise SelectionRefused('unknown-state')
    return value, raw, info

def selection_binding(active, handle, selection_path, expected_digest):
    if len(handle) != 64 or any(char not in '0123456789abcdef' for char in handle):
        raise SelectionRefused('selection-mismatch')
    path = pathlib.Path(selection_path)
    staging = manifest_path.parent / 'jones-updates' / 'staging'
    if not path.exists(): raise SelectionRefused('selection-mismatch')
    if path.parent != staging or path.is_symlink() or path.resolve(strict=True).parent != staging.resolve(strict=True):
        raise SelectionRefused('selection-mismatch')
    if not path.name.startswith(active['sourceSha'] + '-') or not path.name.endswith('.json'):
        raise SelectionRefused('selection-mismatch')
    selection, raw, info = bounded_native_json(path, 131072)
    if hashlib.sha256(raw).hexdigest() != expected_digest:
        raise SelectionRefused('selection-mismatch')
    wanted = {'schema': 1, 'source': 'jones-actions', 'home': active['home'], 'profile': active['profile'],
              'currentVersion': active['version'], 'installedSource': active['sourceSha'], 'active': active}
    if type(selection.get('schema')) is not int or any(selection.get(key) != value for key, value in wanted.items()):
        raise SelectionRefused('selection-mismatch')
    if not isinstance(selection.get('app'), dict) or selection['app'].get('handle') != handle:
        raise SelectionRefused('selection-mismatch')
    return path, selection, raw, info

def inspect_selection_transactions(active, transaction_id=None, claiming=False, staged_handle=None, retiring=None, startup=False):
    root = manifest_path.parent / 'jones-updates' / 'transactions'
    if transaction_id is not None: reject_withdrawn_preparation(transaction_id)
    if not database_present(root):
        if claiming: raise SelectionRefused('unknown-state')
        return
    if not stat.S_ISDIR(root.lstat().st_mode): raise SelectionRefused('unknown-state')
    if startup: retention_identity(root)
    count = 0
    for transaction in root.iterdir():
        count += 1
        if count > 1000 or not stat.S_ISDIR(transaction.lstat().st_mode) or len(transaction.name) != 64 or any(char not in '0123456789abcdef' for char in transaction.name):
            raise SelectionRefused('unknown-state')
        if startup: retention_identity(transaction)
        if transaction.name != retiring and database_present(transaction / 'retirement-intent.json'):
            receipt = transaction / 'retirement-receipt.json'
            if not database_present(receipt) or not stat.S_ISREG(receipt.lstat().st_mode): raise SelectionRefused('activation-pending')
        intent, journal, preparation = [transaction / name for name in ('intent.json', 'journal.json', 'prepare-intent.json')]
        prepared = any(database_present(transaction / name) for name in ('prepare-dispatched.json', 'continuation.json'))
        if transaction.name == transaction_id:
            if database_present(intent) or database_present(journal) or ((database_present(preparation) or prepared) and not claiming):
                raise SelectionRefused('activation-pending')
            if claiming and not stat.S_ISREG(preparation.lstat().st_mode): raise SelectionRefused('unknown-state')
            continue
        if database_present(journal):
            value, _, _ = bounded_native_json(journal)
            prior, _, _ = bounded_native_json(intent)
            if value.get('intent') != prior or prior.get('transactionId') != transaction.name or prior.get('protocol') != PROTOCOL or prior.get('expected', {}).get('home') != active['home']:
                raise SelectionRefused('unknown-state')
            if startup and (not warm_intent_shape(prior) or value.get('recoveryReserveCleanup') == 'held'):
                raise SelectionRefused('unknown-state')
            if value.get('phase') not in ('resumed', 'rolled-back'):
                raise SelectionRefused('activation-pending')
            if staged_handle is not None and prior.get('staged', {}).get('handle') == staged_handle:
                if value['phase'] != 'rolled-back' or prior.get('expected') != active:
                    raise SelectionRefused('activation-pending')
        elif database_present(intent) or database_present(preparation) or prepared:
            raise SelectionRefused('activation-pending')
        elif startup and next(transaction.iterdir(), None) is not None:
            # A crash before the plan binds may leave an empty transaction directory.
            raise SelectionRefused('unknown-state')

def inspect_laptop_startup(handle, selection_path, selection_sha256, manifest_sha256, lock_absent=False):
    result = {'protocol': PROTOCOL, 'operation': 'inspect-laptop-startup', 'status': 'refused'}
    try:
        runtime = manifest_path.parent
        for directory in (runtime, runtime / 'jones-updates', runtime / 'jones-updates/staging'):
            retention_identity(directory)
        active, manifest_raw, manifest_info = bounded_native_json(manifest_path)
        database_binding(active)
        if hashlib.sha256(manifest_raw).hexdigest() != manifest_sha256 or not drop_scratch_name(manifest_path, manifest_info):
            raise SelectionRefused('active-changed')
        path, _, raw, info = selection_binding(active, handle, selection_path, selection_sha256)
        if not drop_scratch_name(path, info): raise SelectionRefused('selection-mismatch')
        maintenance = runtime / 'jones-maintenance'
        if os.path.lexists(maintenance): raise SelectionRefused('maintenance-pending')
        inspect_selection_transactions(active, staged_handle=handle, startup=True)
        manual = runtime / 'jones-manual-installs'
        if os.path.lexists(manual):
            retention_identity(manual)
            for count, directory in enumerate(manual.iterdir(), 1):
                if count > 1000 or not database_hex(directory.name):
                    raise SelectionRefused('unknown-state')
                retention_identity(directory)
                receipt, _ = database_read(directory / 'receipt.json')
                if (receipt.get('protocol') != PROTOCOL or receipt.get('operation') != 'manual-install' or
                    receipt.get('transactionId') != directory.name or
                    (receipt.get('phase') != 'launched' and not manual_aborted_before_swap(directory))):
                    raise SelectionRefused('manual-install-pending')
        _, manifest_current, manifest_stat = bounded_native_json(manifest_path)
        _, _, selection_current, selection_stat = selection_binding(active, handle, path, selection_sha256)
        if (manifest_current != manifest_raw or not os.path.samestat(manifest_info, manifest_stat) or
            selection_current != raw or not os.path.samestat(info, selection_stat) or os.path.lexists(maintenance)):
            raise SelectionRefused('native-binding-changed')
        if lock_absent:
            # Helpers publish the persistent lock before any activation writes.
            if os.path.lexists(lock_path): raise SelectionRefused('activation-lock-changed')
        else: require_retention_exclusion()
        return dict(result, status='settled', manifestSha256=manifest_sha256, selectionSha256=selection_sha256)
    except SelectionRefused as refused:
        return dict(result, reason=refused.reason)
    except Exception:
        return dict(result, reason='unknown-state')

def pre_swap_preparation_recovery(request, request_path, request_sha256, active, manifest_raw):
    if set(request) != {'manifestSha256', 'observed', 'preSwapPreparationRecovery'}: raise SelectionRefused('unknown-transaction')
    approval = request['preSwapPreparationRecovery']
    if not isinstance(approval, dict) or set(approval) != {'transactionId', 'journalSha256', 'intentSha256'} or any(not isinstance(value, str) or len(value) != 64 or any(char not in '0123456789abcdef' for char in value) for value in approval.values()):
        raise SelectionRefused('unknown-transaction')
    if request['observed'] != active: raise SelectionRefused('running-changed')
    root = manifest_path.parent / 'jones-updates' / 'transactions'
    tx = root / approval['transactionId']
    if root.is_symlink() or tx.is_symlink() or not tx.is_dir() or tx.resolve(strict=True) != tx:
        raise SelectionRefused('unknown-transaction')
    entries = list(root.iterdir())
    if len(entries) > 1000: raise SelectionRefused('unknown-transaction')
    directory_identities = {path: (path.stat().st_dev, path.stat().st_ino, path.stat().st_mtime_ns) for path in entries + [root]}
    sibling_records = {}
    for other in entries:
        if other == tx: continue
        if other.is_symlink() or not other.is_dir() or len(other.name) != 64 or any(char not in '0123456789abcdef' for char in other.name): raise SelectionRefused('unknown-transaction')
        value = bounded_native_json(other / 'journal.json')[0]
        prior = bounded_native_json(other / 'intent.json')[0]
        if value.get('phase') not in ('resumed', 'rolled-back') or value.get('intent') != prior or prior.get('transactionId') != other.name or prior.get('protocol') != PROTOCOL or prior.get('expected', {}).get('home') != active['home'] or ((other / 'retirement-intent.json').exists() and not (other / 'retirement-receipt.json').exists()):
            raise SelectionRefused('unknown-transaction')
        for name in ('journal.json', 'intent.json'):
            _, raw, info = bounded_native_json(other / name)
            sibling_records[other / name] = (raw, info.st_dev, info.st_ino)
    allowed = {'intent.json', 'journal.json', 'prepare-intent.json', 'prepare-dispatched.json', 'continuation.json', 'activation-request.json', 'prepare-request.json', 'prepare-failure.json', 'recovery-reserve.bin'}
    entry_names = sorted(child.name for child in entries)
    def inspect():
        if root.is_symlink() or tx.is_symlink() or tx.resolve(strict=True) != tx or sorted(child.name for child in root.iterdir()) != entry_names: raise SelectionRefused('unknown-transaction')
        for path, identity in directory_identities.items():
            info = path.lstat()
            if not stat.S_ISDIR(info.st_mode) or (info.st_dev, info.st_ino, info.st_mtime_ns) != identity: raise SelectionRefused('unknown-transaction')
        for path, identity in sibling_records.items():
            _, raw, info = bounded_native_json(path)
            if (raw, info.st_dev, info.st_ino) != identity: raise SelectionRefused('unknown-transaction')
        names = {child.name for child in tx.iterdir()}
        if not names <= allowed: raise SelectionRefused('activation-incomplete')
        records = {name: bounded_native_json(tx / name) for name in names if name.endswith('.json')}
        journal, journal_raw, _ = records['journal.json']
        intent, intent_raw, _ = records['intent.json']
        if hashlib.sha256(intent_raw).hexdigest() != approval['intentSha256']: raise SelectionRefused('running-changed')
        terminal = journal.get('phase') == 'rolled-back' and journal.get('preSwapPreparationRecovery') == approval
        keys = {'intent', 'phase', 'message', 'storage', 'recoveryReserves', 'incomingBundle', 'previousBundle'} | ({'preSwapPreparationRecovery'} if terminal else set())
        if not set(journal) <= keys or (not terminal and (journal.get('phase') != 'blocked' or hashlib.sha256(journal_raw).hexdigest() != approval['journalSha256'])):
            raise SelectionRefused('activation-incomplete')
        if not warm_intent_shape(intent) or type(intent['protocol']) is not int or intent['protocol'] != PROTOCOL or intent['transactionId'] != tx.name or intent['expected'] != active or journal['intent'] != intent or intent['continuationReceipt'] != str(tx / 'continuation.json') or not valid_activation_processes(intent['processes']) or not isinstance(intent['listener'], str) or not intent['listener'].strip():
            raise SelectionRefused('unknown-transaction')
        staged = intent['staged']
        claim, claim_raw, _ = records['prepare-intent.json']
        path, selection, selection_raw, selection_info = selection_binding(active, staged['handle'], claim['selectionPath'], claim['selectionSha256'])
        if claim != preparation_claim(active, staged['handle'], tx.name, path, claim['selectionSha256'], claim['preparationClaimProtocol']) or records['prepare-dispatched.json'][0] != claim or records['continuation.json'][0] != dict(claim, prepared=True) or selection['app'] != staged:
            raise SelectionRefused('claim-mismatch')
        attempt_selection_binding(active, staged['handle'], tx.name, path, claim['selectionSha256'])
        attempt_path = manifest_path.parent / 'jones-updates' / 'attempt-selections' / (hashlib.sha256((str(path) + '\n' + claim['selectionSha256']).encode()).hexdigest() + '.json')
        _, attempt_raw, attempt_info = bounded_native_json(attempt_path)
        if 'activation-request.json' in records and records['activation-request.json'][0] != intent: raise SelectionRefused('claim-mismatch')
        if 'prepare-request.json' in records:
            prepare = records['prepare-request.json'][0]
            if set(prepare) != {'protocol', 'transactionId', 'stagedHandle', 'claimSha256', 'processes'} or type(prepare['protocol']) is not int or prepare['protocol'] != PROTOCOL or prepare['transactionId'] != tx.name or prepare['stagedHandle'] != staged['handle'] or prepare['claimSha256'] != hashlib.sha256(claim_raw).hexdigest() or not valid_process_proofs(prepare['processes']): raise SelectionRefused('claim-mismatch')
        if 'prepare-failure.json' in records:
            failure = records['prepare-failure.json'][0]
            if set(failure) != {'protocol', 'reason'} or type(failure['protocol']) is not int or failure['protocol'] != PROTOCOL or not isinstance(failure['reason'], str): raise SelectionRefused('unknown-transaction')
        verify_app(staged, active)
        stable = pathlib.Path(active['appPath'])
        incoming = stable.with_name(stable.name + '.jones-incoming-' + tx.name)
        recorded_previous_bundle(active, journal)
        if journal.get('incomingBundle') != str(incoming) or 'previousBundle' not in journal or existing_previous_bundles(active) or incoming.is_symlink() or not incoming.is_dir(): raise SelectionRefused('activation-incomplete')
        bundle_identity(active)
        incoming_binding = dict(staged, appPath=str(incoming), executablePath=str(incoming / pathlib.Path(staged['executablePath']).relative_to(staged['appPath'])))
        bundle_identity(incoming_binding, stable=False)
        if app_digest(stable) != active['appDigest'] or app_digest(incoming) != staged['appDigest']: raise SelectionRefused('running-changed')
        activation_proofs = original_role_proofs(intent['processes'], records.get('prepare-request.json', ({},))[0]) if valid_process_roles(intent['processes']) else intent['processes']
        if any(alive(proof) for proof in activation_proofs): raise SelectionRefused('writer-active')
        if 'prepare-request.json' in records and any(alive(proof) for proof in records['prepare-request.json'][0]['processes']): raise SelectionRefused('writer-active')
        reserve_identities = []
        reserves = journal.get('recoveryReserves', [])
        if not isinstance(reserves, list) or len(reserves) > 3: raise SelectionRefused('unknown-transaction')
        for reserve in reserves:
            reserve_path = pathlib.Path(reserve['path'])
            if reserve_path not in (tx / 'recovery-reserve.bin', tx / 'recovery-journal-reserve.bin', stable.parent / ('.jones-recovery-reserve-' + tx.name)): raise SelectionRefused('unknown-transaction')
            if not reserve_path.exists() and not reserve_path.is_symlink():
                if reserve_path == tx / 'recovery-journal-reserve.bin' and reserve.get('purpose') == 'journal': continue
                raise SelectionRefused('unknown-transaction')
            info = reserve_path.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or str(info.st_dev) != reserve['device'] or str(info.st_ino) != reserve['inode'] or info.st_size != reserve['bytes']: raise SelectionRefused('unknown-transaction')
            reserve_identities.append((str(reserve_path), info.st_dev, info.st_ino, info.st_size))
        if 'recovery-reserve.bin' in names and not any(value[0] == str(tx / 'recovery-reserve.bin') for value in reserve_identities): raise SelectionRefused('unknown-transaction')
        if manifest_path.read_bytes() != manifest_raw or digest(request_path) != request_sha256: raise SelectionRefused('running-changed')
        evidence = ({name: (raw, info.st_dev, info.st_ino) for name, (_, raw, info) in records.items()}, (selection_raw, selection_info.st_dev, selection_info.st_ino), (attempt_raw, attempt_info.st_dev, attempt_info.st_ino), reserve_identities)
        return journal, terminal, evidence
    journal, terminal, evidence = inspect()
    connections = []
    try:
        prove_quiescence(active)
        connections = acquire_writer_exclusion(active, initialize=False)
        prove_quiescence(active)
        current, completed, current_evidence = inspect()
        if current_evidence != evidence or current != journal or completed != terminal: raise SelectionRefused('running-changed')
        if not terminal:
            try:
                durable(tx / 'journal.json', dict(journal, phase='rolled-back', preSwapPreparationRecovery=approval,
                        message='Explicit pre-swap recovery proved the unchanged previous app and stopped writers; artifacts retained.'))
            except Exception:
                return {'protocol': PROTOCOL, 'status': 'uncertain', 'reason': 'journal-publication-unknown'}
        return {'protocol': PROTOCOL, 'status': 'reconciled', 'active': active}
    finally:
        release_writer_exclusion(connections)

def reconcile_running(request_path, request_sha256):
    result = {'protocol': PROTOCOL, 'status': 'refused'}
    try:
        request, raw, _ = bounded_native_json(request_path)
        if hashlib.sha256(raw).hexdigest() != request_sha256: raise SelectionRefused('running-changed')
        active, manifest_raw, _ = bounded_native_json(manifest_path)
        if hashlib.sha256(manifest_raw).hexdigest() != request.get('manifestSha256'):
            raise SelectionRefused('running-changed')
        observed = request['observed']
        if observed.get('protocol') != PROTOCOL or observed.get('owner') != 'desktop': raise SelectionRefused('running-changed')
        for key in ('home', 'databasePath', 'profile', 'appPath', 'executablePath'):
            if str(pathlib.Path(observed[key]).resolve(strict=True)) != observed[key]: raise SelectionRefused('running-changed')
        if pathlib.Path(observed['home']) / 'runtime' / 'jones-active-install.json' != manifest_path:
            raise SelectionRefused('running-changed')
        if pathlib.Path(observed['databasePath']).parent != pathlib.Path(observed['home']) / 'userdata':
            raise SelectionRefused('running-changed')
        if (pathlib.Path(observed['databasePath']).parent / 'environment-id').read_text().strip() != observed['environmentId']:
            raise SelectionRefused('running-changed')
        bundle_identity(observed)
        if (manifest_path.parent / 'jones-maintenance').exists(): raise SelectionRefused('unknown-transaction')
        if 'preSwapPreparationRecovery' in request:
            return pre_swap_preparation_recovery(request, request_path, request_sha256, active, manifest_raw)
        root = manifest_path.parent / 'jones-updates' / 'transactions'
        pending, resolved = [], None
        entries = list(root.iterdir()) if root.exists() else []
        if root.is_symlink() or len(entries) > 1000: raise SelectionRefused('unknown-transaction')
        observed_digest = None
        for tx in entries:
            if tx.is_symlink() or not tx.is_dir() or len(tx.name) != 64 or any(char not in '0123456789abcdef' for char in tx.name):
                raise SelectionRefused('unknown-transaction')
            journal_path, intent_path = tx / 'journal.json', tx / 'intent.json'
            journal = bounded_native_json(journal_path)[0] if journal_path.exists() else None
            if journal is not None:
                recorded = journal.get('intent', {})
                if not isinstance(recorded, dict) or recorded.get('protocol') != PROTOCOL or recorded.get('transactionId') != tx.name or any(key in recorded for key in ('kind', 'maintenanceGeneration', 'handoffSha256', 'stateTransaction')):
                    raise SelectionRefused('unknown-transaction')
                if journal.get('phase') in ('resumed', 'rolled-back'): continue
            if (tx / 'retirement-intent.json').exists() and not (tx / 'retirement-receipt.json').exists():
                raise SelectionRefused('restore-incomplete')
            retained = tx / 'advanced-state' / 'retained.json'
            guard_path = tx / 'advanced-state-authority-guard.json'
            if (guard_path.exists() or (tx / 'advanced-state').exists()) and not retained.exists():
                raise SelectionRefused('restore-incomplete')
            if not intent_path.exists():
                if journal is not None or any((tx / name).exists() for name in ('prepare-intent.json', 'prepare-dispatched.json', 'continuation.json')):
                    raise SelectionRefused('preparation-incomplete')
                continue
            intent, _, _ = bounded_native_json(intent_path)
            if intent.get('protocol') != PROTOCOL or intent.get('transactionId') != tx.name or any(key in intent for key in ('kind', 'maintenanceGeneration', 'handoffSha256', 'stateTransaction')) or (journal is not None and journal.get('intent') != intent):
                raise SelectionRefused('unknown-transaction')
            previous, staged = intent['expected'], intent['staged']
            if any(previous.get(key) != observed[key] for key in ('home', 'databasePath', 'profile', 'environmentId', 'appPath')):
                raise SelectionRefused('unknown-transaction')
            target = dict(previous, generation=tx.name, transactionId=tx.name,
                          **{key: staged[key] for key in ('version', 'sourceSha', 'sourceTree', 'appDigest')},
                          executablePath=str(pathlib.Path(previous['appPath']) / pathlib.Path(staged['executablePath']).relative_to(staged['appPath'])))
            identity = ('version', 'sourceSha', 'sourceTree', 'appPath', 'executablePath')
            matches_old = all(previous.get(key) == observed[key] for key in identity)
            matches_target = all(target.get(key) == observed[key] for key in identity)
            if observed_digest is None: observed_digest = app_digest(observed['appPath'])
            matches_old = matches_old and (previous.get('appDigest') is None or previous['appDigest'] == observed_digest)
            matches_target = matches_target and target['appDigest'] == observed_digest
            if matches_old == matches_target or active not in (previous, target): raise SelectionRefused('running-changed')
            if matches_target and (type(staged.get('startupGateProtocol')) is not int or staged['startupGateProtocol'] != STARTUP_GATE_PROTOCOL):
                raise SelectionRefused('running-changed')
            phase = journal.get('phase') if journal is not None else None
            restored = False
            if retained.exists():
                retained_state, _, _ = bounded_native_json(retained)
                if retained_state != {'protocol': PROTOCOL, 'previous': previous} or not guard_path.exists():
                    raise SelectionRefused('restore-incomplete')
                guard_record, _, _ = bounded_native_json(guard_path)
                guard = guard_record.get('guard')
                configured_authority = os.environ.get('T3CODE_NATIVE_AUTHORITY_STATE_DIR', '').strip()
                if configured_authority == '~': configured_authority = os.path.expanduser('~')
                elif configured_authority.startswith(('~/', '~\\')): configured_authority = os.path.join(os.path.expanduser('~'), configured_authority[2:])
                authority_directory = pathlib.Path(os.path.abspath(configured_authority)) if configured_authority else pathlib.Path(previous['home']) / 'native-store-authority'
                authority_path = authority_directory / 'native-store-authority-v1.json'
                if guard == {'kind': 'absent'}:
                    restored = not authority_path.exists()
                elif isinstance(guard, dict) and guard.get('kind') == 'fenced' and guard.get('environmentId') == previous['environmentId']:
                    authority, _, _ = bounded_native_json(authority_path)
                    restored = authority.get('state') == 'active' and authority.get('transition_id') is None and authority.get('authority_namespace') == guard.get('authorityNamespace') and authority.get('store_generation') == guard.get('storeGeneration', 0) + 1
                if not restored: raise SelectionRefused('restore-incomplete')
            before_swap = phase in (None, 'intent', 'preparing', 'quiescent', 'paired', 'swap-intent')
            if matches_old:
                if active != previous or not (restored or before_swap): raise SelectionRefused('activation-incomplete')
            elif active != target or phase not in ('committed', 'resume-intent', 'resumed'):
                raise SelectionRefused('activation-incomplete')
            terminal, binding = ('rolled-back', previous) if matches_old else ('resumed', target)
            if resolved is not None and resolved != binding: raise SelectionRefused('unknown-transaction')
            resolved = binding
            left = set_aside(journal_path.parent, previous) if matches_old else {}
            pending.append((journal_path, dict(journal or {}, intent=intent, phase=terminal, **left,
                message='Interrupted update resolved from the running app; ' + ('previous version remains active.' if matches_old else 'target version is active.'))))
        next_active = resolved or observed
        if manifest_path.read_bytes() != manifest_raw: raise SelectionRefused('running-changed')
        if next_active != active:
            # Keep one preimage under the same helper lock as activation and adoption.
            durable(manifest_path.with_name(manifest_path.name + '.superseded'), active)
            if manifest_path.read_bytes() != manifest_raw: raise SelectionRefused('running-changed')
            durable(manifest_path, next_active)
        for journal_path, journal in pending: durable(journal_path, journal)
        return dict(result, status='reconciled', active=next_active)
    except SelectionRefused as error:
        return dict(result, reason=error.reason)
    except Exception:
        return dict(result, reason='unknown-transaction')

def preparation_claim(active, staged_handle, transaction_id, selection_path, selection_digest, claim_protocol=2):
    if type(claim_protocol) is not int or claim_protocol not in (2, 3): raise SelectionRefused('claim-mismatch')
    return dict(protocol=PROTOCOL, preparationClaimProtocol=claim_protocol, stagedHandle=staged_handle, transactionId=transaction_id,
                selectionPath=str(selection_path), selectionSha256=selection_digest,
                **{key: active[key] for key in ('home', 'databasePath', 'profile', 'environmentId')})

def attempt_selection_binding(active, staged_handle, transaction_id, selection_path, selection_digest):
    key = hashlib.sha256((str(selection_path) + '\n' + selection_digest).encode()).hexdigest()
    path = manifest_path.parent / 'jones-updates' / 'attempt-selections' / (key + '.json')
    value, _, _ = bounded_native_json(path)
    expected = {'protocol': PROTOCOL, 'transactionId': transaction_id, 'stagedHandle': staged_handle,
                'selectionPath': str(selection_path), 'selectionSha256': selection_digest, 'expected': active}
    if type(value.get('protocol')) is not int or value != expected: raise SelectionRefused('selection-mismatch')

# Dispatch records remain held unless an exact protocol-3 withdrawal excludes
# activation. Older helpers reject protocol 3 before accepting any intent.
PREPARATION_RECORDS = ('prepare-intent.json', 'prepare-request.json', 'prepare-refused.json', 'prepare-failure.json',
                       'preparation-retirement.json', 'attempt-selection.json')
DISPATCHED_RECORDS = ('prepare-dispatched.json', 'continuation.json', 'activation-request.json', 'intent.json', 'journal.json')
WITHDRAWAL_RECORDS = ('prepare-dispatched.json', 'continuation.json', 'activation-request.json', 'preparation-withdrawal.json')
# Every record that is written beside its place first. nativeWriterFence.ts and rescue-laptop-update.py list the same ones.
UPDATE_RECORDS = PREPARATION_RECORDS + DISPATCHED_RECORDS + ('preparation-withdrawal.json', 'preparation-retirement-receipt.json',
                  'trial-descriptor.json', 'commit-grant.json', 'advanced-state-authority-guard.json', 'retirement-intent.json', 'retirement-receipt.json', 'pair.json', 'retained.json')

def reject_withdrawn_preparation(transaction_id):
    updates = manifest_path.parent / 'jones-updates'
    for parent in ('transactions', 'retired-preparations'):
        marker = updates / parent / transaction_id / 'preparation-withdrawal.json'
        if marker.exists() or marker.is_symlink(): raise SelectionRefused('preparation-withdrawn')

def preparation_withdrawal_record(active, transaction_id, claim, claim_sha):
    if claim.get('preparationClaimProtocol') != 3: raise SelectionRefused('legacy-withdrawal-unsafe')
    return {'protocol': PROTOCOL, 'withdrawalProtocol': 1, 'transactionId': transaction_id,
            'claimSha256': claim_sha, 'claim': claim, 'expected': active, 'evidence': 'withdrawal-protocol'}

def validate_preparation_withdrawal(value, active, transaction_id, claim, claim_sha):
    expected = preparation_withdrawal_record(active, transaction_id, claim, claim_sha)
    if json.dumps(value, sort_keys=True, separators=(',', ':')) != json.dumps(expected, sort_keys=True, separators=(',', ':')):
        raise SelectionRefused('withdrawal-mismatch')

def valid_kernel_process(proof):
    return isinstance(proof, dict) and set(proof) == {'pid', 'startSec', 'startUsec', 'executable'} and type(proof['pid']) is int and 0 < proof['pid'] <= 2147483647 and type(proof['startSec']) is int and 0 <= proof['startSec'] <= 18446744073709551615 and type(proof['startUsec']) is int and 0 <= proof['startUsec'] < 1000000 and isinstance(proof['executable'], str) and proof['executable'].startswith('/') and len(proof['executable'].encode('utf8')) < 4096 and '\0' not in proof['executable']

def unique_processes(proofs):
    return len({proof['pid'] for proof in proofs}) == len(proofs)

def valid_kernel_processes(proofs):
    return isinstance(proofs, list) and 0 < len(proofs) <= 256 and all(valid_kernel_process(proof) for proof in proofs) and unique_processes(proofs)

def valid_process_roles(proofs):
    return isinstance(proofs, list) and 0 < len(proofs) <= 256 and all(isinstance(proof, dict) and set(proof) == {'pid', 'role'} and type(proof['pid']) is int and 0 < proof['pid'] <= 2147483647 and proof['role'] in ('main', 'backend') for proof in proofs) and unique_processes(proofs) and sum(proof['role'] == 'main' for proof in proofs) == 1

def valid_activation_processes(proofs):
    return valid_process_roles(proofs) or valid_legacy_processes(proofs)

def original_role_proofs(roles, prepare):
    if not valid_process_roles(roles) or not isinstance(prepare, dict) or not valid_kernel_processes(prepare.get('processes')):
        raise SelectionRefused('claim-mismatch')
    originals = {proof['pid']: proof for proof in prepare['processes']}
    if set(originals) != {role['pid'] for role in roles}: raise SelectionRefused('claim-mismatch')
    return [originals[role['pid']] for role in roles]

def original_activation_proofs(intent, tx, expected_claim):
    if not valid_process_roles(intent['processes']):
        if not valid_legacy_processes(intent['processes']): raise SelectionRefused('unknown-state')
        return intent['processes']
    claim, raw, _ = bounded_native_json(tx / 'prepare-intent.json')
    prepare, _, _ = bounded_native_json(tx / 'prepare-request.json')
    if claim != expected_claim: raise SelectionRefused('claim-mismatch')
    if set(prepare) != {'protocol', 'transactionId', 'stagedHandle', 'claimSha256', 'processes'} or type(prepare['protocol']) is not int or prepare['protocol'] != PROTOCOL or prepare['transactionId'] != intent['transactionId'] or prepare['stagedHandle'] != intent['staged']['handle'] or prepare['claimSha256'] != hashlib.sha256(raw).hexdigest():
        raise SelectionRefused('claim-mismatch')
    return original_role_proofs(intent['processes'], prepare)

def capture_activation_processes(intent, originals):
    if not valid_process_roles(intent['processes']): return originals
    main = next(role['pid'] for role in intent['processes'] if role['role'] == 'main')
    if main != os.getppid(): raise KernelProcessError('process-inspection-failed', 'helper-parent')
    for role, original in zip(intent['processes'], originals):
        try: current, parent = kernel_process_sample(role['pid'])
        except KernelProcessError as failure:
            if role['role'] == 'backend' and failure.diagnostic['error'] == 'process-exited': continue
            raise
        if current != original:
            if role['role'] == 'backend': continue
            raise KernelProcessError('process-inspection-failed', 'main-identity')
        if role['role'] == 'backend' and parent != main:
            raise KernelProcessError('process-inspection-failed', 'backend-parent')
    return originals

def valid_process_proofs(proofs):
    return valid_kernel_processes(proofs) or valid_legacy_processes(proofs)

def valid_legacy_processes(proofs):
    return isinstance(proofs, list) and 0 < len(proofs) <= 256 and all(
        isinstance(proof, dict) and set(proof) == {'pid', 'identity'} and type(proof['pid']) is int and proof['pid'] > 0 and isinstance(proof['identity'], str) and proof['identity'].strip()
        for proof in proofs)

def process_exited(proof):
    if valid_kernel_process(proof): return not alive(proof)
    if not isinstance(proof, dict) or set(proof) != {'pid', 'identity'} or type(proof['pid']) is not int or proof['pid'] <= 0 or not isinstance(proof['identity'], str) or not proof['identity'].strip():
        raise SelectionRefused('unknown-state')
    identity = process_identity(proof['pid'])
    if identity is None: return True
    if identity == proof['identity']: return False
    start = process_start(proof['pid'])
    if start is None or start[0].startswith('Z'): return True
    # A different birth time proves the recorded process exited and its PID was reused.
    if not ' '.join(proof['identity'].split()).startswith(start[1] + ' '): return True
    raise SelectionRefused('writer-unknown')

def preparation_context(active, transaction_id, allow_dispatched=False):
    if (manifest_path.parent / 'jones-maintenance').exists(): raise SelectionRefused('unknown-state')
    updates = manifest_path.parent / 'jones-updates'
    tx = updates / 'transactions' / transaction_id
    if tx.is_symlink() or not tx.is_dir() or tx.resolve(strict=True) != tx: raise SelectionRefused('unknown-transaction')
    names = sorted(child.name for child in tx.iterdir())
    withdrawn = 'preparation-withdrawal.json' in names
    if any(name in ('intent.json', 'journal.json') for name in names) or (not (allow_dispatched or withdrawn) and any(name in DISPATCHED_RECORDS for name in names)):
        raise SelectionRefused('preparation-dispatched')
    if 'prepare-intent.json' not in names: raise SelectionRefused('unknown-transaction')
    allowed = PREPARATION_RECORDS + (WITHDRAWAL_RECORDS if allow_dispatched or withdrawn else ())
    if any(name not in allowed for name in names): raise SelectionRefused('unknown-state')
    records = {name: bounded_native_json(tx / name)[:2] for name in names}
    claim, claim_raw = records['prepare-intent.json']
    handle, selection_path, selection_digest = (claim.get(key) for key in ('stagedHandle', 'selectionPath', 'selectionSha256'))
    if not all(isinstance(value, str) for value in (handle, selection_path, selection_digest)) or any(type(claim.get(key)) is not int for key in ('protocol', 'preparationClaimProtocol')):
        raise SelectionRefused('claim-mismatch')
    path, selection, _, _ = selection_binding(active, handle, selection_path, selection_digest)
    if claim != preparation_claim(active, handle, transaction_id, path, selection_digest, claim['preparationClaimProtocol']): raise SelectionRefused('claim-mismatch')
    attempt = updates / 'attempt-selections' / (hashlib.sha256((str(path) + '\n' + selection_digest).encode()).hexdigest() + '.json')
    # An interrupted retirement may already hold the binding inside the transaction.
    attempt_value, attempt_raw = records['attempt-selection.json'] if 'attempt-selection.json' in records else bounded_native_json(attempt)[:2]
    if type(attempt_value.get('protocol')) is not int or attempt_value != {'protocol': PROTOCOL, 'transactionId': transaction_id, 'stagedHandle': handle, 'selectionPath': str(path), 'selectionSha256': selection_digest, 'expected': active}:
        raise SelectionRefused('selection-mismatch')
    claim_sha = hashlib.sha256(claim_raw).hexdigest()
    evidence = None
    if allow_dispatched or withdrawn:
        for name, expected_record in (('prepare-dispatched.json', claim), ('continuation.json', dict(claim, prepared=True))):
            if name in records:
                value = records[name][0]
                if any(type(value.get(key)) is not int for key in ('protocol', 'preparationClaimProtocol')) or value != expected_record:
                    raise SelectionRefused('claim-mismatch')
        if 'continuation.json' in records and 'prepare-dispatched.json' not in records: raise SelectionRefused('unknown-state')
        if 'activation-request.json' in records:
            request = records['activation-request.json'][0]
            if not warm_intent_shape(request) or type(request['protocol']) is not int or request['protocol'] != PROTOCOL or request['transactionId'] != transaction_id or request['expected'] != active or request['staged'] != selection['app'] or request['continuationReceipt'] != str(tx / 'continuation.json') or not valid_activation_processes(request['processes']) or not isinstance(request['listener'], str) or not request['listener'].strip():
                raise SelectionRefused('claim-mismatch')
        if 'prepare-failure.json' in records:
            failure = records['prepare-failure.json'][0]
            if set(failure) != {'protocol', 'reason'} or type(failure['protocol']) is not int or failure['protocol'] != PROTOCOL or not isinstance(failure['reason'], str):
                raise SelectionRefused('unknown-state')
        if 'prepare-request.json' in records:
            request = records['prepare-request.json'][0]
            if set(request) != {'protocol', 'transactionId', 'stagedHandle', 'claimSha256', 'processes'} or type(request['protocol']) is not int or request['protocol'] != PROTOCOL or request['transactionId'] != transaction_id or request['stagedHandle'] != handle or request['claimSha256'] != claim_sha or not valid_process_proofs(request['processes']):
                raise SelectionRefused('claim-mismatch')
        if 'activation-request.json' in records and valid_process_roles(records['activation-request.json'][0]['processes']):
            original_role_proofs(records['activation-request.json'][0]['processes'], records.get('prepare-request.json', ({},))[0])
        if withdrawn:
            validate_preparation_withdrawal(records['preparation-withdrawal.json'][0], active, transaction_id, claim, claim_sha)
            evidence = 'withdrawn'
    if 'prepare-refused.json' in records:
        refusal = records['prepare-refused.json'][0]
        if set(refusal) != {'protocol', 'transactionId', 'stagedHandle', 'claimSha256', 'reason'} or type(refusal['protocol']) is not int or refusal['protocol'] != PROTOCOL or refusal['transactionId'] != transaction_id or refusal['stagedHandle'] != handle or refusal['claimSha256'] != claim_sha or not isinstance(refusal['reason'], str):
            raise SelectionRefused('unknown-state')
        if evidence is None: evidence = 'backend-refused'
    if evidence is None and not allow_dispatched and 'prepare-request.json' in records:
        request = records['prepare-request.json'][0]
        proofs = request.get('processes')
        if set(request) != {'protocol', 'transactionId', 'stagedHandle', 'claimSha256', 'processes'} or type(request['protocol']) is not int or request['protocol'] != PROTOCOL or request['transactionId'] != transaction_id or request['stagedHandle'] != handle or request['claimSha256'] != claim_sha or not valid_process_proofs(proofs):
            raise SelectionRefused('unknown-state')
        # The desktop and every backend that could receive this claim's one request have exited.
        if all(process_exited(proof) for proof in proofs): evidence = 'requester-exited'
    plan = {'protocol': PROTOCOL, 'transactionId': transaction_id, 'activeBinding': active,
            'records': {name: hashlib.sha256(raw).hexdigest() for name, (_, raw) in records.items() if name not in ('attempt-selection.json', 'preparation-retirement.json')},
            'attemptSelection': str(attempt), 'attemptSha256': hashlib.sha256(attempt_raw).hexdigest(),
            'retiredPath': str(updates / 'retired-preparations' / transaction_id)}
    return tx, plan, records, evidence

def withdrawal_command(active, transaction_id, handle, selection_path, selection_digest, claim_sha):
    result = {'protocol': PROTOCOL, 'operation': 'withdraw-preparation', 'transactionId': transaction_id}
    changed = False
    try:
        if not isinstance(transaction_id, str) or len(transaction_id) != 64 or any(char not in '0123456789abcdef' for char in transaction_id):
            raise SelectionRefused('unknown-transaction')
        if read(manifest_path) != active: raise SelectionRefused('active-changed')
        tx, plan, records, _ = preparation_context(active, transaction_id, allow_dispatched=True)
        claim, raw = records['prepare-intent.json']
        if hashlib.sha256(raw).hexdigest() != claim_sha or any(claim.get(key) != value for key, value in (
            ('stagedHandle', handle), ('selectionPath', selection_path), ('selectionSha256', selection_digest))):
            raise SelectionRefused('claim-mismatch')
        proof = preparation_withdrawal_record(active, transaction_id, claim, claim_sha)
        path = tx / 'preparation-withdrawal.json'
        if 'preparation-retirement.json' in records:
            if 'preparation-withdrawal.json' not in records: raise SelectionRefused('retirement-pending')
            if records['preparation-retirement.json'][0] != {'protocol': PROTOCOL, 'planSha256': retirement_digest(plan), 'plan': plan, 'evidence': 'withdrawn'}:
                raise SelectionRefused('unknown-retirement')
        changed = True
        if 'preparation-withdrawal.json' not in records: durable(path, proof, True)
        observed, raw, _ = bounded_native_json(path)
        validate_preparation_withdrawal(observed, active, transaction_id, claim, claim_sha)
        sync_parent(path)
        return dict(result, status='withdrawn', claimSha256=claim_sha, proofPath=str(path), proofSha256=hashlib.sha256(raw).hexdigest())
    except SelectionRefused as failure:
        return dict(result, status='uncertain' if changed else 'refused', reason=failure.reason)
    except Exception:
        return dict(result, status='uncertain' if changed else 'refused', reason='reconciliation-required' if changed else 'unknown-state')

def preparation_command(operation, active, transaction_id, plan_sha=None, quiescent=False):
    result = {'protocol': PROTOCOL, 'operation': operation, 'transactionId': transaction_id}
    connections, changed, summary = [], False, {}
    try:
        if not isinstance(transaction_id, str) or len(transaction_id) != 64 or any(char not in '0123456789abcdef' for char in transaction_id):
            raise SelectionRefused('unknown-transaction')
        updates = manifest_path.parent / 'jones-updates'
        tx, retired = updates / 'transactions' / transaction_id, updates / 'retired-preparations' / transaction_id
        if retired.parent.is_symlink() or retired.is_symlink(): raise SelectionRefused('unknown-state')
        if not tx.exists() and not tx.is_symlink() and retired.is_dir():
            # The directory rename committed retirement; only its receipt can remain.
            changed = True
            intent, _, _ = bounded_native_json(retired / 'preparation-retirement.json')
            approved, receipt_path = intent.get('planSha256'), retired / 'preparation-retirement-receipt.json'
            receipt = {'protocol': PROTOCOL, 'transactionId': transaction_id, 'planSha256': approved, 'status': 'retired', 'evidence': intent.get('evidence')}
            if receipt_path.exists():
                if bounded_native_json(receipt_path)[0] != receipt: raise SelectionRefused('unknown-retirement')
            elif operation == 'inspect-preparation':
                return dict(result, status='ready', planSha256=approved, evidence=receipt['evidence'], retiredPath=str(retired), reconciliation=True)
            elif plan_sha != approved: raise SelectionRefused('plan-changed')
            else: durable(receipt_path, receipt, True)
            return dict(result, status='retired', planSha256=approved, evidence=receipt['evidence'], retiredPath=str(retired))
        tx, plan, records, evidence = preparation_context(active, transaction_id)
        approved = retirement_digest(plan)
        summary = {'planSha256': approved, 'records': plan['records'], 'attemptSelection': plan['attemptSelection'], 'retiredPath': plan['retiredPath']}
        if 'preparation-retirement.json' in records:
            # Its evidence was proved before the intent was recorded; finish the same plan.
            changed = True
            intent = records['preparation-retirement.json'][0]
            if intent.get('protocol') != PROTOCOL or intent.get('planSha256') != approved or intent.get('plan') != plan or intent.get('evidence') not in ('backend-refused', 'requester-exited', 'writers-quiescent', 'withdrawn'):
                raise SelectionRefused('plan-changed')
            evidence = intent['evidence']
        elif evidence is None and quiescent:
            # Operator route: the app is quit, so no admitted writer holds a native lease.
            try: connections = acquire_writer_exclusion(active, initialize=False)
            except sqlite3.OperationalError: raise SelectionRefused('writer-busy')
            except (OSError, RuntimeError): raise SelectionRefused('writer-lease-unknown')
            try: prove_quiescence(active)
            except (OSError, RuntimeError, subprocess.SubprocessError): raise SelectionRefused('writer-active')
            evidence = 'writers-quiescent'
        if evidence is None: raise SelectionRefused('writer-unknown')
        if operation == 'inspect-preparation': return dict(result, status='ready', evidence=evidence, **summary)
        if plan_sha != approved: raise SelectionRefused('plan-changed')
        if retired.exists(): raise SelectionRefused('occupied-retirement')
        changed = True
        if 'preparation-retirement.json' not in records:
            durable(tx / 'preparation-retirement.json', {'protocol': PROTOCOL, 'planSha256': approved, 'plan': plan, 'evidence': evidence}, True)
        if 'attempt-selection.json' not in records:
            # Retiring the attempt binding gives the next Install a fresh transaction ID.
            attempt = pathlib.Path(plan['attemptSelection'])
            os.rename(attempt, tx / 'attempt-selection.json')
            sync_parent(attempt)
            sync_parent(tx / 'attempt-selection.json')
        retired.parent.mkdir(exist_ok=True, mode=0o700)
        sync_parent(retired.parent)
        # The rename commits retirement: every reader, including older helpers and
        # path-based backend writes, stops resolving this claim. Records are preserved.
        os.rename(tx, retired)
        sync_parent(tx)
        sync_parent(retired)
        durable(retired / 'preparation-retirement-receipt.json', {'protocol': PROTOCOL, 'transactionId': transaction_id, 'planSha256': approved, 'status': 'retired', 'evidence': evidence}, True)
        return dict(result, status='retired', planSha256=approved, evidence=evidence, retiredPath=str(retired))
    except SelectionRefused as failure:
        return dict(result, **summary, status='uncertain' if changed else 'refused', reason=failure.reason)
    except Exception:
        return dict(result, **summary, status='uncertain' if changed else 'refused', reason='reconciliation-required' if changed else 'unknown-state')
    finally: release_writer_exclusion(connections)

def retirement_inventory(path, parent_device):
    entries = []
    device = path.lstat().st_dev
    if device != parent_device: raise SelectionRefused('unknown-payload-device')
    def visit(current, relative):
        info = current.lstat()
        if info.st_uid != os.getuid() or info.st_dev != device:
            raise SelectionRefused('unknown-payload-owner')
        kind = 'directory' if stat.S_ISDIR(info.st_mode) else 'file' if stat.S_ISREG(info.st_mode) else 'link' if stat.S_ISLNK(info.st_mode) else None
        if kind is None or (kind != 'directory' and info.st_nlink != 1) or (relative == '.' and kind == 'link'):
            raise SelectionRefused('unknown-payload-type')
        entries.append({'path': relative, 'kind': kind, 'device': str(info.st_dev), 'inode': str(info.st_ino),
                        'bytes': 0 if kind == 'directory' else info.st_size, 'mode': stat.S_IMODE(info.st_mode)})
        if len(entries) > 200000: raise SelectionRefused('payload-bound')
        if kind == 'directory':
            for child in sorted(current.iterdir(), key=lambda value: value.name):
                visit(child, child.name if relative == '.' else relative + '/' + child.name)
    visit(path, '.')
    return entries

def retirement_context(active, transaction_id):
    require_retention_exclusion()
    if not isinstance(transaction_id, str) or len(transaction_id) != 64 or any(char not in '0123456789abcdef' for char in transaction_id):
        raise SelectionRefused('unknown-transaction')
    root = manifest_path.parent / 'jones-updates' / 'transactions'
    tx = root / transaction_id
    if not stat.S_ISDIR(tx.lstat().st_mode) or tx.resolve(strict=True) != tx:
        raise SelectionRefused('unknown-transaction')
    inspect_selection_transactions(active, retiring=transaction_id)
    recovery = install_retention_plan(retiring=transaction_id)
    if transaction_id in recovery['snapshot']['warmKeep']:
        raise SelectionRefused('protected-recovery-parent')
    journals = {}
    for other in root.iterdir():
        if not database_present(other / 'journal.json'): continue
        journal, raw, _ = bounded_native_json(other / 'journal.json')
        prior = journal['intent']['expected']
        if any(prior.get(key) != active[key] for key in ('home', 'databasePath', 'profile', 'appPath', 'environmentId')):
            raise SelectionRefused('unknown-state')
        stable = pathlib.Path(prior['appPath'])
        derived = {'pairedState': other / 'previous-pair', 'incomingBundle': stable.with_name(stable.name + '.jones-incoming-' + other.name),
                   'previousBundle': recorded_previous_bundle(prior, journal)}
        if any(key in journal and journal[key] != str(path) for key, path in derived.items()):
            raise SelectionRefused('unknown-state')
        journals[other.name] = (journal, hashlib.sha256(raw).hexdigest(), derived)
    if transaction_id not in journals: raise SelectionRefused('unknown-transaction')
    if transaction_id in (active.get('generation'), active.get('transactionId')):
        raise SelectionRefused('protected-generation')
    current = journals.get(active.get('transactionId'))
    if current and transaction_id in (current[0]['intent']['expected'].get('generation'), current[0]['intent']['expected'].get('transactionId')):
        raise SelectionRefused('protected-recovery-parent')
    if len(str(active.get('transactionId', ''))) == 64 and current is None:
        raise SelectionRefused('unknown-current-generation')
    journal, journal_digest, derived = journals[transaction_id]
    prior = journal['intent']['expected']
    staging = root.parent / 'staging'
    if database_present(staging):
        selections = list(staging.iterdir())
        if stat.S_ISLNK(staging.lstat().st_mode) or len(selections) > 1000: raise SelectionRefused('unknown-selection')
        for selection_path in selections:
            selection, _, _ = bounded_native_json(selection_path, 131072)
            if selection.get('schema') != 1 or selection.get('source') != 'jones-actions' or not isinstance(selection.get('app'), dict):
                raise SelectionRefused('unknown-selection')
            if selection.get('active') == active and selection['app'].get('handle') == journal['intent']['staged']['handle']:
                raise SelectionRefused('protected-stage')
    allowed = []
    for directory, marker, database_name in ((tx / 'previous-pair', 'pair.json', 'state.sqlite'), (tx / 'advanced-state', 'retained.json', pathlib.Path(prior['databasePath']).name)):
        if not database_present(directory): continue
        if stat.S_ISLNK(directory.lstat().st_mode) or directory.resolve(strict=True) != directory: raise SelectionRefused('unknown-state')
        evidence, pair_raw, _ = bounded_native_json(directory / marker)
        if evidence.get('expected' if marker == 'pair.json' else 'previous') != prior:
            raise SelectionRefused('unknown-state')
        if marker == 'pair.json': database_marker_state(directory, 'warm', transaction_id, pair_raw)
        names = [database_name + suffix for suffix in ('', '-wal', '-shm')] + list(SETTINGS) + ['profile']
        if any(child.name not in names + [marker] + ([DATABASE_RETIREMENT_MARKER] if marker == 'pair.json' else []) for child in directory.iterdir()): raise SelectionRefused('unknown-payload')
        allowed.extend((directory / name, None) for name in names)
    if 'incomingBundle' in journal: allowed.append((derived['incomingBundle'], None))
    if 'previousBundle' in journal:
        previous = derived['previousBundle']
        if rollback_wrapper_identity(previous) is not None:
            if any(child != previous or not stat.S_ISDIR(child.lstat().st_mode) for child in previous.parent.iterdir()):
                raise SelectionRefused('unknown-payload')
            # The approved inventory binds the wrapper as well as the bundle.
            allowed.append((previous.parent, None))
        else:
            allowed.append((previous, None))
    for reserve in journal.get('recoveryReserves', []):
        path = pathlib.Path(reserve['path'])
        if path not in (tx / 'recovery-reserve.bin', tx / 'recovery-journal-reserve.bin', pathlib.Path(prior['appPath']).parent / ('.jones-recovery-reserve-' + transaction_id)):
            raise SelectionRefused('unknown-reserve')
        allowed.append((path, reserve))
    references = [path for name, (other, _, paths) in journals.items() if name != transaction_id for key, path in paths.items() if key in other]
    targets = []
    for path, reserve in allowed:
        if not database_present(path): continue
        if any(path == reference or path.is_relative_to(reference) or reference.is_relative_to(path) for reference in references):
            raise SelectionRefused('protected-reference')
        if path.parent.resolve(strict=True) != path.parent: raise SelectionRefused('unknown-payload-parent')
        parent = path.parent.stat()
        entries = retirement_inventory(path, parent.st_dev)
        first = entries[0]
        # The inventory above already proved today's store device; a recorded one may predate a renumbering.
        if reserve is not None and any(first[key] != reserve[key] for key in ('inode', 'bytes')):
            raise SelectionRefused('unknown-reserve-owner')
        targets.append({'path': str(path), 'kind': first['kind'], 'device': first['device'], 'inode': first['inode'],
                        'bytes': sum(entry['bytes'] for entry in entries), 'parentDevice': str(parent.st_dev), 'parentInode': str(parent.st_ino), 'entries': entries})
    if sum(len(target['entries']) for target in targets) > 200000: raise SelectionRefused('payload-bound')
    return tx, {'protocol': PROTOCOL, 'transactionId': transaction_id, 'activeBinding': active, 'journalSha256': journal_digest,
                'closureGeneration': recovery['closureGeneration'], 'targets': targets}

def retirement_digest(plan):
    return hashlib.sha256(json.dumps(plan, sort_keys=True, separators=(',', ':')).encode()).hexdigest()

def retirement_on_device(target, device):
    # macOS can renumber a volume between boots. One approved target never spans two devices.
    if any(value != target['device'] for value in [target['parentDevice']] + [entry['device'] for entry in target['entries']]):
        raise SelectionRefused('plan-changed')
    return dict(target, device=device, parentDevice=device, entries=[dict(entry, device=device) for entry in target['entries']])

def reconcile_retirement(original, current):
    if any(original.get(key) != current[key] for key in ('protocol', 'transactionId', 'activeBinding', 'journalSha256', 'closureGeneration')):
        raise SelectionRefused('plan-changed')
    approved = {target['path']: target for target in original['targets']}
    if len(approved) != len(original['targets']): raise SelectionRefused('plan-changed')
    devices = {}
    for target in current['targets']:
        before = approved.get(target['path'])
        if before is None or devices.setdefault(before['device'], target['device']) != target['device']: raise SelectionRefused('plan-changed')
        before = retirement_on_device(before, target['device'])
        if any(target[key] != before[key] for key in ('kind', 'device', 'inode', 'parentDevice', 'parentInode')):
            raise SelectionRefused('plan-changed')
        entries = {entry['path']: entry for entry in before['entries']}
        if any(entries.get(entry['path']) != entry for entry in target['entries']): raise SelectionRefused('plan-changed')

def remove_retirement_payload(target):
    path = pathlib.Path(target['path'])
    parent = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(parent)
        if (str(info.st_dev), str(info.st_ino)) != (target['parentDevice'], target['parentInode']): raise SelectionRefused('plan-changed')
        entries = {entry['path']: entry for entry in target['entries']}
        children = {}
        for relative in entries:
            if relative == '.': continue
            container, _, name = relative.rpartition('/')
            children.setdefault(container or '.', []).append(name)
        def remove(fd, name, relative):
            expected = entries[relative]
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            kind = 'directory' if stat.S_ISDIR(info.st_mode) else 'file' if stat.S_ISREG(info.st_mode) else 'link' if stat.S_ISLNK(info.st_mode) else None
            if kind != expected['kind'] or str(info.st_dev) != target['parentDevice'] or str(info.st_dev) != expected['device'] or str(info.st_ino) != expected['inode'] or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != expected['mode'] or (kind != 'directory' and (info.st_size != expected['bytes'] or info.st_nlink != 1)):
                raise SelectionRefused('plan-changed')
            if kind == 'directory':
                child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                try:
                    opened = os.fstat(child)
                    if (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino): raise SelectionRefused('plan-changed')
                    names = sorted(os.listdir(child))
                    prefix = '' if relative == '.' else relative + '/'
                    wanted = sorted(children.get(relative, []))
                    if names != wanted: raise SelectionRefused('plan-changed')
                    for child_name in names: remove(child, child_name, prefix + child_name)
                    os.fsync(child)
                finally: os.close(child)
                os.rmdir(name, dir_fd=fd)
            else: os.unlink(name, dir_fd=fd)
            os.fsync(fd)
        remove(parent, path.name, '.')
    finally: os.close(parent)

def retirement_command(operation, active, transaction_id, plan_sha=None):
    result = {'protocol': PROTOCOL, 'operation': operation, 'transactionId': transaction_id}
    connections, changed = [], False
    try:
        if isinstance(transaction_id, str) and len(transaction_id) == 64 and all(char in '0123456789abcdef' for char in transaction_id):
            changed = database_present(manifest_path.parent / 'jones-updates' / 'transactions' / transaction_id / 'retirement-intent.json')
        if operation == 'retire-transaction':
            try: connections = acquire_writer_exclusion(active, initialize=False)
            except sqlite3.OperationalError: raise SelectionRefused('writer-busy')
            prove_quiescence(active)
        if read(manifest_path) != active: raise SelectionRefused('active-changed')
        tx, current = retirement_context(active, transaction_id)
        intent_path, receipt_path = tx / 'retirement-intent.json', tx / 'retirement-receipt.json'
        if database_present(intent_path):
            changed = True
            intent, _, _ = bounded_native_json(intent_path, 32 * 1024 * 1024)
            approved = intent['plan']
            approved_sha = retirement_digest(approved)
            if intent.get('protocol') != PROTOCOL or intent.get('planSha256') != approved_sha or approved.get('transactionId') != transaction_id:
                raise SelectionRefused('unknown-retirement')
            sync_parent(intent_path)
            if database_present(receipt_path):
                receipt, _, _ = bounded_native_json(receipt_path)
                if receipt != {'protocol': PROTOCOL, 'transactionId': transaction_id, 'planSha256': approved_sha, 'status': 'retired'}:
                    raise SelectionRefused('unknown-retirement')
                if operation == 'retire-transaction' and plan_sha != approved_sha: raise SelectionRefused('plan-changed')
                sync_parent(receipt_path)
                return dict(result, status='retired', planSha256=approved_sha)
            reconcile_retirement(approved, current)
        else:
            if database_present(receipt_path): raise SelectionRefused('unknown-retirement')
            approved, approved_sha = current, retirement_digest(current)
        if operation == 'inspect-retirement':
            summary = [{key: value for key, value in target.items() if key != 'entries'} for target in current['targets']]
            return dict(result, status='ready', activeBinding=active, journalSha256=approved['journalSha256'], targets=summary, planSha256=approved_sha, reconciliation=database_present(intent_path))
        if plan_sha != approved_sha: raise SelectionRefused('plan-changed')
        if len(json.dumps(approved)) > 31 * 1024 * 1024: raise SelectionRefused('payload-bound')
        changed = True
        expected_intent = {'protocol': PROTOCOL, 'planSha256': approved_sha, 'plan': approved}
        if not database_present(intent_path): durable(intent_path, expected_intent, True)
        intent_value, intent_raw, intent_info = bounded_native_json(intent_path, 32 * 1024 * 1024)
        if intent_value != expected_intent: raise SelectionRefused('plan-changed')
        def validate_intent():
            value, raw, info = bounded_native_json(intent_path, 32 * 1024 * 1024)
            if raw != intent_raw or (info.st_dev, info.st_ino) != (intent_info.st_dev, intent_info.st_ino):
                raise SelectionRefused('plan-changed')
        for target in current['targets']:
            # Re-read both stores after intent publication and before every
            # disposal, while the shared install/recovery exclusion is held.
            _, fresh = retirement_context(active, transaction_id)
            reconcile_retirement(approved, fresh)
            validate_intent()
            if target not in fresh['targets']: raise SelectionRefused('plan-changed')
            remove_retirement_payload(target)
        _, fresh = retirement_context(active, transaction_id)
        reconcile_retirement(approved, fresh)
        validate_intent()
        # A reconciled all-absent result still syncs every approved parent before
        # recording completion, including an unlink whose prior fsync failed.
        for parent in sorted({str(pathlib.Path(target['path']).parent) for target in approved['targets']}):
            sync_parent(pathlib.Path(parent) / 'retirement-barrier')
        durable(receipt_path, {'protocol': PROTOCOL, 'transactionId': transaction_id, 'planSha256': approved_sha, 'status': 'retired'}, True)
        return dict(result, status='retired', planSha256=approved_sha)
    except SelectionRefused as failure:
        return dict(result, status='uncertain' if changed else 'refused', reason=failure.reason)
    except Exception:
        return dict(result, status='uncertain' if changed else 'refused', reason='reconciliation-required' if changed else 'unknown-state')
    finally: release_writer_exclusion(connections)

def selection_command(operation, active, handle, selection_path, expected_digest, request_path=None, transaction_id=None, withdrawable=False):
    result = {'protocol': PROTOCOL, 'operation': operation, 'handle': handle}
    if operation in ('claim-preparation', 'claim-activation'): result['transactionId'] = transaction_id
    try:
        if operation in ('claim-preparation', 'claim-activation') and (not isinstance(transaction_id, str) or len(transaction_id) != 64 or any(char not in '0123456789abcdef' for char in transaction_id)):
            raise SelectionRefused('unknown-state')
        # A mismatch may clear the caller's provisional hold only when there is
        # no durable preparation/activation already owned by this transaction.
        inspect_selection_transactions(active, transaction_id, operation == 'claim-activation', handle)
        path, selection, raw, info = selection_binding(active, handle, selection_path, expected_digest)
        if read(manifest_path) != active: raise SelectionRefused('selection-mismatch')
        transaction = manifest_path.parent / 'jones-updates' / 'transactions' / transaction_id if transaction_id is not None else None
        if operation in ('claim-preparation', 'claim-activation'):
            attempt_selection_binding(active, handle, transaction_id, path, expected_digest)
            if operation == 'claim-preparation':
                claim = preparation_claim(active, handle, transaction_id, path, expected_digest, 3 if withdrawable else 2)
        if operation == 'claim-activation':
            request = pathlib.Path(request_path)
            if request != transaction / 'activation-request.json' or request.resolve(strict=True) != request:
                raise SelectionRefused('selection-mismatch')
            intent, _, _ = bounded_native_json(request)
            if not warm_intent_shape(intent) or type(intent.get('protocol')) is not int or intent['protocol'] != PROTOCOL or intent.get('transactionId') != transaction_id or intent.get('expected') != active or intent.get('staged') != selection['app'] or intent.get('continuationReceipt') != str(transaction / 'continuation.json'):
                raise SelectionRefused('selection-mismatch')
            verify_app(intent['staged'], active)
            continuation, _, _ = bounded_native_json(transaction / 'continuation.json')
            preparation, _, _ = bounded_native_json(transaction / 'prepare-intent.json')
            dispatched, _, _ = bounded_native_json(transaction / 'prepare-dispatched.json')
            claim = preparation_claim(active, handle, transaction_id, path, expected_digest, preparation.get('preparationClaimProtocol'))
            if any(type(value.get('protocol')) is not int or type(value.get('preparationClaimProtocol')) is not int for value in (continuation, preparation, dispatched)) or continuation != dict(claim, prepared=True) or preparation != claim or dispatched != claim:
                raise SelectionRefused('unknown-state')
            proofs = intent.get('processes')
            if not valid_activation_processes(proofs):
                raise SelectionRefused('unknown-state')
            original_activation_proofs(intent, transaction, claim)
            if not isinstance(intent.get('listener'), str) or not intent['listener'].strip():
                raise SelectionRefused('unknown-state')
            if not launch_services_available(): raise SelectionRefused('launch-unavailable')
        elif operation == 'claim-preparation': verify_app(selection['app'], active)
        elif operation != 'discard-staged': raise SelectionRefused('unknown-state')
        _, current_raw, current = bounded_native_json(path, 131072)
        if current_raw != raw or (current.st_dev, current.st_ino, current.st_size) != (info.st_dev, info.st_ino, len(raw)):
            raise SelectionRefused('selection-mismatch')
    except SelectionRefused as refused:
        return dict(result, status='refused', reason=refused.reason)
    except Exception:
        return dict(result, status='refused', reason='unknown-state')
    try:
        if operation == 'discard-staged':
            path.unlink()
            sync_parent(path)
            return dict(result, status='discarded')
        if operation == 'claim-preparation':
            transaction.parent.mkdir(exist_ok=True, mode=0o700)
            sync_parent(transaction.parent)
            transaction.mkdir(exist_ok=True, mode=0o700)
            sync_parent(transaction)
            durable(transaction / 'prepare-intent.json', claim, True)
            return dict(result, status='preparation-claimed')
        intent_path = transaction / 'intent.json'
        durable(intent_path, intent, True)
        return dict(result, status='claimed', intentPath=str(intent_path))
    except Exception:
        # A failed final fsync may follow unlink/link. Preserve the caller's hold.
        return dict(result, status='uncertain')


PRE_EFFECT_PHASES = ('intent', 'preparing', 'quiescent')

def set_aside(tx, expected):
    # Names the database files a rolled-back update leaves in its transaction, so an approved
    # cleanup can later recognise exactly them. A failure here must never affect the rollback.
    try:
        for name, base in (('advanced-state', pathlib.Path(expected['databasePath']).name), ('previous-pair', 'state.sqlite')):
            directory = tx / name
            if not database_present(directory): continue
            files = [database_file(directory / (base + suffix)) for suffix in DATABASE_SUFFIXES if database_present(directory / (base + suffix))]
            if files: return {'setAside': {'directory': name, 'files': [{key: item[key] for key in SET_ASIDE_FILE} for item in files]}}
    except (OSError, RuntimeError, SelectionRefused): pass
    return {}

def pre_effect_unchanged(expected, tx, journal, captured_digest=None):
    if journal.get('phase') not in PRE_EFFECT_PHASES or not same_binding(read(manifest_path), expected): return False
    pair = tx / 'previous-pair'
    if pair.is_symlink() or (pair / 'pair.json').exists() or (pair / 'pair.json').is_symlink(): return False
    if any((tx / name).exists() or (tx / name).is_symlink() for name in
           ('trial-descriptor.json', 'trial-receipt.json', 'commit-grant.json', 'resume-dispatched.json', 'advanced-state', 'advanced-state-authority-guard.json')):
        return False
    stable = pathlib.Path(expected['appPath'])
    incoming = stable.with_name(stable.name + '.jones-incoming-' + tx.name)
    if journal.get('incomingBundle', str(incoming)) != str(incoming): return False
    if any(key in journal for key in ('candidateWriter', 'trialReceipt', 'recovery', 'preSwapPreparationRecovery')): return False
    try:
        recorded_previous_bundle(expected, journal)
        if existing_previous_bundles(expected): return False
        installed_bundle_digest(expected, captured_digest)
    except Exception:
        return False
    return True

def recorded_processes_exited(proofs):
    if not valid_process_proofs(proofs): return False
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            if all(not alive(proof, deadline) for proof in proofs): return time.monotonic() <= deadline
        except Exception: return False
        remaining = deadline - time.monotonic()
        if remaining <= 0: return False
        time.sleep(min(0.1, remaining))
    return False

def settle_interrupted_activation(transaction_id):
    result = {'protocol': PROTOCOL, 'status': 'refused'}
    try:
        if not isinstance(transaction_id, str) or len(transaction_id) != 64 or any(char not in '0123456789abcdef' for char in transaction_id):
            raise SelectionRefused('invalid-transaction')
        if os.environ.get('T3CODE_JONES_TRIAL_DESCRIPTOR') or (manifest_path.parent / 'jones-maintenance').exists():
            raise SelectionRefused('ownership-unknown')
        root = manifest_path.parent / 'jones-updates' / 'transactions'
        tx = root / transaction_id
        if root.is_symlink() or tx.is_symlink() or not tx.is_dir() or tx.resolve(strict=True) != tx:
            raise SelectionRefused('ownership-unknown')
        tx_info = tx.lstat()
        if tx_info.st_uid != os.getuid(): raise SelectionRefused('ownership-unknown')
        names = {child.name for child in tx.iterdir()}
        allowed = {'intent.json', 'journal.json', 'prepare-intent.json', 'prepare-dispatched.json', 'continuation.json',
                   'activation-request.json', 'prepare-request.json', 'prepare-failure.json',
                   'recovery-reserve.bin', 'recovery-journal-reserve.bin', 'previous-pair'}
        if not names <= allowed: raise SelectionRefused('unknown-state')
        intent, intent_raw, intent_info = bounded_native_json(tx / 'intent.json')
        if not warm_intent_shape(intent) or type(intent['protocol']) is not int or intent['protocol'] != PROTOCOL or intent['transactionId'] != transaction_id or intent['continuationReceipt'] != str(tx / 'continuation.json') or not valid_activation_processes(intent['processes']) or not isinstance(intent['staged'], dict) or not isinstance(intent['listener'], str) or not intent['listener'].strip():
            raise SelectionRefused('unknown-state')
        active, manifest_raw, manifest_info = bounded_native_json(manifest_path)
        if not same_binding(active, intent['expected']): raise SelectionRefused('manifest-changed')
        journal_path = tx / 'journal.json'
        if 'journal.json' in names:
            journal, journal_raw, journal_info = bounded_native_json(journal_path)
            if journal.get('intent') != intent or not set(journal) <= {'intent', 'phase', 'message', 'storage', 'recoveryReserves', 'incomingBundle', 'previousBundle'}:
                raise SelectionRefused('unknown-state')
        else:
            journal, journal_raw, journal_info = {'intent': intent, 'phase': 'intent'}, None, None
        if not pre_effect_unchanged(active, tx, journal): raise SelectionRefused('transaction-unsettled')
        # The activation lock excludes helper writers; revalidate the manifest and
        # exact input records immediately before publishing the terminal journal.
        current, raw, info = bounded_native_json(manifest_path)
        if current != active or raw != manifest_raw or (info.st_dev, info.st_ino) != (manifest_info.st_dev, manifest_info.st_ino):
            raise SelectionRefused('manifest-changed')
        _, raw, info = bounded_native_json(tx / 'intent.json')
        if raw != intent_raw or (info.st_dev, info.st_ino) != (intent_info.st_dev, intent_info.st_ino):
            raise SelectionRefused('unknown-state')
        current_tx = tx.lstat()
        if tx.is_symlink() or (current_tx.st_dev, current_tx.st_ino) != (tx_info.st_dev, tx_info.st_ino) or {child.name for child in tx.iterdir()} != names:
            raise SelectionRefused('unknown-state')
        if journal_raw is not None:
            _, raw, info = bounded_native_json(journal_path)
            if raw != journal_raw or (info.st_dev, info.st_ino) != (journal_info.st_dev, journal_info.st_ino):
                raise SelectionRefused('unknown-state')
        if not pre_effect_unchanged(active, tx, journal): raise SelectionRefused('transaction-unsettled')
        try:
            verify_rollback_signature(active, pathlib.Path(active['appPath']))
        except Exception:
            raise SelectionRefused('transaction-unsettled') from None
    except SelectionRefused as refused:
        return dict(result, reason=refused.reason)
    except Exception:
        return dict(result, reason='unknown-state')
    settlement = {'basis': 'unstarted-activation' if journal_raw is None else 'interrupted-preparation',
                  'settledBy': 'startup', 'evidence': {'phase': journal['phase'], 'manifestUnchanged': True, 'pairAbsent': True, 'bundleUnswapped': True}}
    try:
        durable(journal_path, dict(journal, phase='rolled-back', legacySettlement=settlement,
                                  message='Interrupted update did not start; nothing changed.', **set_aside(tx, active)), exclusive=journal_raw is None)
        return {'protocol': PROTOCOL, 'status': 'settled'}
    except Exception:
        return {'protocol': PROTOCOL, 'status': 'uncertain'}

def recovery_directory(path):
    path = pathlib.Path(path)
    if not path.is_absolute() or path.resolve(strict=True) != path:
        raise RuntimeError('Recovery path is not a confined real directory.')
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY)
    info = os.fstat(descriptor)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
        os.close(descriptor)
        raise RuntimeError('Recovery directory ownership or permissions are unknown.')
    return descriptor, (info.st_dev, info.st_ino)

def strict_recovery_probe(state, recovery):
    import ctypes, errno, tempfile
    descriptors, directories, files = [], [], []
    try:
        for parent in (state, recovery):
            descriptor, identity = recovery_directory(parent)
            descriptors.append((descriptor, pathlib.Path(parent), identity))
            directory = pathlib.Path(tempfile.mkdtemp(prefix='.jones-recovery-probe-', dir=parent))
            info = directory.lstat()
            directories.append((directory, (info.st_dev, info.st_ino)))
        source, target = directories[0][0] / 'source', directories[1][0] / 'clone'
        descriptor = os.open(source, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            info = os.fstat(descriptor)
            files.append((source, (info.st_dev, info.st_ino)))
            payload = b'jones-strict-clone-probe-v1\n'
            if os.write(descriptor, payload) != len(payload):
                raise RuntimeError('Recovery probe write was incomplete.')
            os.fsync(descriptor)
        finally: os.close(descriptor)
        if source.stat().st_dev != recovery.stat().st_dev:
            return {'status': 'unsupported', 'reason': 'State and recovery require the same volume. Stop; free space before retrying.'}
        function = darwin_clonefile()
        if function(os.fsencode(source), os.fsencode(target), 1) != 0:
            code = ctypes.get_errno()
            if code in (errno.ENOTSUP, errno.EOPNOTSUPP, errno.EXDEV, errno.ENOSYS):
                return {'status': 'unsupported', 'reason': 'Strict clonefile is unsupported in the actual recovery topology. Stop; free space before retrying.'}
            return {'status': 'unknown', 'reason': 'Strict clonefile did not prove recovery capability. Stop; free space before retrying.'}
        cloned, original = target.lstat(), source.lstat()
        files.append((target, (cloned.st_dev, cloned.st_ino)))
        if not stat.S_ISREG(cloned.st_mode) or cloned.st_nlink != 1 or cloned.st_uid != os.getuid() or cloned.st_size != original.st_size or cloned.st_dev != original.st_dev or cloned.st_ino == original.st_ino:
            raise RuntimeError('Strict clonefile probe identity is unknown.')
        for descriptor, path, identity in descriptors:
            info = path.lstat()
            if (info.st_dev, info.st_ino) != identity: raise RuntimeError('Recovery topology changed during the probe.')
        return {'status': 'proved'}
    except (AttributeError, OSError, RuntimeError):
        return {'status': 'unknown', 'reason': 'Strict clonefile capability or topology is unknown. Stop; free space before retrying.'}
    finally:
        # Exact inode checks never consume retained state or an unexpected file.
        cleanup_failed = False
        for path, identity in reversed(files):
            try:
                info = path.lstat()
                if not stat.S_ISREG(info.st_mode) or (info.st_dev, info.st_ino) != identity or info.st_nlink != 1:
                    raise RuntimeError('Recovery probe file ownership changed.')
                path.unlink()
            except (OSError, RuntimeError): cleanup_failed = True
        for path, identity in reversed(directories):
            try:
                info = path.lstat()
                if not stat.S_ISDIR(info.st_mode) or (info.st_dev, info.st_ino) != identity:
                    raise RuntimeError('Recovery probe directory ownership changed.')
                path.rmdir()
            except (OSError, RuntimeError): cleanup_failed = True
        for descriptor, _, _ in descriptors: os.close(descriptor)
        if cleanup_failed: raise RuntimeError('Recovery probe cleanup ownership could not be proved; Stop.')

def inspect_recovery(active, handle, selection_path, selection_sha256):
    _, selection, raw, _ = selection_binding(active, handle, selection_path, selection_sha256)
    inspect_selection_transactions(active, staged_handle=handle)
    staged = selection['app']
    verify_app(staged, active)
    state = pathlib.Path(active['databasePath']).parent
    if not state.is_relative_to(pathlib.Path(active['home'])):
        raise RuntimeError('Recovery state escapes the native home.')
    recovery = manifest_path.parent / 'jones-updates' / 'transactions'
    # A not-yet-created transaction inherits this exact, checked ancestor volume.
    while not recovery.exists() and not recovery.is_symlink(): recovery = recovery.parent
    app_parent = pathlib.Path(active['appPath']).parent
    descriptors = []
    try:
        for path in (state, recovery): descriptors.append(recovery_directory(path)[0])
        if state.stat().st_dev != recovery.stat().st_dev:
            raise RuntimeError('Native state and recovery require the same volume; installation is unsupported in this topology. Stop.')
        if app_parent.resolve(strict=True) != app_parent or not app_parent.is_dir():
            raise RuntimeError('Candidate destination topology is unknown.')
        state_bytes = recovery_state_bytes(active)
        database = pathlib.Path(active['databasePath'])
        first_install = not any(path.exists() or path.is_symlink() for path in [pathlib.Path(str(database) + suffix) for suffix in ('', '-wal', '-shm')] + [state / name for name in SETTINGS])
        candidate_bytes = tree_storage_size(staged['appPath'])
        requirements = {}
        for path, role, copy_bytes, clone_bytes in ((recovery, 'state', state_bytes, 0), (app_parent, 'candidate', candidate_bytes, candidate_bytes)):
            device = path.stat().st_dev
            if device not in requirements: requirements[device] = {'role': role, 'availableBytes': os.statvfs(path).f_bavail * os.statvfs(path).f_frsize, 'copyRequiredBytes': RECOVERY_HEADROOM, 'cloneRequiredBytes': RECOVERY_HEADROOM}
            requirements[device]['copyRequiredBytes'] += copy_bytes
            requirements[device]['cloneRequiredBytes'] += clone_bytes
        clone = {'status': 'unsupported', 'reason': 'No existing state to back up; no clone choice is available.'} if first_install else strict_recovery_probe(state, manifest_path.parent / 'jones-updates')
        if read(manifest_path) != active or selection_binding(active, handle, selection_path, selection_sha256)[2] != raw:
            raise RuntimeError('Native selection or generation changed during recovery inspection.')
        result = {'protocol': 1, 'firstInstall': first_install, 'stateBytes': state_bytes, 'candidateBytes': candidate_bytes, 'volumes': list(requirements.values()), 'clone': clone}
        warning = storage_capacity_warning(list(requirements.items()), candidate_bytes, app_parent.stat().st_dev)
        if warning is not None: result['warning'] = warning
        return result
    finally:
        for descriptor in descriptors: os.close(descriptor)

def prepared_activation_claim(intent, tx):
    expected, staged = intent['expected'], intent['staged']
    verify_app(staged, expected)
    continuation = read(intent['continuationReceipt'])
    for field in ('transactionId', 'home', 'databasePath', 'profile', 'environmentId'):
        wanted = intent['transactionId'] if field == 'transactionId' else expected[field]
        if continuation.get(field) != wanted: raise RuntimeError('Continuation receipt has a stale native binding.')
    if type(continuation.get('protocol')) is not int or continuation['protocol'] != PROTOCOL or type(continuation.get('preparationClaimProtocol')) is not int or continuation['preparationClaimProtocol'] not in (2, 3) or continuation.get('stagedHandle') != staged['handle'] or continuation.get('prepared') is not True:
        raise RuntimeError('Native continuations were not prepared.')
    claim = preparation_claim(expected, staged['handle'], intent['transactionId'], continuation['selectionPath'], continuation['selectionSha256'], continuation['preparationClaimProtocol'])
    if continuation != dict(claim, prepared=True) or read(tx / 'prepare-intent.json') != claim or read(tx / 'prepare-dispatched.json') != claim:
        raise RuntimeError('Native preparation dispatch did not prove its selection claim.')
    _, selection, _, _ = selection_binding(expected, staged['handle'], claim['selectionPath'], claim['selectionSha256'])
    attempt_selection_binding(expected, staged['handle'], intent['transactionId'], claim['selectionPath'], claim['selectionSha256'])
    if selection['app'] != staged: raise RuntimeError('Native preparation selection changed.')
    return claim

def activate(intent_file, *, migration_seconds=TRIAL_READINESS_SECONDS, bootstrap=None):
    # Only the owner's identity bootstrap passes its captured processes here; it has no
    # preparation to prove, and every later step is the same as for an automatic update.
    intent = read(intent_file)
    if 'stateRecovery' in intent and intent['stateRecovery'] != 'clone-required':
        raise RuntimeError('Unknown recovery policy; activation refused before effects.')
    clone_required = intent.get('stateRecovery') == 'clone-required'
    expected, staged = intent['expected'], intent['staged']
    tx = pathlib.Path(intent_file).parent
    transaction_id = intent.get('transactionId')
    if not isinstance(transaction_id, str) or len(transaction_id) != 64 or any(char not in '0123456789abcdef' for char in transaction_id) or tx != manifest_path.parent / 'jones-updates' / 'transactions' / transaction_id:
        raise RuntimeError('Native activation transaction path changed.')
    reject_withdrawn_preparation(transaction_id)
    journal_path = tx / 'journal.json'
    if journal_path.exists():
        journal = read(journal_path)
        if journal.get('intent') != intent: raise RuntimeError('Occupied journal belongs to a different install intent.')
        if journal['phase'] in ('resumed', 'rolled-back', 'blocked'): return
        journal.update(phaseBeforeBlock=journal['phase'], phase='blocked', message='Interrupted native activation requires reconciliation; automatic replay held.')
        durable(journal_path, journal)
        return
    if intent['protocol'] != PROTOCOL or not same_binding(read(manifest_path), expected):
        raise RuntimeError('Active binding changed; install refused.')
    if bootstrap is None: claim = prepared_activation_claim(intent, tx)
    elif not identity_bootstrap_record(intent): raise RuntimeError('This activation is not an identity bootstrap.')
    journal = {'intent': intent, 'phase': 'intent'}
    def record(phase, **fields):
        if phase == 'blocked': fields.setdefault('phaseBeforeBlock', journal['phase'])
        journal.update(fields, phase=phase)
        durable(journal_path, journal)
    def relaunch_previous():
        if bootstrap is not None: return  # Its caller reopens the app, after moving the record out of the update history.
        try: launch(expected)
        except Exception as relaunch_failure:
            detail = 'Native reopen could not be proved.' if 'preEffect' in journal else str(relaunch_failure)
            diagnostics = {'relaunchDiagnostics': {key: value for key, value in relaunch_failure.diagnostic.items() if isinstance(value, (str, int))}} if isinstance(relaunch_failure, KernelProcessError) else {}
            try: record('rolled-back', relaunch='failed', message=journal.get('message', '') + ' Jones Code was not reopened automatically: ' + detail, **diagnostics)
            except Exception: pass
        else:
            if 'preEffect' in journal: record('rolled-back', preEffect=dict(journal['preEffect'], relaunch='started'))
    trial = MigrationTrial(intent, migration_seconds)
    if bootstrap is not None:
        bootstrap['trial'] = trial
        trial.stopped = bootstrap.get('stopped') is True
    record('intent')
    candidate = None
    backend_process = None
    incoming = previous = staged_copy = None
    rollback_digest = None
    startup_unknown = False
    exclusive_writers = []
    recovery_reserves = []
    preparation_step = 'stop-processes'
    captured_processes = None
    try:
        trial.bind()
        captured_processes = (bootstrap['processes'] if bootstrap is not None
                              else capture_activation_processes(intent, original_activation_proofs(intent, tx, claim)))
        preparation_step = 'storage'
        storage = storage_preflight(expected, staged, tx, clone_required)
        if clone_required and strict_recovery_probe(pathlib.Path(expected['databasePath']).parent, tx)['status'] != 'proved':
            raise RuntimeError('Strict recovery cloning is no longer proved; installation held before shutdown.')
        record('preparing', storage=storage)
        preparation_step = 'reserve'
        recovery_reserves = reserve_recovery_capacity(expected, tx, storage)
        record('preparing', recoveryReserves=list(recovery_reserves))
        preparation_step = 'bundle'
        # Even a copy that stops partway is this transaction's own; one already there is not.
        copy_path = pathlib.Path(expected['appPath'] + '.jones-incoming-' + transaction_id)
        if not os.path.lexists(copy_path): staged_copy = copy_path
        incoming, previous = prepare_bundle(expected, staged, intent['transactionId'])
        preparation_step = 'installed-bundle'
        rollback_digest = installed_bundle_digest(expected)
        preparation_step = 'bundle'
        record('preparing', incomingBundle=str(incoming), previousBundle=str(previous))
        preserve_restart_tunnel(expected, intent['transactionId'])
        preparation_step = 'stop-processes'
        stop_exact(captured_processes)
        preparation_step = 'quiescence'
        prove_quiescence(expected)
        exclusive_writers = acquire_writer_exclusion(expected)
        record('quiescent')
        if recovery_state_bytes(expected) > storage['stateBytes'] + RECOVERY_HEADROOM // 2:
            raise RuntimeError('Native state grew beyond reserved recovery capacity before shutdown.')
        preparation_step = 'pair'
        pair_state(expected, tx / 'previous-pair', clone_required)
        pair = read(tx / 'previous-pair' / 'pair.json')
        record('paired', pairedState=str(tx / 'previous-pair'), **({'recovery': pair['recovery']} if 'recovery' in pair else {}))
        if bootstrap is None:
            record('swap-intent')
            swap_bundle(expected, incoming, previous)
        else:
            if trial.stopped: raise RuntimeError('Owner requested migration stop before commit.')
            record('swap-intent', rollbackDigest=rollback_digest)
            swap_bundle(expected, incoming, previous, bootstrap=True)
        record('swapped')
        descriptor = {'protocol': PROTOCOL, 'startupGateProtocol': STARTUP_GATE_PROTOCOL, 'transactionId': intent['transactionId'], 'stagedHandle': staged['handle'],
                      'home': expected['home'], 'databasePath': expected['databasePath'],
                      'profile': expected['profile'], 'environmentId': expected['environmentId'],
                      'sourceSha': staged['sourceSha'], 'sourceTree': staged['sourceTree'],
                      'version': staged['version'], 'listener': intent['listener'],
                      'trialReceiptPath': str(tx / 'trial-receipt.json'), 'commitGrantPath': str(tx / 'commit-grant.json')}
        durable(tx / 'trial-descriptor.json', descriptor, True)
        next_active = dict(expected, generation=intent['transactionId'], transactionId=intent['transactionId'],
                           **{key: staged[key] for key in ('version', 'sourceSha', 'sourceTree', 'appDigest') + (('bundleIdentifier',) if bootstrap is not None else ())},
                           executablePath=str(pathlib.Path(expected['appPath']) / pathlib.Path(staged['executablePath']).relative_to(staged['appPath'])))
        record('trial')
        release_writer_exclusion(exclusive_writers)
        # LaunchServices and the candidate-writer journal sync consume the
        # owner's startup budget too. Neither begins a fresh waiting window.
        trial_started = time.monotonic()
        candidate = launch(next_active, tx / 'trial-descriptor.json')
        record('trial', candidateWriter=candidate)
        trial.start(trial_started)
        receipt_path = tx / 'trial-receipt.json'
        while not os.path.lexists(receipt_path):
            trial.poll()
            # A concurrent receipt still needs the startup-gate and writer
            # checks, even when the owner stopped the trial or time ran out.
            if os.path.lexists(receipt_path): break
            trial.require_open()
            if not alive(candidate): raise RuntimeError('Candidate app stopped; native OS consent may be required.')
            time.sleep(max(0, min(0.1, trial.started + trial.budget - time.monotonic())))
        startup_unknown = True
        receipt, _, receipt_info = bounded_native_json(receipt_path)
        receipt_written_ns = receipt_info.st_mtime_ns
        if not isinstance(receipt, dict) or type(receipt.get('startupGateProtocol')) is not int or receipt['startupGateProtocol'] != STARTUP_GATE_PROTOCOL:
            raise RuntimeError('Candidate startup dispatch has unknown effects; the required gate was not proved.')
        startup_unknown = False
        for key in ('protocol', 'startupGateProtocol', 'transactionId', 'stagedHandle', 'home', 'databasePath', 'profile', 'environmentId', 'version', 'sourceSha', 'sourceTree', 'listener'):
            if receipt.get(key) != descriptor[key]: raise RuntimeError('Candidate trial identity does not match install intent.')
        if type(receipt.get('protocol')) is not int or type(receipt.get('startupGateProtocol')) is not int:
            raise RuntimeError('Candidate did not prove the required startup gate protocol.')
        if receipt.get('resumeHeld') is not True: raise RuntimeError('Candidate did not hold native continuations.')
        proof = receipt.get('backendProcess')
        if not isinstance(proof, dict) or set(proof) != {'pid', 'identity'} or type(proof.get('pid')) is not int or proof['pid'] <= 0 or not isinstance(proof.get('identity'), str) or not proof['identity'].strip():
            raise RuntimeError('Candidate did not prove the exact backend process.')
        record('validated', trialReceipt=receipt)
        # The persisted server receipt stays legacy for independent builds. Bind
        # its live writer here, before keeping any authority to stop that PID.
        try: backend, parent = kernel_process_sample(proof['pid'])
        except KernelProcessError as failure:
            if failure.diagnostic['error'] != 'process-exited': raise
            raise RuntimeError('Candidate backend stopped before commit.') from None
        backend_started_ns = backend['startSec'] * 1000000000 + backend['startUsec'] * 1000
        candidate_started_ns = candidate['startSec'] * 1000000000 + candidate['startUsec'] * 1000
        if parent != candidate['pid'] or not candidate_started_ns <= backend_started_ns <= receipt_written_ns:
            raise RuntimeError('Candidate did not prove the exact backend process.')
        trial.poll()
        if not alive(candidate): raise RuntimeError('Candidate app stopped.')
        backend_process = backend
        record('validated', backendWriter=backend_process)
        if not alive(backend_process): raise RuntimeError('Candidate backend stopped before commit.')
        if not same_binding(read(manifest_path), expected): raise RuntimeError('Active manifest changed before commit.')
        # No further request can be accepted past this decision. Include
        # receipt validation, writer checks and manifest read in the budget.
        trial.require_open()
        durable(manifest_path, next_active)
        trial.close()
        record('committed')
        # Resume intent is durable before dispatch; a second helper cannot replay it.
        record('resume-intent')
        durable(tx / 'commit-grant.json', dict(generation=intent['transactionId'],
                    **{key: descriptor[key] for key in ('protocol', 'startupGateProtocol', 'transactionId', 'stagedHandle', 'home', 'databasePath', 'profile', 'environmentId', 'version', 'sourceSha', 'sourceTree', 'listener')}), True)
        record('resumed')
        propose_install_retention()
    except Exception as failure:
        trial.close()
        if isinstance(failure, (KernelProcessError, QuiescenceError)):
            journal['diagnostics'] = {key: value for key, value in failure.diagnostic.items() if isinstance(value, (str, int))}
        try:
            # Error evidence has its own small reserve. Before durable resume,
            # retain recovery headroom until candidate shutdown is proved.
            release_recovery_reserve(recovery_reserves, 'journal')
        except Exception:
            record('blocked', message='Recovery reserve ownership or release is uncertain; state retained.')
            return
        try: active = read(manifest_path)
        except Exception:
            record('blocked', message='Active binding could not be read; state retained.')
            return
        if startup_unknown or (tx / 'resume-dispatched.json').exists() or journal['phase'] in ('committed', 'resume-intent', 'resumed') or active != expected or (journal['phase'] == 'trial' and candidate is None):
            record('blocked', message='Unknown activation, startup, or resume effect; binaries and advanced state retained.')
            return
        if journal['phase'] in PRE_EFFECT_PHASES:
            try:
                unchanged = preparation_step != 'installed-bundle' and pre_effect_unchanged(expected, tx, journal, rollback_digest)
                if unchanged: verify_rollback_signature(expected, pathlib.Path(expected['appPath']))
            except Exception:
                unchanged = False
            if unchanged:
                try:
                    release_recovery_reserve(recovery_reserves)
                    evidence = {'phase': journal['phase'], 'step': preparation_step, 'reason': 'preparation-failed',
                                'diagnostics': {'error': type(failure).__name__[:64]}, 'relaunch': 'skipped'}
                    if isinstance(failure, (KernelProcessError, QuiescenceError)):
                        evidence['diagnostics'] = {key: value for key, value in failure.diagnostic.items() if isinstance(value, (str, int))}
                    elif type(getattr(failure, 'errno', None)) is int: evidence['diagnostics']['errno'] = failure.errno
                    record('rolled-back', preEffect=evidence, message='Update did not start; nothing changed. Transaction ' + transaction_id + '.', **set_aside(tx, expected))
                except Exception:
                    record('blocked', message='Pre-effect recovery could not be durably proved; state retained.')
                    return
                release_writer_exclusion(exclusive_writers)
                discard_rolled_back_copy(expected, tx, staged_copy)
                if bootstrap is None and captured_processes is not None and recorded_processes_exited(captured_processes):
                    relaunch_previous()
                return
            record('blocked', message='Pre-effect state is uncertain; previous binary and state retained.')
            return
        if not (tx / 'previous-pair' / 'pair.json').exists():
            record('blocked', message='Update preparation refused; previous binary and state retained.')
            return
        try:
            record('rollback-intent')
            proofs = [candidate] if candidate else []
            # Only a validated receipt joined to its live kernel writer supplies backend authority.
            if backend_process is not None: proofs.append(backend_process)
            preserve_restart_tunnel(expected, intent['transactionId'])
            stop_exact(proofs)
            prove_quiescence(expected)
            if os.path.lexists(tx / 'resume-dispatched.json'):
                raise RuntimeError('Candidate resume effects are unknown.')
            if candidate and 'trialReceipt' not in journal and os.path.lexists(tx / 'trial-receipt.json'):
                late, _, _ = bounded_native_json(tx / 'trial-receipt.json')
                if not isinstance(late, dict) or type(late.get('startupGateProtocol')) is not int or late['startupGateProtocol'] != STARTUP_GATE_PROTOCOL:
                    raise RuntimeError('Late candidate startup effects are unknown.')
            if not exclusive_writers: exclusive_writers = acquire_writer_exclusion(expected)
            if rollback_digest is None: raise RuntimeError('Original bundle generation is unproved.')
            swap_back = prove_bundle_rollback(expected, rollback_digest, staged, incoming, previous)
            if swap_back: restore_bundle(expected, incoming, previous)
            verify_bundle_generation(pathlib.Path(expected['appPath']), rollback_digest)
            release_recovery_reserve(recovery_reserves)
            recovery_capacity_before_restore(expected, tx / 'previous-pair')
            restore_pair(expected, tx / 'previous-pair', tx / 'advanced-state', staged)
            record('rolled-back', message='Update rolled back: ' + str(failure), **set_aside(tx, expected))
        except Exception as recovery_failure:
            diagnostics = {'recoveryDiagnostics': {key: value for key, value in recovery_failure.diagnostic.items() if isinstance(value, (str, int))}} if isinstance(recovery_failure, KernelProcessError) else {}
            record('blocked', message='Paired recovery could not be proved; retained state requires reconciliation: ' + str(recovery_failure), **diagnostics)
        else:
            release_writer_exclusion(exclusive_writers)
            discard_rolled_back_copy(expected, tx, staged_copy)
            relaunch_previous()
    else:
        # Cleanup failure cannot undo durable activation success. Even a failed
        # cleanup-evidence write must preserve the resumed phase.
        try: release_recovery_reserve(recovery_reserves)
        except Exception:
            record('resumed', recoveryReserveCleanup='held', message='Update resumed; recovery reserve cleanup is held for reconciliation.')
    finally:
        trial.close()
        release_writer_exclusion(exclusive_writers)

def retention_identity(path):
    info = path.lstat()
    if info.st_uid != os.getuid() or not stat.S_ISDIR(info.st_mode) or path.resolve(strict=True) != path:
        raise RuntimeError('Retention directory identity is unknown; preserved.')
    return [info.st_dev, info.st_ino]

def retention_references(value, records, stores, payloads=(), missing=None):
    result = set()
    if isinstance(value, dict):
        for key, child in value.items():
            if key in ('generation', 'transactionId') and isinstance(child, str):
                store = 'manual' if child.startswith('manual-') and child not in records else None
                if key == 'transactionId' and len(child) == 64 and child not in records and 'manual-' + child not in records: store = 'warm'
                if store is not None:
                    if missing is None: raise RuntimeError('Missing ' + store + ' recovery generation; preserved.')
                    missing(child)
                for identifier in (child, 'manual-' + child):
                    if identifier in records: result.add(identifier)
            result.update(retention_references(child, records, stores, payloads, missing))
    elif isinstance(value, list):
        for child in value: result.update(retention_references(child, records, stores, payloads, missing))
    elif isinstance(value, str):
        # Embedded original manifests are JSON strings in the released protocol.
        if value.startswith('{'):
            try: result.update(retention_references(json.loads(value), records, stores, payloads, missing))
            except (ValueError, RecursionError): raise RuntimeError('Unknown retained manifest.')
        else:
            for root, prefix in stores:
                if value.startswith(str(root) + os.sep):
                    identifier = prefix + pathlib.Path(value).relative_to(root).parts[0]
                    if identifier not in records: raise RuntimeError('Missing transitive recovery payload.')
                    result.add(identifier)
            for path, identifier in payloads:
                if value == path or value.startswith(path + os.sep): result.add(identifier)
    return result

def retention_inode(path, root):
    device, inode = retention_identity(path)
    if device != root.stat().st_dev: raise RuntimeError('Retention directory is outside its store volume: ' + str(path))
    return inode

def warm_retention_inventory(retiring=None, holds=None, resuming=()):
    root = manifest_path.parent / 'jones-updates' / 'transactions'
    records, snapshot = {}, []
    if not database_present(root): return root, records, snapshot
    snapshot.append({'rootIdentity': retention_inode(root, root.parent)})
    entries = sorted(root.iterdir())
    if len(entries) > 1000: raise RuntimeError('Warm recovery inventory exceeds its bound.')
    allowed = set(PREPARATION_RECORDS + DISPATCHED_RECORDS + WITHDRAWAL_RECORDS) | {
        'previous-pair', 'advanced-state', 'advanced-state-authority-guard.json',
        'recovery-reserve.bin', 'recovery-journal-reserve.bin', 'trial-descriptor.json', 'trial-receipt.json',
        'commit-grant.json', 'resume-dispatched.json', 'retirement-intent.json', 'retirement-receipt.json'}
    for directory in entries:
        identifier = directory.name
        if len(identifier) != 64 or any(c not in '0123456789abcdef' for c in identifier):
            raise RuntimeError('Unknown warm recovery entry; retention held.')
        identity = retention_inode(directory, root)
        names = {child.name for child in directory.iterdir()}
        # An identity bootstrap has no preparation. Its two bundle IDs are checked with its intent below.
        unprepared = not names & set(PREPARATION_RECORDS + WITHDRAWAL_RECORDS)
        required = {'intent.json', 'journal.json'} | (set() if unprepared else {'prepare-intent.json', 'prepare-dispatched.json', 'continuation.json'})
        if names - allowed or not required <= names:
            raise RuntimeError('Incomplete or unknown warm recovery records; retention held.')
        values, bindings = {}, []
        paths = [directory / name for name in sorted(names) if name.endswith('.json')]
        unpaired = 'previous-pair' in names and not database_present(directory / 'previous-pair' / 'pair.json')
        for name, marker in (('previous-pair', 'pair.json'), ('advanced-state', 'retained.json')):
            if name in names:
                inode = retention_identity(directory / name)[1] if name == 'previous-pair' else retention_inode(directory / name, root)
                bindings.append([name, inode])
                if name != 'previous-pair' or not unpaired: paths.append(directory / name / marker)
        for path in paths:
            value, raw, info = bounded_native_json(path, 32 * 1024 * 1024 if identifier == retiring and path.name == 'retirement-intent.json' else 1024 * 1024)
            # The selected warm retirement owns these two effect records. Its
            # immutable approved plan is checked by retirement_command itself.
            if identifier == retiring and path.name in ('retirement-intent.json', 'retirement-receipt.json'): continue
            values[str(path.relative_to(directory))] = value
            bindings.append([str(path.relative_to(directory)), info.st_ino, hashlib.sha256(raw).hexdigest()])
        intent, journal = values['intent.json'], values['journal.json']
        if not warm_intent_shape(intent) or type(intent.get('protocol')) is not int or intent['protocol'] != PROTOCOL or intent.get('transactionId') != identifier or not isinstance(intent.get('expected'), dict) or journal.get('intent') != intent or intent.get('continuationReceipt') != str(directory / 'continuation.json') or not valid_activation_processes(intent.get('processes')) or not isinstance(intent.get('listener'), str) or not intent['listener'].strip():
            raise RuntimeError('Warm recovery binding is unknown; retention held.')
        expected, staged, claim = intent['expected'], intent['staged'], values.get('prepare-intent.json')
        if unprepared:
            if not identity_bootstrap_record(intent): raise RuntimeError('Incomplete or unknown warm recovery records; retention held.')
            if pathlib.Path(expected['home']) / 'runtime' / 'jones-active-install.json' != manifest_path: raise RuntimeError('Identity bootstrap binding is unknown; retention held.')
        elif pathlib.Path(expected['home']) / 'runtime' / 'jones-active-install.json' != manifest_path or claim != preparation_claim(expected, staged['handle'], identifier, claim['selectionPath'], claim['selectionSha256'], claim['preparationClaimProtocol']) or values['prepare-dispatched.json'] != claim or values['continuation.json'] != dict(claim, prepared=True):
            raise RuntimeError('Incomplete warm preparation binding; retention held.')
        if journal.get('phase') not in ('resumed', 'rolled-back') or (identifier != retiring and 'retirement-intent.json' in names and 'retirement-receipt.json' not in names):
            raise RuntimeError('Unsettled warm recovery; retention held.')
        if 'activation-request.json' in values and values['activation-request.json'] != intent:
            raise RuntimeError('Warm activation request changed; retention held.')
        stable = pathlib.Path(expected['appPath'])
        recorded_previous_bundle(expected, journal)
        if 'incomingBundle' in journal and journal['incomingBundle'] != str(stable.with_name(stable.name + '.jones-incoming-' + identifier)):
            raise RuntimeError('Warm recovery app binding changed; retention held.')
        for name, field in (('previous-pair/pair.json', 'expected'), ('advanced-state/retained.json', 'previous')):
            if name in values and values[name].get(field) != intent['expected']:
                raise RuntimeError('Warm recovery pair changed; retention held.')
        if 'pairedState' in journal and ('previous-pair/pair.json' not in values or journal['pairedState'] != str(directory / 'previous-pair')):
            raise RuntimeError('Incomplete warm recovery pair; retention held.')
        if journal['phase'] == 'resumed' and 'pairedState' not in journal:
            raise RuntimeError('Completed warm recovery pair is missing; retention held.')
        # Only an update that failed before its swap can leave a pair without the record that completes it.
        if unpaired and not any(key in journal for key in ('preEffect', 'legacySettlement')):
            raise RuntimeError('Incomplete warm recovery pair; retention held.')
        if 'advanced-state-authority-guard.json' in values and 'advanced-state/retained.json' not in values:
            raise RuntimeError('Incomplete advanced warm recovery; retention held.')
        for name, marker, database in (('previous-pair', 'pair.json', 'state.sqlite'),
                                      ('advanced-state', 'retained.json', pathlib.Path(expected['databasePath']).name)):
            if name not in names: continue
            resumed = name == 'previous-pair' and 'warm:' + identifier in resuming
            if name == 'previous-pair' and not unpaired and not resumed:
                pair_path = directory / name / marker
                _, pair_raw, _ = bounded_native_json(pair_path)
                if retention_marker(directory / name, 'warm', identifier, pair_raw, holds) == 'retired':
                    bindings.append([name + '/' + DATABASE_RETIREMENT_MARKER, digest(directory / name / DATABASE_RETIREMENT_MARKER)])
            allowed_payload = {database + suffix for suffix in ('', '-wal', '-shm')} | set(SETTINGS) | {'profile', marker} | ({DATABASE_RETIREMENT_MARKER} if name == 'previous-pair' else set())
            if any(child.name not in allowed_payload and not (resumed and database_effect_name(child.name)) for child in (directory / name).iterdir()):
                raise RuntimeError('Unknown warm recovery payload; retention held.')
        for name in ('recovery-reserve.bin', 'recovery-journal-reserve.bin'):
            if name not in names: continue
            info = (directory / name).lstat()
            if info.st_uid != os.getuid() or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise RuntimeError('Unknown warm reserve; retention held.')
            if identifier != retiring: bindings.append([name, [info.st_ino, info.st_size]])
        records[identifier] = values
        snapshot.append({'transactionId': identifier, 'identity': identity, 'records': bindings})
    return root, records, snapshot

SET_ASIDE_FILE = ('name', 'inode', 'bytes', 'mtimeNs')
DATABASE_RETIREMENT_MARKER = 'database-retirement.json'
DATABASE_RETIREMENT_STORE = 'jones-database-retirement'
DATABASE_SUFFIXES = ('', '-wal', '-shm')
DATABASE_QUARANTINE_PREFIXES = tuple('.state.sqlite' + suffix + '.retiring-' for suffix in DATABASE_SUFFIXES)

def database_effect_name(name):
    # What a stopped database retirement can leave in its pair; database_reconcile checks each one.
    return name == DATABASE_RETIREMENT_MARKER or name.startswith(('.' + DATABASE_RETIREMENT_MARKER + '.',) + DATABASE_QUARANTINE_PREFIXES)

def database_hex(value):
    return isinstance(value, str) and len(value) == 64 and all(c in '0123456789abcdef' for c in value)

def database_canon(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode()

def database_file(path):
    info = path.lstat()
    return database_metadata(path.name, info, path.parent.stat().st_dev)

def database_metadata(name, info, device):
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1 or info.st_dev != device:
        raise SelectionRefused('pair-inventory-changed')
    return {'name': name, 'device': str(info.st_dev), 'inode': str(info.st_ino), 'bytes': info.st_size,
            'mode': stat.S_IMODE(info.st_mode), 'mtimeNs': info.st_mtime_ns}

def database_stream_digest(stream, metadata):
    # Stream large snapshots only for approval, execution preflight, explicit recovery and final unlink.
    fd = stream.fileno()
    before = os.fstat(fd)
    if database_metadata(metadata['name'], before, int(metadata['device'])) != metadata: raise SelectionRefused('target-identity-changed')
    result = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b''): result.update(block)
    if os.fstat(fd).st_ctime_ns != before.st_ctime_ns: raise SelectionRefused('target-changed-during-hash')
    return result.hexdigest()

def database_target_digest(path, metadata):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream: return database_stream_digest(stream, metadata)

def database_read(path, limit=1024 * 1024):
    value, raw, _ = bounded_native_json(path, limit)
    database_file(path)
    return value, raw

def database_binding(active):
    if type(active.get('protocol')) is not int or active['protocol'] != PROTOCOL or active.get('owner') != 'desktop' or pathlib.Path(active['home']) / 'runtime' / 'jones-active-install.json' != manifest_path:
        raise SelectionRefused('unknown-state')
    return {key: active[key] for key in ('protocol', 'owner', 'home', 'databasePath', 'profile', 'environmentId')}

def database_directory(store, identifier):
    if store not in ('manual', 'warm') or not database_hex(identifier): raise SelectionRefused('invalid-snapshot')
    return manifest_path.parent / ('jones-manual-installs' if store == 'manual' else 'jones-updates/transactions') / identifier

def database_selection(selection):
    if not selection or len(selection) > 1000: raise SelectionRefused('invalid-snapshot')
    parsed = []
    for item in selection:
        parts = item.split(':')
        if len(parts) != 2: raise SelectionRefused('invalid-snapshot')
        if parts[0] not in ('manual', 'warm') or not database_hex(parts[1]): raise SelectionRefused('invalid-snapshot')
        parsed.append(tuple(parts))
    if len(set(parsed)) != len(parsed): raise SelectionRefused('invalid-snapshot')
    return sorted(parsed)

def database_record(plan, p, status):
    value = {'protocol': 1, 'operation': 'database-retirement', 'status': status, 'planSha256': p, 'plan': plan}
    if status == 'retired': value['logicalBytes'] = sum(t['bytes'] for s in plan['snapshots'] for t in s['targets'])
    return database_canon(value)

def database_marker(snap, p, status):
    return database_canon(dict({key: snap[key] for key in ('store', 'transactionId', 'pairIdentity', 'pairFile', 'pairSha256', 'targets')},
                               protocol=1, operation='database-retirement', status=status, planSha256=p))

def database_scratch(target, p, status):
    return target.with_name('.' + target.name + '.' + status + '-' + p + '.pending')

def database_artifacts(target, p, raws, recover=False):
    found = []
    for path in sorted(target.parent.iterdir()):
        if not path.name.startswith('.' + target.name + '.'): continue
        matches = [raw for status, raw in raws.items() if path == database_scratch(target, p, status)]
        if len(matches) != 1: raise SelectionRefused('unknown-publication-artifact')
        raw = matches[0]
        metadata = database_file(path)
        if metadata['bytes'] > len(raw): raise SelectionRefused('unknown-publication-artifact')
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            info = os.fstat(descriptor)
            if (str(info.st_dev), str(info.st_ino)) != (metadata['device'], metadata['inode']): raise SelectionRefused('unknown-publication-artifact')
            content = os.read(descriptor, len(raw) + 1)
        finally: os.close(descriptor)
        if not raw.startswith(content): raise SelectionRefused('unknown-publication-artifact')
        found.append(path.name)
        if recover:
            parent = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                if [os.fstat(parent).st_dev, os.fstat(parent).st_ino] != retention_identity(path.parent) or database_file(path) != metadata:
                    raise SelectionRefused('unknown-publication-artifact')
                os.unlink(path.name, dir_fd=parent)
                os.fsync(parent)
            finally: os.close(parent)
    return found

def database_publish(target, raw, p, status, first=False):
    if first and database_present(target): raise SelectionRefused('unknown-retirement')
    scratch = database_scratch(target, p, status)
    descriptor = os.open(scratch, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'wb') as stream:
        stream.write(raw); stream.flush(); os.fsync(stream.fileno())
    os.replace(scratch, target)
    sync_parent(target)
    _, actual = database_read(target, max(1024 * 1024, len(raw)))
    if actual != raw: raise SelectionRefused('unknown-publication-artifact')

def database_records():
    directory = manifest_path.parent / DATABASE_RETIREMENT_STORE
    if not database_present(directory): return directory, {}, []
    retention_identity(directory)
    entries = sorted(directory.iterdir())
    if len(entries) > 2000: raise SelectionRefused('database-retirement-pending')
    records, scratches = {}, []
    for path in entries:
        if path.name.startswith('.'):
            parts = path.name.split('.')
            if len(parts) != 5 or parts[0] != '' or parts[2] != 'json' or parts[4] != 'pending' or not database_hex(parts[1]) or parts[3] not in ('intent-' + parts[1], 'retired-' + parts[1]):
                raise SelectionRefused('unknown-publication-artifact')
            database_file(path)
            scratches.append((parts[1], path.name))
            continue
        p = path.stem
        if path.name != p + '.json' or not database_hex(p): raise SelectionRefused('unknown-publication-artifact')
        value, raw = database_read(path, 32 * 1024 * 1024)
        plan, status = value.get('plan'), value.get('status')
        if not isinstance(plan, dict) or status not in ('intent', 'retired') or retirement_digest(plan) != p or raw != database_record(plan, p, status):
            raise SelectionRefused('unknown-retirement')
        records[p] = value
    return directory, records, scratches

class RetentionHold(RuntimeError):
    def __init__(self, reason, path, field):
        super().__init__(reason)
        self.details = {'path': str(path), 'field': field}

def database_abandoned(directory, records, key, name):
    # A cleanup stopped while writing its first record: without that record it touched no copy.
    if key in records or name != database_scratch(directory / (key + '.json'), key, 'intent').name: return False
    with open(directory / name, 'rb') as stream: raw = stream.read(32 * 1024 * 1024 + 1)
    try: value = json.loads(raw)
    except ValueError:
        start = b'{"operation":"database-retirement","plan":{'
        return raw[:len(start)] == start[:len(raw)]
    plan = value.get('plan') if isinstance(value, dict) else None
    return isinstance(plan, dict) and retirement_digest(plan) == key and raw == database_record(plan, key, 'intent')

def database_retirement_pending(resuming=None):
    try:
        directory, records, scratches = database_records()
        scratches = [item for item in scratches if item[0] != resuming and not database_abandoned(directory, records, *item)]
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, SelectionRefused) as error:
        reason = error.reason if isinstance(error, SelectionRefused) else type(error).__name__
        raise RetentionHold('database-retirement-inventory:' + reason, manifest_path.parent / DATABASE_RETIREMENT_STORE, 'records')
    if scratches:
        key, name = scratches[0]
        raise RetentionHold('database-retirement-pending:' + key, directory / name, 'publication')
    for key, record in records.items():
        if key != resuming and record['status'] != 'retired':
            raise RetentionHold('database-retirement-pending:' + key, directory / (key + '.json'), 'status')
    if resuming is None: return frozenset()
    return frozenset(snap['store'] + ':' + snap['transactionId'] for snap in records[resuming]['plan']['snapshots'])

def database_present(path, parent=None):
    try: os.lstat(path, dir_fd=parent)
    except FileNotFoundError: return False
    return True

def database_marker_state(pair, store, identifier, pair_raw):
    marker = pair / DATABASE_RETIREMENT_MARKER
    def mismatch(field):
        raise RetentionHold(f'marker-identity-mismatch:{store}:{identifier}:{field}', marker, field)
    field = 'pairIdentity.volume'
    try:
        device, inode = retention_identity(pair)
        if device != pair.parent.parent.stat().st_dev or device != pair.parent.stat().st_dev: mismatch(field)
        field = 'publication'
        for child in pair.iterdir():
            if child.name.startswith('.' + DATABASE_RETIREMENT_MARKER + '.'): mismatch(field)
            if child.name.startswith(DATABASE_QUARANTINE_PREFIXES): mismatch('targets.quarantine')
        field = 'marker'
        if not database_present(marker): return None
        value, _ = database_read(marker)
        for key, expected in {'protocol': 1, 'operation': 'database-retirement', 'status': 'retired',
                              'store': store, 'transactionId': identifier, 'pairSha256': hashlib.sha256(pair_raw).hexdigest()}.items():
            if value.get(key) != expected: mismatch(key)
        if not database_hex(value.get('planSha256')): mismatch('planSha256')
        identity = value.get('pairIdentity')
        if not isinstance(identity, list) or len(identity) != 2 or any(type(i) is not int for i in identity): mismatch('pairIdentity')
        if identity[1] != inode: mismatch('pairIdentity.inode')
        field = 'pairFile'
        current, saved = database_file(pair / 'pair.json'), value.get(field)
        if not isinstance(saved, dict) or saved.keys() != current.keys() or not isinstance(saved['device'], str) or not saved['device'].isdecimal(): mismatch(field)
        for key in current:
            if key != 'device' and current[key] != saved[key]: mismatch('pairFile.' + key)
        field = 'targets'
        advertised = json.loads(pair_raw).get('files', {})
        names = ['state.sqlite' + suffix for suffix, exists in advertised.items() if exists is True and suffix in DATABASE_SUFFIXES]
        targets = value.get('targets')
        if not isinstance(targets, list) or sorted(t['name'] for t in targets) != sorted(names): mismatch(field)
        for target in targets:
            field = 'targets.' + target['name']
            # Markers written before content digests carry every other field.
            if (target.keys() - {'sha256'} != current.keys() or not database_hex(target.get('sha256', '0' * 64))
                    or any(not isinstance(target[key], str) or not target[key].isdecimal() for key in ('device', 'inode'))
                    or any(type(target[key]) is not int or target[key] < 0 for key in ('bytes', 'mode', 'mtimeNs'))): mismatch(field)
            if database_present(pair / target['name']): mismatch('targets.present')
        return 'retired'
    except RetentionHold: raise
    except OSError as error: mismatch(field + '.lookup.' + errno.errorcode.get(error.errno, str(error.errno)))
    except (ValueError, KeyError, TypeError, AttributeError, RuntimeError, SelectionRefused):
        mismatch(field)

def retention_marker(pair, store, identifier, raw, holds):
    try: return database_marker_state(pair, store, identifier, raw)
    except RetentionHold as error:
        if holds is None or error.details['field'] in ('pairIdentity.volume', 'publication'): raise
        # A damaged marker excludes this pair from the estimate and vetoes the entire plan.
        holds.append(error)
        return 'held'

def database_admission(active, exempt=None, automatic=False):
    require_retention_exclusion()
    database_binding(active)
    maintenance = manifest_path.parent / 'jones-maintenance'
    if database_present(maintenance): raise SelectionRefused('maintenance-pending')
    inspect_selection_transactions(active)
    warm = manifest_path.parent / 'jones-updates' / 'transactions'
    if database_present(warm):
        for directory in warm.iterdir():
            if not database_present(directory / 'journal.json'): raise SelectionRefused('activation-pending')
            for name in ('intent.json', 'journal.json'):
                path = directory / name
                if not database_present(path): continue
                value, _ = database_read(path)
                if (name == 'intent.json' and any(k in value for k in ('kind', 'maintenanceGeneration', 'handoffSha256', 'stateTransaction'))) or (name == 'journal.json' and value.get('recoveryReserveCleanup') == 'held'):
                    raise SelectionRefused('reconciliation-required')
    manual = manifest_path.parent / 'jones-manual-installs'
    if database_present(manual):
        retention_identity(manual)
        entries = list(manual.iterdir())
        if len(entries) > 1000: raise SelectionRefused('unknown-state')
        for directory in entries:
            if not database_hex(directory.name): raise SelectionRefused('unknown-state')
            retention_identity(directory)
            # Completed launches and committed pre-swap aborts (preparing or paired)
            # are settled; everything else needs the install doctor or an operator.
            try: settled = manual_settled(directory)
            except (OSError, ValueError, KeyError, TypeError, RuntimeError, SelectionRefused): settled = False
            if not settled: raise SelectionRefused('reconciliation-required')
    audit = manifest_path.parent / 'jones-install-retention'
    if database_present(audit):
        retention_identity(audit)
        entries = list(audit.iterdir())
        if len(entries) > 1000: raise SelectionRefused('unknown-state')
        for path in entries:
            if durable_scratch(path): continue
            value, _ = database_read(path)
            if value.get('protocol') != 1 or value.get('status') != 'removed': raise SelectionRefused('reconciliation-required')
    directory, records, scratches = database_records()
    if automatic: scratches = [item for item in scratches if not database_abandoned(directory, records, *item)]
    if any(p != exempt and v['status'] == 'intent' for p, v in records.items()) or any(p != exempt for p, _ in scratches): raise SelectionRefused('database-retirement-pending')
    return directory, records, scratches

def database_pair_metadata(active, store, identifier):
    directory = database_directory(store, identifier)
    identity = retention_identity(directory)
    if store == 'manual':
        receipt, raw = database_read(directory / 'receipt.json')
        if receipt.get('protocol') != 1 or receipt.get('operation') != 'manual-install' or receipt.get('transactionId') != identifier or receipt.get('phase') != 'launched' or receipt.get('recoveryReserveCleanup') == 'held': raise SelectionRefused('reconciliation-required')
        expected, record_sha = json.loads(receipt['originalManifest']), hashlib.sha256(raw).hexdigest()
        record = receipt
    else:
        intent, intent_raw = database_read(directory / 'intent.json')
        journal, journal_raw = database_read(directory / 'journal.json')
        if journal.get('intent') != intent or intent.get('protocol') != 1 or intent.get('transactionId') != identifier or journal.get('phase') != 'resumed' or journal.get('recoveryReserveCleanup') == 'held': raise SelectionRefused('reconciliation-required')
        expected, record = intent['expected'], journal
        record_sha = retirement_digest([hashlib.sha256(intent_raw).hexdigest(), hashlib.sha256(journal_raw).hexdigest()])
    pair = directory / 'previous-pair'
    if (store == 'warm' or 'pairedState' in record) and record.get('pairedState') != str(pair): raise SelectionRefused('pair-inventory-changed')
    if any(expected.get(k) != active[k] for k in ('home', 'databasePath', 'profile', 'environmentId')): raise SelectionRefused('plan-changed')
    pair_identity = retention_identity(pair)
    if identity[0] != directory.parent.stat().st_dev or pair_identity[0] != identity[0]: raise SelectionRefused('pair-inventory-changed')
    value, raw = database_read(pair / 'pair.json')
    if value.get('stateScope') != 'database-settings' or value.get('expected') != expected: raise SelectionRefused('pair-inventory-changed')
    for field, keys in (('files', set(DATABASE_SUFFIXES)), ('settings', set(SETTINGS))):
        flags = value.get(field)
        if not isinstance(flags, dict) or set(flags) != keys or any(type(v) is not bool for v in flags.values()): raise SelectionRefused('pair-inventory-changed')
    if not value['files'][''] and (value['files']['-wal'] or value['files']['-shm']): raise SelectionRefused('pair-inventory-changed')
    preserved = [database_file(pair / name) for name in sorted(SETTINGS) if value['settings'][name]]
    snap = {'store': store, 'transactionId': identifier, 'directoryIdentity': identity, 'recordSha256': record_sha,
            'pairIdentity': pair_identity, 'pairFile': database_file(pair / 'pair.json'), 'pairSha256': hashlib.sha256(raw).hexdigest(), 'preserved': preserved}
    return pair, value, snap

def database_live_exclusion(active, pair, targets):
    database = pathlib.Path(active['databasePath'])
    state = database.parent.resolve(strict=True)
    runtime = manifest_path.parent
    if state == runtime or state.is_relative_to(runtime) or pair == state or pair.is_relative_to(state) or state.is_relative_to(pair): raise SelectionRefused('live-topology-overlap')
    if len({pair.stat().st_dev, state.stat().st_dev, runtime.stat().st_dev}) != 1: raise SelectionRefused('pair-inventory-changed')
    for suffix in DATABASE_SUFFIXES:
        try: info = pathlib.Path(str(database) + suffix).stat()
        except FileNotFoundError: continue
        if any((str(info.st_dev), str(info.st_ino)) == (t['device'], t['inode']) for t in targets): raise SelectionRefused('live-identity-collision')

def database_fresh_plan(active, selection, approved_hashes=None):
    snapshots = []
    offset = 0
    for store, identifier in selection:
        pair, value, snap = database_pair_metadata(active, store, identifier)
        names = {'state.sqlite' + s for s in DATABASE_SUFFIXES if value['files'][s]}
        allowed = names | {v['name'] for v in snap['preserved']} | {'pair.json'}
        actual = {c.name for c in pair.iterdir()}
        if DATABASE_RETIREMENT_MARKER in actual or any(n.startswith('.' + DATABASE_RETIREMENT_MARKER + '.') for n in actual): raise SelectionRefused('unknown-retirement')
        if actual != allowed: raise SelectionRefused('pair-inventory-changed')
        snap['targets'] = [database_file(pair / name) for name in sorted(names)]
        database_live_exclusion(active, pair, snap['targets'])
        for target in snap['targets']:
            if approved_hashes is None:
                target['sha256'] = database_target_digest(pair / target['name'], target)
            else:
                target['sha256'] = approved_hashes[offset:offset + 64]
                if not database_hex(target['sha256']): raise SelectionRefused('plan-changed')
                offset += 64
        snapshots.append(snap)
    if approved_hashes is not None and offset != len(approved_hashes): raise SelectionRefused('plan-changed')
    return {'protocol': 1, 'operation': 'database-retirement', 'stateBinding': database_binding(active), 'snapshots': snapshots}

def database_reconcile(plan, snap, p, inspecting=False, *, verify_content=True):
    require_retention_exclusion()
    active, _ = database_read(manifest_path)
    if database_binding(active) != plan['stateBinding']: raise SelectionRefused('plan-changed')
    pair, value, current = database_pair_metadata(active, snap['store'], snap['transactionId'])
    # Compare the immutable plan on today's store device. Keep the original bytes for publication.
    device = current['pairIdentity'][0]
    rebound = dict(snap, directoryIdentity=[device, snap['directoryIdentity'][1]], pairIdentity=[device, snap['pairIdentity'][1]],
                   pairFile=dict(snap['pairFile'], device=str(device)),
                   preserved=[dict(item, device=str(device)) for item in snap['preserved']])
    targets = [dict(item, device=str(device)) for item in rebound.pop('targets')]
    if current != rebound: raise SelectionRefused('plan-changed')
    advertised = sorted('state.sqlite' + s for s in DATABASE_SUFFIXES if value['files'][s])
    if sorted(t['name'] for t in snap['targets']) != advertised: raise SelectionRefused('plan-changed')
    marker = pair / DATABASE_RETIREMENT_MARKER
    raws = {status: database_marker(snap, p, status) for status in ('retiring', 'retired')}
    artifacts = database_artifacts(marker, p, raws)
    if artifacts and not inspecting: raise SelectionRefused('unknown-publication-artifact')
    actual = {c.name for c in pair.iterdir()}
    status = None
    if database_present(marker):
        _, raw = database_read(marker)
        matches = [s for s, wanted in raws.items() if raw == wanted]
        if len(matches) != 1: raise SelectionRefused('unknown-retirement')
        status = matches[0]
    quarantined = {}
    for name in advertised:
        private = database_quarantine(actual, name, p)
        if private is not None:
            if status != 'retiring': raise SelectionRefused('target-quarantine-unknown')
            quarantined[name] = private
    allowed = set(advertised) | set(quarantined.values()) | {v['name'] for v in snap['preserved']} | {'pair.json', DATABASE_RETIREMENT_MARKER} | set(artifacts)
    if actual - allowed: raise SelectionRefused('pair-inventory-changed')
    remaining = []
    for target in targets:
        name = target['name']
        path = pair / quarantined.get(name, name)
        expected = target.pop('sha256', None)
        if status != 'retired' and not database_hex(expected): raise SelectionRefused('target-digest-missing-fresh-approval-required')
        if database_present(path):
            if status == 'retired' or database_metadata(name, path.lstat(), device) != target: raise SelectionRefused('plan-changed')
            if verify_content and database_target_digest(path, target) != expected: raise SelectionRefused('target-content-changed')
            remaining.append(target['name'])
        elif status is None or path.name in actual: raise SelectionRefused('reconciliation-required')
    database_live_exclusion(active, pair, targets)
    return {'store': snap['store'], 'transactionId': snap['transactionId'], 'marker': status, 'remaining': remaining, 'artifacts': artifacts,
            'role': 'active-rollback' if (snap['store'] == 'manual' and active.get('transactionId') == 'manual-' + snap['transactionId']) or active.get('transactionId') == snap['transactionId'] else 'historical'}

def database_quarantine_prefix(name, p):
    return '.' + name + '.retiring-' + p + '.'

def database_quarantine(entries, name, p):
    prefix = database_quarantine_prefix(name, p)
    matches = [entry for entry in entries if entry.startswith(prefix)]
    if not matches: return None
    suffix = matches[0][len(prefix):]
    if len(matches) != 1 or len(suffix) != 32 or any(c not in '0123456789abcdef' for c in suffix):
        raise SelectionRefused('target-quarantine-unknown')
    if name in entries: raise SelectionRefused('target-quarantine-conflict')
    return matches[0]

def database_move_exclusive(parent, source, destination):
    # Neither isolation nor restoration may replace an entry that raced into the destination.
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == 'darwin': move, flags = getattr(libc, 'renameatx_np', None), 4  # RENAME_EXCL
    else: move, flags = getattr(libc, 'renameat2', None), 1  # RENAME_NOREPLACE
    if move is None: raise SelectionRefused('target-quarantine-unsupported')
    move.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    move.restype = ctypes.c_int
    if move(parent, os.fsencode(source), parent, os.fsencode(destination), flags):
        code = ctypes.get_errno()
        raise SelectionRefused('target-quarantine-move-' + errno.errorcode.get(code, str(code)))
    os.fsync(parent)

def database_unlink(pair, identity, target, *, plan_sha=None, manual_abort=False, permitted=None):
    descriptor = os.open(pair, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(descriptor)
        if opened.st_dev != pair.parent.parent.stat().st_dev or opened.st_ino != identity[1]: raise SelectionRefused('plan-changed')
        target = dict(target, device=str(opened.st_dev))
        name = target['name']
        if manual_abort:
            info = os.stat(name, dir_fd=descriptor, follow_symlinks=False)
            if database_metadata(name, info, opened.st_dev) != target: raise SelectionRefused('plan-changed')
            os.unlink(name, dir_fd=descriptor)
            os.fsync(descriptor)
            return
        expected = target.pop('sha256', None)
        if not database_hex(expected): raise SelectionRefused('target-digest-missing-fresh-approval-required')
        if not database_hex(plan_sha): raise SelectionRefused('plan-changed')
        private = database_quarantine(os.listdir(descriptor), name, plan_sha)
        if private is None:
            private = database_quarantine_prefix(name, plan_sha) + uuid.uuid4().hex
            database_move_exclusive(descriptor, name, private)
        try:
            fd = os.open(private, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=descriptor)
            with os.fdopen(fd, 'rb') as stream:
                before = os.fstat(fd)
                if database_stream_digest(stream, target) != expected: raise SelectionRefused('target-content-changed')
                current = os.stat(private, dir_fd=descriptor, follow_symlinks=False)
                if not os.path.samestat(before, current): raise SelectionRefused('target-quarantine-replaced')
                if database_present(name, descriptor): raise SelectionRefused('target-quarantine-conflict')
                if os.fstat(fd).st_ctime_ns != before.st_ctime_ns: raise SelectionRefused('target-changed-after-hash')
                if permitted is not None: permitted()
                os.unlink(private, dir_fd=descriptor)
        except (OSError, SelectionRefused) as error:
            if database_present(name, descriptor): raise SelectionRefused('target-quarantine-conflict') from error
            database_move_exclusive(descriptor, private, name)
            if isinstance(error, OSError): raise SelectionRefused('target-quarantine-lookup-' + errno.errorcode.get(error.errno, str(error.errno))) from error
            raise
        os.fsync(descriptor)
    finally: os.close(descriptor)

def database_retirement_command(execute, snapshots, plan_sha=None, *, automatic=False, approved_hashes=None, standing=False):
    def still_approved():
        # A standing approval (automatic or resumed) can be withdrawn while a copy is read in full.
        if not (automatic or standing): return
        try: mode = retention_mode(active)[0]
        except (OSError, RuntimeError, ValueError, AttributeError, SelectionRefused): mode = None
        if mode != 'retire': raise SelectionRefused('retirement-approval-withdrawn')
    result = {'protocol': 1, 'operation': 'database-retirement'}
    affected = False
    try:
        selection = database_selection(snapshots)
        if automatic:
            # The operator's database digest binds files across generations. Startup
            # must also prove eligibility under each inspection and execution lock.
            retention = install_retention_plan()
            if retention['mode'] != 'retire':
                raise SelectionRefused('Automatic install retirement is no longer enabled.')
            eligible = set(retention['databaseCandidates'])
            for snapshot in snapshots:
                if snapshot not in eligible:
                    raise SelectionRefused('Snapshot ' + snapshot + ' is no longer eligible for automatic retirement.')
        active, _ = database_read(manifest_path)
        directory, records, scratches = database_records()
        # An automatic cleanup plans afresh instead of repeating a record that was never published.
        abandoned = [name for key, name in scratches if automatic and database_abandoned(directory, records, key, name)]
        scratches = [item for item in scratches if item[1] not in abandoned]
        matches = [(p, r) for p, r in records.items() if [(s['store'], s['transactionId']) for s in r['plan']['snapshots']] == selection]
        if len(matches) > 1: raise SelectionRefused('unknown-retirement')
        if matches:
            p, record = matches[0]
            if execute and plan_sha != p: raise SelectionRefused('database-retirement-pending')
            plan = record['plan']; affected = True
            if record['status'] == 'intent' and any(not database_hex(t.get('sha256')) for s in plan['snapshots'] for t in s['targets']):
                raise SelectionRefused('target-digest-missing-fresh-approval-required')
        else:
            record = None
            plan = None
            p = plan_sha if execute else None
            # A scratch-only intent still has a reproducible fresh plan.
            if not execute and scratches:
                pending = {key for key, _ in scratches}
                if len(pending) != 1: raise SelectionRefused('database-retirement-pending')
                p = next(iter(pending))
        database_admission(active, exempt=p, automatic=automatic)
        if plan is None:
            # The plan hash authenticates the ordered digests passed back by the automatic driver.
            plan = database_fresh_plan(active, selection, approved_hashes if execute else None)
            expected = retirement_digest(plan)
            if p is not None and p != expected: raise SelectionRefused('plan-changed')
            p = expected
        result['planSha256'] = p
        if plan.get('protocol') != 1 or plan.get('operation') != 'database-retirement' or plan['stateBinding'] != database_binding(active): raise SelectionRefused('plan-changed')
        rec = directory / (p + '.json')
        raws = {s: database_record(plan, p, s) for s in ('intent', 'retired')}
        artifacts = database_artifacts(rec, p, raws) if database_present(directory) else []
        affected = affected or bool(artifacts)
        # Preflight the entire selection before even recovering publication scratch.
        states = [database_reconcile(plan, snap, p, inspecting=True, verify_content=execute or record is not None) for snap in plan['snapshots']]
        if record is None and any(s['marker'] is not None or s['artifacts'] for s in states): raise SelectionRefused('unknown-retirement')
        if record is not None and record['status'] == 'retired' and (artifacts or any(s['marker'] != 'retired' or s['remaining'] or s['artifacts'] for s in states)): raise SelectionRefused('reconciliation-required')
        result.update(logicalBytes=sum(t['bytes'] for s in plan['snapshots'] for t in s['targets']), snapshots=[dict(state, targets=[{k: t[k] for k in ('name', 'bytes', 'device', 'inode')} for t in snap['targets']]) for state, snap in zip(states, plan['snapshots'])], artifacts=artifacts)
        if not execute:
            if automatic and record is None:
                result['targetHashes'] = ''.join(t['sha256'] for s in plan['snapshots'] for t in s['targets'])
            return dict(result, status='retired' if record and record['status'] == 'retired' else 'ready', reconciliation=bool(record or artifacts or database_present(directory)))
        if not database_hex(plan_sha) or p != plan_sha: raise SelectionRefused('plan-changed')
        before = os.statvfs(manifest_path.parent)
        if not database_present(directory):
            affected = True
            directory.mkdir(mode=0o700)
        sync_parent(directory)
        retention_identity(directory)
        for name in abandoned:
            (directory / name).unlink()
            sync_parent(directory / name)
        database_artifacts(rec, p, raws, recover=True)
        if record is None:
            affected = True
            database_publish(rec, raws['intent'], p, 'intent', first=True)
            record = json.loads(raws['intent'])
        else: sync_parent(rec)
        if record['status'] != 'retired':
            for snap in plan['snapshots']:
                pair = database_directory(snap['store'], snap['transactionId']) / 'previous-pair'
                marker = pair / DATABASE_RETIREMENT_MARKER
                marker_raws = {s: database_marker(snap, p, s) for s in ('retiring', 'retired')}
                database_reconcile(plan, snap, p, inspecting=True, verify_content=False)
                database_artifacts(marker, p, marker_raws, recover=True)
                state = database_reconcile(plan, snap, p, verify_content=False)
                if state['marker'] is None: database_publish(marker, marker_raws['retiring'], p, 'retiring', first=True)
                sync_parent(marker)
                for target in snap['targets']:
                    current, _ = database_read(rec, 32 * 1024 * 1024)
                    if current != record: raise SelectionRefused('plan-changed')
                    state = database_reconcile(plan, snap, p, verify_content=False)
                    if target['name'] in state['remaining']:
                        still_approved()
                        database_unlink(pair, snap['pairIdentity'], target, plan_sha=p, permitted=still_approved)
                state = database_reconcile(plan, snap, p)
                if state['remaining']: raise SelectionRefused('reconciliation-required')
                if state['marker'] != 'retired': database_publish(marker, marker_raws['retired'], p, 'retired')
            database_publish(rec, raws['retired'], p, 'retired')
        states = [database_reconcile(plan, snap, p) for snap in plan['snapshots']]
        after = os.statvfs(manifest_path.parent)
        return dict(result, status='retired', snapshots=states, availableBytesBefore=before.f_bavail * before.f_frsize, availableBytesAfter=after.f_bavail * after.f_frsize)
    except (OSError, RuntimeError, ValueError, KeyError, TypeError, SelectionRefused) as error:
        return dict(result, status='uncertain' if execute and affected else 'refused', reason=error.reason if isinstance(error, SelectionRefused) else 'plan-changed')

# Bounded retention floor: the active install, its newest verified rollback pair
# and every unresolved pin. Older superseded launched receipts stay as lineage;
# only their external previous bundle becomes retirable. Database copies follow
# superseded_database_copies, for manual and automatic installs alike.
MANUAL_BUNDLE_RETIREMENT = 'previous-bundle-retirement.json'
MANUAL_PAIR_ATTESTATION = 'previous-pair-removed.json'
MANUAL_PAIR_ATTESTATION_KEYS = frozenset({
    'protocol', 'operation', 'effect', 'store', 'transactionId',
    'receiptSha256', 'directoryIdentity', 'receiptIdentity',
})
# Plan fields that describe later work; a whole-receipt removal never acts on them.
RETENTION_DERIVED = ('bundleCandidates', 'preservedBundles', 'databaseCandidates', 'databaseBytes', 'preservedDatabases',
                     'keptBytes', 'setAsideCandidates', 'uncovered')

def retention_bundle_inventory(path, identity):
    # Read-only proof that remove_retention_tree(links=True) can remove every entry.
    if retention_identity(path) != identity: raise RuntimeError('Superseded bundle identity changed; preserved.')
    total, count, pending = 0, 0, [(path, 0)]
    while pending:
        directory, depth = pending.pop()
        if depth > 32: raise RuntimeError('Superseded bundle depth exceeds its bound; preserved.')
        names = sorted(os.listdir(directory))
        if len(names) > 10000: raise RuntimeError('Superseded bundle directory exceeds its bound; preserved.')
        for name in names:
            count += 1
            if count > 200000: raise RuntimeError('Superseded bundle exceeds its file-count bound; preserved.')
            child = directory / name
            info = child.lstat()
            if info.st_dev != identity[0] or info.st_uid != os.getuid(): raise RuntimeError('Superseded bundle ownership changed; preserved.')
            if stat.S_ISDIR(info.st_mode): pending.append((child, depth + 1))
            elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1: total += info.st_size
            elif not stat.S_ISLNK(info.st_mode): raise RuntimeError('Superseded bundle holds a hard link or special file; preserved.')
    return {'bytes': total, 'entries': count}

def manual_bundle_retirement(directory, identifier, receipt):
    path = directory / MANUAL_BUNDLE_RETIREMENT
    if not database_present(path): return None
    value, raw, _ = bounded_native_json(path)
    if (value.get('protocol') != 1 or value.get('operation') != 'install-retention' or value.get('effect') != 'previous-bundle-retired'
            or value.get('transactionId') != identifier or value.get('path') != receipt.get('previousBundle')):
        raise RuntimeError('Unknown previous bundle retirement; retention held.')
    return hashlib.sha256(raw).hexdigest()

def manual_pair_attestation(directory, identifier, receipt, receipt_sha, receipt_inode, directory_inode, *, with_value=False, expected_nlink=1):
    # Explicit operator attestation that a launched manual receipt's previous-pair was
    # removed outside the helper. Bound to the receipt digest and file/directory inodes;
    # never accepted while previous-pair exists or on non-launched/held receipts.
    path = directory / MANUAL_PAIR_ATTESTATION
    if not database_present(path): return (None, None) if with_value else None
    def mismatch(field):
        raise RetentionHold(f'pair-attestation-mismatch:manual:{identifier}:{field}', path, field)
    field = 'marker'
    try:
        if receipt.get('phase') != 'launched' or receipt.get('recoveryReserveCleanup') == 'held' or database_present(directory / MANUAL_ABORT):
            mismatch('receipt')
        if database_present(directory / 'previous-pair'): mismatch('previousPair.present')
        if expected_nlink == 1:
            value, raw = database_read(path)
        else:
            value, raw, info = bounded_native_json(path)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_dev != directory.stat().st_dev or info.st_nlink != expected_nlink:
                mismatch('marker')
        if not isinstance(value, dict) or set(value) != MANUAL_PAIR_ATTESTATION_KEYS: mismatch('schema')
        for key, expected in {'protocol': 1, 'operation': 'install-retention', 'effect': 'previous-pair-removed-externally',
                              'store': 'manual', 'transactionId': identifier, 'receiptSha256': receipt_sha}.items():
            if value.get(key) != expected or (key == 'protocol' and type(value.get(key)) is not int): mismatch(key)
        identity = value.get('directoryIdentity')
        if not isinstance(identity, list) or len(identity) != 2 or any(type(i) is not int for i in identity) or identity[1] != directory_inode:
            mismatch('directoryIdentity')
        if type(value.get('receiptIdentity')) is not int or value.get('receiptIdentity') != receipt_inode:
            mismatch('receiptIdentity')
        marker_sha = hashlib.sha256(raw).hexdigest()
        return (marker_sha, value) if with_value else marker_sha
    except RetentionHold: raise
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RuntimeError, SelectionRefused):
        mismatch(field)

def valid_manual_scratch(path, device):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_dev != device: return False
    if info.st_nlink == 1: return True
    target = path.with_name(path.name.rpartition('.')[0])
    return info.st_nlink == 2 and database_present(target) and os.path.samestat(info, target.lstat())

def pair_attestation_command(identifier, plan_sha256=None, apply=False):
    require_retention_exclusion()
    result = {'protocol': 1, 'operation': 'pair-attestation', 'transactionId': identifier}
    try:
        if not database_hex(identifier): raise SelectionRefused('invalid-transaction')
        active, _ = database_read(manifest_path)
        database_binding(active)
        if database_present(manifest_path.parent / 'jones-maintenance'): raise SelectionRefused('maintenance-pending')
        root = manifest_path.parent / 'jones-manual-installs'
        if not database_present(root): raise SelectionRefused('unknown-transaction')
        retention_inode(root, root.parent)
        directory = root / identifier
        if not database_present(directory): raise SelectionRefused('unknown-transaction')
        dir_identity = retention_identity(directory)
        if dir_identity[0] != root.stat().st_dev: raise SelectionRefused('unknown-transaction')
        marker = directory / MANUAL_PAIR_ATTESTATION
        marker_present = database_present(marker)
        scratches, linked_scratches = [], 0
        for child in sorted(directory.iterdir()):
            if durable_scratch(child) and child.name.rpartition('.')[0] == MANUAL_PAIR_ATTESTATION:
                if not valid_manual_scratch(child, dir_identity[0]): raise SelectionRefused('unknown-payload')
                scratches.append(child)
                if marker_present and os.path.samestat(child.lstat(), marker.lstat()): linked_scratches += 1
        if linked_scratches > 1: raise SelectionRefused('unknown-payload')
        allowed = {'receipt.json', 'previous-pair', 'recovery-reserve.bin', 'recovery-journal-reserve.bin',
                   'manual-install.log', MANUAL_ABORT, MANUAL_BUNDLE_RETIREMENT, MANUAL_PAIR_ATTESTATION} | {child.name for child in scratches}
        if set(child.name for child in directory.iterdir() if not (child.name.startswith(MANUAL_EVIDENCE) and database_present(directory / MANUAL_ABORT))) - allowed:
            raise SelectionRefused('unknown-payload')
        receipt_path = directory / 'receipt.json'
        if not database_present(receipt_path): raise SelectionRefused('receipt-missing')
        receipt, raw, receipt_info = bounded_native_json(receipt_path)
        database_metadata('receipt.json', receipt_info, dir_identity[0])
        if type(receipt.get('protocol')) is not int or receipt.get('protocol') != 1 or receipt.get('operation') != 'manual-install' or receipt.get('transactionId') != identifier:
            raise SelectionRefused('receipt-unknown')
        if database_present(directory / MANUAL_ABORT): raise SelectionRefused('aborted-before-swap')
        if receipt.get('phase') != 'launched': raise SelectionRefused('receipt-not-launched')
        if receipt.get('recoveryReserveCleanup') == 'held': raise SelectionRefused('recovery-reserve-cleanup-held')
        if active.get('transactionId') in ('manual-' + identifier, identifier) or active.get('generation') in ('manual-' + identifier, identifier):
            raise SelectionRefused('active-rollback-protected')
        if database_present(directory / 'previous-pair'): raise SelectionRefused('previous-pair-present')
        receipt_sha = hashlib.sha256(raw).hexdigest()
        attestation = {'protocol': 1, 'operation': 'install-retention', 'effect': 'previous-pair-removed-externally',
                       'store': 'manual', 'transactionId': identifier, 'receiptSha256': receipt_sha,
                       'directoryIdentity': dir_identity, 'receiptIdentity': receipt_info.st_ino}
        def clear_scratches():
            for child in scratches:
                child.unlink(); sync_parent(child)
        if marker_present:
            try:
                existing_sha, existing_value = manual_pair_attestation(
                    directory, identifier, receipt, receipt_sha, receipt_info.st_ino, dir_identity[1],
                    with_value=True, expected_nlink=2 if linked_scratches == 1 else 1)
            except RetentionHold as hold:
                raise SelectionRefused(str(hold)) from None
            existing_plan_sha = retirement_digest(existing_value)
            if not apply:
                if scratches:
                    return dict(result, status='ready', receiptSha256=receipt_sha, planSha256=existing_plan_sha, attestation=existing_value)
                return dict(result, status='attested', receiptSha256=receipt_sha, planSha256=existing_plan_sha, attestationSha256=existing_sha)
            if plan_sha256 != existing_plan_sha: raise SelectionRefused('plan-changed')
            if scratches:
                clear_scratches()
                existing_sha = manual_pair_attestation(directory, identifier, receipt, receipt_sha, receipt_info.st_ino, dir_identity[1])
            return dict(result, status='attested', receiptSha256=receipt_sha, planSha256=existing_plan_sha, attestationSha256=existing_sha)
        plan_sha = retirement_digest(attestation)
        if not apply:
            return dict(result, status='ready', receiptSha256=receipt_sha, planSha256=plan_sha, attestation=attestation)
        if plan_sha256 != plan_sha: raise SelectionRefused('plan-changed')
        clear_scratches()
        durable(marker, attestation, True)
        written_sha = manual_pair_attestation(directory, identifier, receipt, receipt_sha, receipt_info.st_ino, dir_identity[1])
        return dict(result, status='attested', receiptSha256=receipt_sha, planSha256=plan_sha, attestationSha256=written_sha)
    except SelectionRefused as error:
        return dict(result, status='refused', reason=error.reason)
    except (OSError, RuntimeError, ValueError, KeyError, TypeError) as error:
        return dict(result, status='refused', reason=str(error) or type(error).__name__)

def retention_candidates(records, keep, bundles):
    # A receipt keeps its directory until its external bundle is retired first,
    # so the bundle is never orphaned by removing the receipt that binds it.
    pending = {value['transactionId'] for value in bundles}
    return [value for value in records if value['transactionId'] not in keep and value['transactionId'] not in pending]

def retention_effects(plan):
    # Every field an effect depends on; the sizes of copies this cleanup leaves alone are information only.
    return {key: value for key, value in plan.items() if key != 'uncovered'}

def retention_core(plan):
    return {key: value for key, value in plan.items() if key not in RETENTION_DERIVED}

def retention_overlaps(left, right):
    return left == right or left.startswith(right + os.sep) or right.startswith(left + os.sep)

INSTALL_BINDING = ('home', 'databasePath', 'profile', 'environmentId', 'generation', 'transactionId')

def install_binding(manifest):
    return tuple(manifest.get(key) for key in INSTALL_BINDING) if isinstance(manifest, dict) else None

def finished_install(record):
    # Manual receipts and automatic journals name their settled phase differently.
    value, phase = (record['receipt'], 'launched') if 'receipt' in record else (record['journal.json'], 'resumed')
    return value.get('phase') == phase and value.get('recoveryReserveCleanup') != 'held'

ATTEMPT_RECORD = {'protocol', 'transactionId', 'stagedHandle', 'selectionPath', 'selectionSha256', 'expected'}

def spent_attempt(active, path, value):
    # The exact released attempt record under its own name, for another installed version,
    # whose staged selection is gone: nothing can act on it again.
    if set(value) != ATTEMPT_RECORD or type(value['protocol']) is not int or value['protocol'] != PROTOCOL or not isinstance(value['expected'], dict): return False
    if not all(database_hex(value[key]) for key in ('transactionId', 'stagedHandle', 'selectionSha256')) or not isinstance(value['selectionPath'], str): return False
    selection, current = pathlib.Path(value['selectionPath']), install_binding(active)
    return (selection.parent == manifest_path.parent / 'jones-updates' / 'staging' and not database_present(selection)
            and path.name == hashlib.sha256((value['selectionPath'] + '\n' + value['selectionSha256']).encode()).hexdigest() + '.json'
            and install_binding(value['expected'])[:4] == current[:4] and install_binding(value['expected']) != current)

def replaced_binding(record):
    value = record['receipt'].get('originalManifest', 'null') if 'receipt' in record else record['intent.json']['expected']
    return install_binding(json.loads(value) if isinstance(value, str) else value)

def database_copy_bytes(active, store, identifier):
    # The record, binding and inventory checks that restore and retirement repeat; contents are not read.
    pair, value, snap = database_pair_metadata(active, store, identifier)
    names = {'state.sqlite' + suffix for suffix in DATABASE_SUFFIXES if value['files'][suffix]}
    if 'state.sqlite' not in names or {child.name for child in pair.iterdir()} != names | {item['name'] for item in snap['preserved']} | {'pair.json'}:
        raise SelectionRefused('pair-inventory-changed')
    targets = [database_file(pair / name) for name in sorted(names)]
    database_live_exclusion(active, pair, targets)
    return sum(target['bytes'] for target in targets)

def set_aside_files(active, directory, journal):
    # The files a rolled-back update recorded that are still exactly there; None when anything differs.
    mark = journal.get('setAside')
    if journal.get('phase') != 'rolled-back' or not isinstance(mark, dict) or mark.get('directory') not in ('advanced-state', 'previous-pair'): return None
    payload = directory / mark['directory']
    base = 'state.sqlite' if mark['directory'] == 'previous-pair' else pathlib.Path(active['databasePath']).name
    try:
        retention_inode(payload, directory)
        recorded = {item['name']: item for item in mark['files']}
        if not recorded or set(recorded) - {base + suffix for suffix in DATABASE_SUFFIXES}: return None
        present = [database_file(payload / name) for name in sorted(recorded) if database_present(payload / name)]
        if any({key: item[key] for key in SET_ASIDE_FILE} != recorded[item['name']] for item in present): return None
        database_live_exclusion(active, payload, present)
    except (OSError, RuntimeError, ValueError, KeyError, TypeError, SelectionRefused): return None
    return present

def uncovered_copies(records, offered):
    # Sizes only: state set aside by rolled-back updates that this cleanup leaves alone.
    copies, total = 0, 0
    folders = [manifest_path.parent / 'jones-updates' / 'transactions' / identifier / 'advanced-state'
               for identifier in records if not identifier.startswith('manual-') and identifier not in offered]
    pending, seen = [(manifest_path.parent / 'jones-update-recoveries', 0)] + [(path, 8) for path in folders], 0
    while pending:
        directory, depth = pending.pop()
        try: names = list(os.scandir(directory))
        except OSError: continue
        for entry in names:
            seen += 1
            if seen > 20000: return {'copies': copies, 'bytes': total}
            try:
                if entry.is_dir(follow_symlinks=False):
                    if depth < 8: pending.append((pathlib.Path(entry.path), depth + 1))
                elif entry.is_file(follow_symlinks=False) and entry.name.endswith(tuple('.sqlite' + suffix for suffix in DATABASE_SUFFIXES)):
                    copies += entry.name.endswith('.sqlite')
                    total += entry.stat(follow_symlinks=False).st_size
            except OSError: continue
    return {'copies': copies, 'bytes': total}

def superseded_database_copies(active, records, anchor, settled_at, pins, resuming=()):
    # Keep only the newest: once the running install's own copy is proved on disk, every
    # strictly older finished install's copy is offered. Anything unproved or pinned stays.
    result = {'databaseCandidates': [], 'databaseBytes': 0, 'preservedDatabases': [], 'keptBytes': 0, 'setAsideCandidates': []}
    def inspect(identifier):
        store, key = 'manual' if identifier.startswith('manual-') else 'warm', identifier.removeprefix('manual-')
        try: return store + ':' + key, database_copy_bytes(active, store, key)
        except (OSError, RuntimeError, ValueError, KeyError, TypeError, SelectionRefused): return store + ':' + key, None
    if anchor not in records or not finished_install(records[anchor]): return result
    name, size = inspect(anchor)
    if size is None:
        result['preservedDatabases'].append({'snapshot': name, 'reason': 'running-version-copy-unproved'})
        return result
    result['keptBytes'] = size
    for identifier in sorted(records, key=lambda name: (settled_at[name], name)):
        if identifier == anchor or settled_at[identifier] >= settled_at[anchor]: continue
        if not finished_install(records[identifier]):
            # A failed version's state goes only after a later install finished, and only files its rollback named.
            directory = database_directory('warm', identifier) if not identifier.startswith('manual-') else None
            files = set_aside_files(active, directory, records[identifier]['journal.json']) if directory and identifier not in pins else None
            if files: result['setAsideCandidates'].append({'transactionId': identifier, 'identity': retention_identity(directory)[1],
                                                           'files': [item['name'] for item in files], 'bytes': sum(item['bytes'] for item in files)})
            continue
        name, size = inspect(identifier)
        pair = database_directory(*name.split(':')) / 'previous-pair'
        if name in resuming and identifier not in pins:
            result['databaseCandidates'].append(name)
            continue
        # A retired copy, or one a rollback already moved back, leaves nothing to offer.
        if not any(database_present(pair / ('state.sqlite' + suffix)) for suffix in DATABASE_SUFFIXES): continue
        reason = 'pinned' if identifier in pins else 'unproved' if size is None else None
        if reason is not None: result['preservedDatabases'].append({'snapshot': name, 'reason': reason})
        else:
            result['databaseCandidates'].append(name)
            result['databaseBytes'] += size
    return result

def retention_mode(active):
    settings_path = pathlib.Path(active['home']) / 'userdata' / 'settings.json'
    mode, settings_sha = 'propose', None
    if database_present(settings_path):
        settings, raw, _ = bounded_native_json(settings_path)
        mode = settings.get('storageCleanup', {}).get('installRetention', 'propose')
        settings_sha = hashlib.sha256(raw).hexdigest()
    if mode not in ('propose', 'retire'): raise RuntimeError('Unknown install retention setting; preserved.')
    return mode, settings_sha

def install_retention_plan(in_progress=None, retiring=None, resuming=None):
    require_retention_exclusion()
    # The plan of an interrupted database retirement owns the state of its own copies.
    resuming = database_retirement_pending(resuming)
    active, manifest_raw, manifest_info = bounded_native_json(manifest_path)
    if active.get('protocol') != PROTOCOL or active.get('owner') != 'desktop' or pathlib.Path(active['home']) / 'runtime' / 'jones-active-install.json' != manifest_path:
        raise RuntimeError('Unknown manual retention binding; preserved.')
    if database_present(manifest_path.parent / 'jones-maintenance'):
        raise RuntimeError('Cold maintenance recovery is outside manual retention; preserved.')
    mode, settings_sha = retention_mode(active)
    root = manifest_path.parent / 'jones-manual-installs'
    records, snapshots, roots, failed = {}, [], set(), []
    pairless, attested_pairless, held_attestations, launched_at, holds = set(), set(), set(), {}, []
    if database_present(root):
        root_identity = retention_inode(root, root.parent)
        entries = sorted(root.iterdir())
        if len(entries) > 1000: raise RuntimeError('Manual retention inventory exceeds its bound.')
        for directory in entries:
            identifier = directory.name
            if len(identifier) != 64 or any(c not in '0123456789abcdef' for c in identifier):
                raise RuntimeError('Unknown manual recovery entry; retention held.')
            identity = retention_inode(directory, root)
            if set(child.name for child in directory.iterdir() if not (child.name.startswith(MANUAL_EVIDENCE) and database_present(directory / MANUAL_ABORT))) - {'receipt.json', 'previous-pair', 'recovery-reserve.bin', 'recovery-journal-reserve.bin', 'manual-install.log', MANUAL_ABORT, MANUAL_BUNDLE_RETIREMENT, MANUAL_PAIR_ATTESTATION}:
                raise RuntimeError('Unknown manual recovery payload; retention held.')
            receipt_path = directory / 'receipt.json'
            try:
                receipt, raw, receipt_info = bounded_native_json(receipt_path)
            except FileNotFoundError:
                # A stopped removal of this exact directory kept the receipt in its own intent.
                stopped = in_progress[1]['candidate'] if in_progress is not None and 'receipt' in in_progress[1] else {}
                if (stopped.get('transactionId'), stopped.get('identity')) == (identifier, identity): continue
                # No receipt means effects and dependencies cannot be determined.
                raise RuntimeError('Unfinished manual receipt; retention held.')
            if receipt.get('protocol') != 1 or receipt.get('operation') != 'manual-install' or receipt.get('transactionId') != identifier:
                raise RuntimeError('Unknown manual receipt; retention held.')
            receipt_sha = hashlib.sha256(raw).hexdigest()
            pair_attestation_sha = None
            try:
                pair_attestation_sha = manual_pair_attestation(directory, identifier, receipt, receipt_sha, receipt_info.st_ino, identity)
            except RetentionHold as error:
                holds.append(error)
                roots.add('manual-' + identifier)
                held_attestations.add('manual-' + identifier)
            if pair_attestation_sha is not None:
                attested_pairless.add('manual-' + identifier)
            pair, pair_digest, pair_identity, database_marker_sha = None, None, None, None
            pair_path = directory / 'previous-pair' / 'pair.json'
            if database_present(pair_path):
                pair_inode = retention_identity(pair_path.parent)[1]
                pair, pair_raw, pair_info = bounded_native_json(pair_path)
                pair_digest = hashlib.sha256(pair_raw).hexdigest()
                pair_identity = [pair_inode, pair_info.st_ino]
                marker_state = None if 'manual:' + identifier in resuming else retention_marker(pair_path.parent, 'manual', identifier, pair_raw, holds)
                if marker_state == 'retired': database_marker_sha = digest(pair_path.parent / DATABASE_RETIREMENT_MARKER)
                if marker_state == 'held': roots.add('manual-' + identifier)
                if pair.get('stateScope') != 'database-settings' or pair.get('expected') != json.loads(receipt.get('originalManifest', 'null')):
                    raise RuntimeError('Manual recovery pair no longer binds its receipt; preserved.')
            else:
                if database_present(pair_path.parent):
                    retention_identity(pair_path.parent)
                    if any(child.name.startswith(DATABASE_QUARANTINE_PREFIXES) for child in pair_path.parent.iterdir()):
                        raise RetentionHold('target-quarantine-unknown', pair_path.parent, 'targets.quarantine')
                # Decided after the closure: only a superseded receipt (or one with explicit operator attestation) may lack its pair.
                if receipt.get('phase') == 'launched': pairless.add('manual-' + identifier)
            bundle_marker_sha = manual_bundle_retirement(directory, identifier, receipt)
            record_snapshot = {'transactionId': identifier, 'identity': identity, 'receiptIdentity': receipt_info.st_ino,
                               'receiptSha256': receipt_sha, 'receiptMtimeNs': receipt_info.st_mtime_ns,
                               'pairIdentity': pair_identity, 'pairSha256': pair_digest, 'databaseMarkerSha256': database_marker_sha,
                               'bundleRetirementSha256': bundle_marker_sha}
            if pair_attestation_sha is not None: record_snapshot['pairAttestationSha256'] = pair_attestation_sha
            snapshots.append(record_snapshot)
            records['manual-' + identifier] = {'receipt': receipt, 'pair': pair}
            launched_at['manual-' + identifier] = receipt_info.st_mtime_ns
            if receipt.get('phase') != 'launched' or receipt.get('recoveryReserveCleanup') == 'held': roots.add('manual-' + identifier)
            if receipt.get('phase') in ('held', 'failed'):
                failed.append((receipt_path.stat().st_mtime_ns, identifier))
        roots.update('manual-' + identifier for _, identifier in sorted(failed, reverse=True)[:3])
    else: root_identity = None
    # Both the app and state preimages are reached through the entire receipt,
    # not merely the directory whose name happens to contain "previous".
    transactions, warm_records, warm_snapshot = warm_retention_inventory(retiring, holds, resuming)
    records.update(warm_records)
    # Resumed activation can still hold recovery material for reconciliation.
    # Root the transaction so both retention consumers preserve its dependencies.
    roots.update(identifier for identifier, record in warm_records.items()
                 if record['journal.json'].get('recoveryReserveCleanup') == 'held')
    unresolved = set(roots)
    stores = ((root, 'manual-'), (transactions, ''))
    payloads = [(value[field], identifier) for identifier, record in records.items()
                for value in (record['receipt'] if identifier.startswith('manual-') else record['journal.json'],)
                for field in ('incomingBundle', 'previousBundle') if isinstance(value.get(field), str)]
    roots.update(retention_references(active, records, stores, payloads))
    # Database copies have their own pins: unresolved installs with what they replaced (unless
    # aborted before the swap), the saved preimage and selections for a version not yet replaced.
    copy_pins = set(unresolved)
    for identifier in unresolved:
        if identifier.startswith('manual-') and database_present(root / identifier.removeprefix('manual-') / MANUAL_ABORT): continue
        copy_pins.update(retention_references(records[identifier], records, stores, payloads))
    replaced = {replaced_binding(record) for record in records.values() if finished_install(record)} - {None, install_binding(active)}
    superseded_manifest = manifest_path.with_name(manifest_path.name + '.superseded')
    bindings, protected_apps, preimage = [], [active.get('appPath')], None
    if database_present(superseded_manifest):
        value, raw, info = bounded_native_json(superseded_manifest)
        references = retention_references(value, records, stores, payloads)
        roots.update(references)
        preimage = (references, install_binding(value) in replaced, info.st_mtime_ns)
        bindings.append(hashlib.sha256(raw).hexdigest())
        protected_apps.append(value.get('appPath'))
    absent = []
    def noting(reason, path, at): return lambda target: absent.append((reason(target), path, at))
    for name in ('staging', 'attempt-selections'):
        reference_root = manifest_path.parent / 'jones-updates' / name
        if not database_present(reference_root): continue
        retention_identity(reference_root)
        entries = sorted(reference_root.iterdir())
        if len(entries) > 1000: raise RuntimeError('Native reference inventory exceeds its bound.')
        for path in entries:
            value, raw, info = bounded_native_json(path)
            bindings.append([str(path), hashlib.sha256(raw).hexdigest()])
            missing = None
            if name == 'attempt-selections':
                missing = noting(lambda target, stem=path.stem: f'stale-attempt-selection:{stem}->missing:{target}', path,
                                 info.st_mtime_ns if spent_attempt(active, path, value) else None)
            references = retention_references(value, records, stores, payloads, missing)
            roots.update(references)
            # Finished updates leave their selection and attempt records behind for good.
            if install_binding(value.get('active' if name == 'staging' else 'expected')) not in replaced: copy_pins.update(references)
    audit = manifest_path.parent / 'jones-install-retention'
    if database_present(audit):
        retention_identity(audit)
        entries = sorted(audit.iterdir())
        if len(entries) > 1000: raise RuntimeError('Retention reconciliation inventory exceeds its bound.')
        for path in entries:
            if durable_scratch(path): continue
            value, raw, _ = bounded_native_json(path)
            if in_progress is not None and (path, value) == in_progress: continue
            if value.get('protocol') != 1 or value.get('status') not in ('intent', 'held', 'removed'):
                raise RuntimeError('Unknown retention effect; reconciliation required.')
            identifier = value.get('candidate', {}).get('transactionId')
            if value['status'] != 'removed':
                # Only resume_install_retention may finish one, and never a removal that failed.
                raise RuntimeError('Interrupted retention effect; reconciliation required: ' + str(identifier))
    settled_at = dict(launched_at, **{identifier: (transactions / identifier / 'journal.json').stat().st_mtime_ns for identifier in warm_records})
    def install_references(identifier):
        # A finished install can outlive the one it replaced; the names it still needs are judged below.
        store, key = (root, identifier.removeprefix('manual-')) if identifier.startswith('manual-') else (transactions, identifier)
        return retention_references(records[identifier], records, stores, payloads, noting(
            lambda target: 'Missing ' + ('manual' if target.startswith('manual-') else 'warm') + ' recovery generation; preserved.',
            store / key, settled_at[identifier] if finished_install(records[identifier]) else None))
    def closure(seeds):
        keep, pending = set(seeds), list(seeds)
        while pending:
            identifier = pending.pop()
            for dependency in install_references(identifier):
                if dependency not in keep:
                    keep.add(dependency); pending.append(dependency)
        return keep
    # Every retained warm transaction can consume manual recovery material.
    manual_keep = {identifier for identifier in closure(roots | set(warm_records)) if identifier.startswith('manual-')}
    warm_keep = sorted(identifier for identifier in closure(roots | manual_keep) if not identifier.startswith('manual-'))
    keep = sorted(identifier.removeprefix('manual-') for identifier in manual_keep)
    # Recovery material (pair state and previous bundle) stays for every direct pin:
    # the active install's own record, unresolved receipts, selections, the
    # superseded manifest and one hop from every retained warm transaction.
    material = set(roots)
    for identifier, record in warm_records.items():
        material.add(identifier)
        material.update(install_references(identifier))
    # Startup retires warm payloads without the Retire setting, so a gap in the lineage protects them all.
    if absent: warm_keep = sorted(warm_records)
    anchor, anchor_at = active.get('transactionId'), None
    if isinstance(anchor, str) and anchor in records and finished_install(records[anchor]):
        if anchor.startswith('manual-'):
            if records[anchor]['pair'] is not None: anchor_at = launched_at[anchor]
        elif records[anchor]['journal.json'].get('phase') == 'resumed' and 'previous-pair/pair.json' in records[anchor]:
            anchor_at = settled_at[anchor]
    # A name found in no store is finished history only where every record that still uses it is
    # settled and strictly older than the proved running install. Anything else keeps every copy.
    # The saved preimage pins its copy until a later install finished over the version it names.
    if preimage is not None and not (preimage[1] and anchor_at is not None and preimage[2] < anchor_at): copy_pins.update(preimage[0])
    for reason, path, at in dict.fromkeys(absent):
        if anchor_at is None or at is None or at >= anchor_at: holds.append(RetentionHold(reason, path, 'transactionId'))
    def superseded(identifier):
        # Strictly older than the intact newest rollback pair and never pinned.
        receipt = records[identifier]['receipt']
        return (anchor_at is not None and identifier != anchor and identifier not in material and receipt.get('phase') == 'launched'
                and receipt.get('recoveryReserveCleanup') != 'held' and launched_at[identifier] < anchor_at)
    for identifier in sorted(pairless):
        if identifier in attested_pairless:
            key = identifier.removeprefix('manual-')
            if identifier == anchor or active.get('transactionId') in (identifier, key) or active.get('generation') in (identifier, key):
                raise RuntimeError('Completed manual receipt ' + identifier + ' lacks its recovery pair. Recovery material preserved.')
            continue
        if identifier in held_attestations: continue
        if not superseded(identifier):
            raise RuntimeError('Completed manual receipt ' + identifier + ' lacks its recovery pair. Recovery material preserved.')
    retired_bundle = {'manual-' + value['transactionId']: value['bundleRetirementSha256'] for value in snapshots}
    claims, protected = {}, [value for value in protected_apps if isinstance(value, str)]
    for identifier, record in records.items():
        value = record['receipt'] if identifier.startswith('manual-') else record['journal.json']
        for field in ('incomingBundle', 'previousBundle'):
            if not isinstance(value.get(field), str): continue
            if field == 'previousBundle' and identifier.startswith('manual-') and superseded(identifier):
                if retired_bundle[identifier] is None: claims.setdefault(value[field], []).append(identifier)
            else: protected.append(value[field])
    app_path = active.get('appPath')
    receipt_digests = {'manual-' + value['transactionId']: value['receiptSha256'] for value in snapshots}
    bundle_candidates, preserved = [], []
    for path_text, owners in sorted(claims.items()):
        identifier = owners[0]
        try: expected = json.loads(records[identifier]['receipt'].get('originalManifest', 'null'))
        except ValueError: expected = None
        path = pathlib.Path(path_text)
        reason, identity, inventory, wrapper_identity = None, None, None, None
        if len(owners) != 1: reason = 'shared-previous-bundle'
        elif not isinstance(app_path, str) or not isinstance(expected, dict) or expected.get('appPath') != app_path:
            reason = 'unbound-previous-bundle'
        else:
            try:
                recorded_previous_bundle(expected, {'previousBundle': path_text})
            except (KeyError, RuntimeError): reason = 'unbound-previous-bundle'
        try:
            if reason is None: wrapper_identity = rollback_wrapper_identity(path)
            if not rollback_path_exists(path): continue
            exclusion_path = str(path.parent) if wrapper_identity is not None else path_text
            if reason is None and any(retention_overlaps(exclusion_path, value) for value in protected):
                reason = 'protected-previous-bundle'
            if reason is None:
                if wrapper_identity is not None and {child.name for child in path.parent.iterdir()} != {path.name}:
                    raise RuntimeError('Unexpected rollback directory contents; preserved.')
                identity = retention_identity(path)
                if identity[0] != path.parent.stat().st_dev:
                    raise RuntimeError('Rollback bundle is on a different volume; preserved.')
                inventory = retention_bundle_inventory(path, identity)
        except (OSError, RuntimeError): reason = 'unknown-previous-bundle'
        if reason is not None:
            preserved.append({'transactionId': identifier.removeprefix('manual-'), 'path': path_text, 'reason': reason})
            continue
        candidate = {'transactionId': identifier.removeprefix('manual-'), 'path': path_text, 'identity': identity[1],
                     'bytes': inventory['bytes'], 'entries': inventory['entries'], 'receiptSha256': receipt_digests[identifier]}
        if wrapper_identity is not None: candidate['wrapperIdentity'] = wrapper_identity[1]
        bundle_candidates.append(candidate)
    # A receipt outside the closure is removed whole, together with its copy.
    copies = superseded_database_copies(active, {identifier: record for identifier, record in records.items()
                                                 if identifier in manual_keep or identifier in warm_records}, anchor, settled_at, copy_pins, resuming)
    # Its copy follows the same rule as every other: proved, and strictly older than a proved running install.
    stopped = in_progress[1] if in_progress is not None and 'receipt' in in_progress[1] else None
    def proved_copy(key):
        # A stopped removal of this receipt proved its copy before the first file went.
        if stopped is not None and stopped['candidate']['transactionId'] == key: return True
        try: return bool(database_copy_bytes(active, 'manual', key))
        except (OSError, RuntimeError, ValueError, KeyError, TypeError, SelectionRefused): return False
    for identifier in launched_at:
        pair = root / identifier.removeprefix('manual-') / 'previous-pair'
        if identifier not in manual_keep and identifier in attested_pairless and (anchor_at is None or settled_at[identifier] >= anchor_at):
            manual_keep.add(identifier)
        elif (identifier not in manual_keep and database_present(pair) and any(child.name.startswith('state.sqlite') for child in pair.iterdir())
                and not (copies['keptBytes'] and settled_at[identifier] < settled_at[anchor] and proved_copy(identifier.removeprefix('manual-')))):
            manual_keep.add(identifier)
    keep = sorted(identifier.removeprefix('manual-') for identifier in manual_keep)
    if holds:
        total = sum(candidate['bytes'] for candidate in bundle_candidates + copies['setAsideCandidates']) + copies['databaseBytes']
        holds[0].details.update(reclaimableBytes=total, issues=[dict(item.details, reason=str(item)) for item in holds])
        raise holds[0]
    snapshot = {'manifestSha256': hashlib.sha256(manifest_raw).hexdigest(), 'manifestIdentity': manifest_info.st_ino,
                'settingsSha256': settings_sha, 'rootIdentity': root_identity,
                'records': snapshots, 'bindings': bindings, 'warmRecords': warm_snapshot, 'warmKeep': warm_keep, 'keep': keep}
    return {'protocol': 1, 'operation': 'install-retention', 'mode': mode,
            'execution': 'exact-plan-approval-required' if mode == 'retire' else 'proposal-only',
            'snapshot': snapshot, 'closureGeneration': retirement_digest(snapshot),
            'keep': sorted(keep), 'candidates': retention_candidates(snapshots, keep, bundle_candidates + preserved),
            'rollbackAnchor': anchor if anchor_at is not None else None,
            'bundleCandidates': bundle_candidates, 'preservedBundles': preserved, **copies,
            'uncovered': uncovered_copies(records, {value['transactionId'] for value in copies['setAsideCandidates']}),
            'externalBundles': 'superseded-manual-previous-bundles'}

def require_retention_exclusion():
    if not globals().get('retention_exclusion_held', False):
        raise RuntimeError('Retention requires the install admission and startup recovery exclusion.')
    held = os.fstat(retention_exclusion_descriptor)
    current = manifest_path.with_name('jones-activation.lock').lstat()
    if not stat.S_ISREG(current.st_mode) or current.st_uid != os.getuid() or (held.st_dev, held.st_ino) != (current.st_dev, current.st_ino):
        raise RuntimeError('Install/recovery exclusion identity changed; retention held.')

def remove_retention_tree(path, identity, links=False):
    # Descriptor-relative traversal never follows a substituted directory or link.
    # An unswapped app copy may contain bundle links; they are unlinked, never followed.
    if retention_identity(path) != identity: raise RuntimeError('Retention candidate identity changed.')
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(descriptor)
        if [info.st_dev, info.st_ino] != identity: raise RuntimeError('Retention candidate replaced.')
        def remove_children(parent, device, depth=0):
            if depth > 32: raise RuntimeError('Retention tree depth exceeds its bound.')
            names = os.listdir(parent)
            if len(names) > 10000: raise RuntimeError('Retention tree exceeds its bound.')
            for name in names:
                before = os.stat(name, dir_fd=parent, follow_symlinks=False)
                if before.st_dev != device or before.st_uid != os.getuid(): raise RuntimeError('Retention payload ownership changed.')
                if stat.S_ISDIR(before.st_mode):
                    child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
                    try:
                        current = os.fstat(child)
                        if (current.st_dev, current.st_ino) != (before.st_dev, before.st_ino): raise RuntimeError('Retention payload replaced.')
                        remove_children(child, device, depth + 1)
                    finally: os.close(child)
                    current = os.stat(name, dir_fd=parent, follow_symlinks=False)
                    if (current.st_dev, current.st_ino) != (before.st_dev, before.st_ino): raise RuntimeError('Retention directory replaced.')
                    os.rmdir(name, dir_fd=parent)
                elif (stat.S_ISREG(before.st_mode) and before.st_nlink == 1) or (links and stat.S_ISLNK(before.st_mode)):
                    os.unlink(name, dir_fd=parent)
                else: raise RuntimeError('Retention link or special payload held.')
            os.fsync(parent)
        remove_children(descriptor, info.st_dev)
        if retention_identity(path) != identity: raise RuntimeError('Retention candidate replaced before final removal.')
        path.rmdir()
        sync_parent(path)
    finally: os.close(descriptor)

def retention_after_bundle(plan, candidate, marker_sha):
    records = [dict(value, bundleRetirementSha256=marker_sha) if value['transactionId'] == candidate['transactionId'] else value
               for value in plan['snapshot']['records']]
    snapshot = dict(plan['snapshot'], records=records)
    bundles = [value for value in plan['bundleCandidates'] if value != candidate]
    return dict(plan, snapshot=snapshot, closureGeneration=retirement_digest(snapshot), bundleCandidates=bundles,
                candidates=retention_candidates(records, plan['keep'], bundles + plan['preservedBundles']))

def finish_bundle_removal(directory, candidate, closure):
    path = pathlib.Path(candidate['path'])
    # Ordered so that a stop at any point leaves the next step provable from the same intent.
    if rollback_path_exists(path): remove_retention_tree(path, [path.parent.stat().st_dev, candidate['identity']], links=True)
    if 'wrapperIdentity' in candidate and rollback_path_exists(path.parent): remove_rollback_wrapper(path, [path.parent.parent.stat().st_dev, candidate['wrapperIdentity']])
    # The receipt stays as lineage; this marker records what was reclaimed.
    sidecar = directory / MANUAL_BUNDLE_RETIREMENT
    if not database_present(sidecar):
        durable(sidecar, {'protocol': 1, 'operation': 'install-retention', 'effect': 'previous-bundle-retired',
                          'transactionId': candidate['transactionId'], 'path': candidate['path'], 'identity': candidate['identity'],
                          'bytes': candidate['bytes'], 'receiptSha256': candidate['receiptSha256'], 'closureGeneration': closure}, True)
    return digest(sidecar)

def remove_set_aside(active, candidate):
    directory = database_directory('warm', candidate['transactionId'])
    journal, _ = database_read(directory / 'journal.json')
    files = set_aside_files(active, directory, journal)
    if files is None or retention_identity(directory)[1] != candidate['identity'] or {item['name'] for item in files} - set(candidate['files']):
        raise RuntimeError('Set-aside state changed immediately before removal.')
    payload = directory / journal['setAside']['directory']
    for item in files: database_unlink(payload, retention_identity(payload), item, manual_abort=True)

def settle_retention_scratch():
    # A writer stopped while publishing leaves its scratch, alone or still linked to the record.
    audit, manual = manifest_path.parent / 'jones-install-retention', manifest_path.parent / 'jones-manual-installs'
    folders = [audit] if database_present(audit) else []
    if database_present(manual): folders += [path for path in sorted(manual.iterdir()) if stat.S_ISDIR(path.lstat().st_mode)]
    for folder in folders:
        folder_device = retention_identity(folder)[0]
        for path in sorted(folder.iterdir()):
            if not durable_scratch(path) or (folder != audit and path.name.rpartition('.')[0] not in (MANUAL_BUNDLE_RETIREMENT, MANUAL_PAIR_ATTESTATION)): continue
            if not valid_manual_scratch(path, folder_device): raise RuntimeError('Unknown retention scratch; preserved.')
            path.unlink(); sync_parent(path)

def resume_install_retention():
    # Finish exactly the removal a stopped process had already published, under a fresh plan and
    # only while Retire still stands. A removal that failed is never repeated.
    require_retention_exclusion()
    active, _ = database_read(manifest_path)
    if retention_mode(active)[0] == 'retire': settle_retention_scratch()
    audit, resumed, total = manifest_path.parent / 'jones-install-retention', [], 0
    for marker in sorted(audit.iterdir()) if database_present(audit) else []:
        if durable_scratch(marker): continue
        intent, _ = database_read(marker)
        if intent.get('status') != 'intent': continue
        candidate, effect = intent['candidate'], intent.get('effect')
        current = install_retention_plan((marker, intent))
        if current['mode'] != 'retire': raise RuntimeError('Propose mode cannot finish an interrupted cleanup.')
        offered = current[{None: 'candidates', 'previous-bundle': 'bundleCandidates', 'set-aside': 'setAsideCandidates'}[effect]]
        still = any((value['transactionId'], value['identity']) == (candidate['transactionId'], candidate['identity']) for value in offered)
        directory = database_directory('warm' if effect == 'set-aside' else 'manual', candidate['transactionId'])
        gone = (not rollback_path_exists(pathlib.Path(candidate['path'])) if effect == 'previous-bundle'
                else set_aside_files(active, directory, database_read(directory / 'journal.json')[0]) == [] if effect == 'set-aside'
                else not database_present(directory / 'receipt.json'))
        if not still and not gone: raise RuntimeError('Interrupted retention effect no longer matches the running install; preserved.')
        if effect == 'previous-bundle': finish_bundle_removal(directory, candidate, intent['closureGeneration'])
        elif effect == 'set-aside': remove_set_aside(active, candidate)
        elif database_present(directory): remove_retention_tree(directory, [directory.parent.stat().st_dev, candidate['identity']])
        durable(marker, dict(intent, status='removed'))
        resumed.append(marker.stem)
    for key, record in database_records()[1].items():
        if record['status'] != 'intent': continue
        current = install_retention_plan(resuming=key)
        if current['mode'] != 'retire': raise RuntimeError('Propose mode cannot finish an interrupted cleanup.')
        snapshots = [snap['store'] + ':' + snap['transactionId'] for snap in record['plan']['snapshots']]
        if set(snapshots) - set(current['databaseCandidates']): raise RuntimeError('Interrupted database cleanup no longer matches the running install; preserved.')
        result = database_retirement_command(True, snapshots, key, standing=True)
        if result['status'] != 'retired': raise RuntimeError('Interrupted database cleanup could not finish: ' + result['reason'])
        resumed.extend(snapshots); total += result['logicalBytes']
    return {'protocol': 1, 'operation': 'install-retention', 'status': 'resumed', 'effects': resumed, 'databaseBytes': total}

def replanned_retention():
    # The app stays in use while a removal runs, so saved settings or a download can change the plan.
    # The finished removal stands; the next pass plans afresh instead of following a stale plan.
    try: return install_retention_plan()
    except (OSError, RuntimeError, ValueError, KeyError, TypeError, SelectionRefused): return None

@contextlib.contextmanager
def before_removal(marker):
    # Nothing is gone yet: a refusal withdraws the intent, so there is no effect left to reconcile.
    try: yield
    except Exception:
        marker.unlink(); sync_parent(marker)
        raise

def apply_install_retention(plan):
    require_retention_exclusion()
    if plan.get('mode') != 'retire': raise RuntimeError('Propose mode cannot remove install material.')
    # Every candidate gets its own fresh closure/identity comparison. Publication
    # of an intent precedes effects; a failed removal holds instead of replaying it.
    expected = plan
    removed, bundles, reclaimed, set_aside_removed, set_aside_bytes = [], [], 0, [], 0
    def outcome():
        return {'protocol': 1, 'operation': 'install-retention', 'status': 'removed', 'transactions': removed, 'bundles': bundles,
                'reclaimedBundleBytes': reclaimed, **({'setAside': set_aside_removed, 'reclaimedSetAsideBytes': set_aside_bytes} if set_aside_removed else {})}
    audit = manifest_path.parent / 'jones-install-retention'
    manual = manifest_path.parent / 'jones-manual-installs'
    # Superseded external bundles go first, while their receipts still bind them.
    for candidate in plan.get('bundleCandidates', []):
        current = install_retention_plan()
        if retention_effects(current) != retention_effects(expected) or candidate not in current['bundleCandidates']:
            raise RuntimeError('Retention closure generation or bundle candidate changed.')
        audit.mkdir(mode=0o700, exist_ok=True)
        retention_identity(audit)
        marker = audit / (candidate['transactionId'] + '.previous-bundle.json')
        directory = manual / candidate['transactionId']
        _, receipt_raw, _ = bounded_native_json(directory / 'receipt.json')
        if hashlib.sha256(receipt_raw).hexdigest() != candidate['receiptSha256']:
            raise RuntimeError('Retention receipt changed before intent publication.')
        intent = {'protocol': 1, 'status': 'intent', 'effect': 'previous-bundle', 'candidate': candidate, 'closureGeneration': current['closureGeneration']}
        durable(marker, intent, True)
        with before_removal(marker):
            if retention_effects(install_retention_plan((marker, intent))) != retention_effects(current):
                raise RuntimeError('Retention closure changed immediately before bundle removal.')
            path = pathlib.Path(candidate['path'])
            identity = [path.parent.stat().st_dev, candidate['identity']]
            if retention_bundle_inventory(path, identity) != {'bytes': candidate['bytes'], 'entries': candidate['entries']}:
                raise RuntimeError('Superseded bundle changed immediately before removal.')
        try:
            sidecar_sha = finish_bundle_removal(directory, candidate, current['closureGeneration'])
            durable(marker, dict(intent, status='removed'))
        except Exception:
            durable(marker, dict(intent, status='held'))
            raise
        bundles.append(candidate['transactionId'])
        reclaimed += candidate['bytes']
        expected = retention_after_bundle(expected, candidate, sidecar_sha)
        fresh = replanned_retention()
        if fresh is None or retention_effects(fresh) != retention_effects(expected): return outcome()
    for candidate in plan['candidates']:
        current = install_retention_plan()
        if retention_effects(current) != retention_effects(expected) or candidate not in current['candidates']:
            raise RuntimeError('Retention closure generation or candidate changed.')
        audit.mkdir(mode=0o700, exist_ok=True)
        retention_identity(audit)
        marker = audit / (candidate['transactionId'] + '.json')
        path = manual / candidate['transactionId']
        retained_receipt, retained_raw, _ = bounded_native_json(path / 'receipt.json')
        if hashlib.sha256(retained_raw).hexdigest() != candidate['receiptSha256']:
            raise RuntimeError('Retention receipt changed before intent publication.')
        intent = {'protocol': 1, 'status': 'intent', 'candidate': candidate, 'receipt': retained_receipt, 'closureGeneration': current['closureGeneration']}
        durable(marker, intent, True)
        with before_removal(marker):
            if retention_effects(install_retention_plan((marker, intent))) != retention_effects(current):
                raise RuntimeError('Retention closure changed immediately before removal.')
            _, receipt_raw, _ = bounded_native_json(path / 'receipt.json')
            if retention_inode(path, manual) != candidate['identity'] or hashlib.sha256(receipt_raw).hexdigest() != candidate['receiptSha256']:
                raise RuntimeError('Retention candidate changed immediately before removal.')
        try:
            remove_retention_tree(path, [manual.stat().st_dev, candidate['identity']])
            durable(marker, dict(intent, status='removed'))
        except Exception:
            durable(marker, dict(intent, status='held'))
            raise
        removed.append(candidate['transactionId'])
        predicted = dict(expected, candidates=[value for value in expected['candidates'] if value != candidate],
                         snapshot=dict(expected['snapshot'], records=[value for value in expected['snapshot']['records'] if value != candidate]))
        predicted['closureGeneration'] = retirement_digest(predicted['snapshot'])
        # Removing one receipt can only change what later passes may act on.
        fresh = replanned_retention()
        if fresh is None or retention_core(fresh) != retention_core(predicted): return outcome()
        expected = fresh
    for candidate in expected['setAsideCandidates']:
        current = install_retention_plan()
        if retention_core(current) != retention_core(expected) or candidate not in current['setAsideCandidates']:
            raise RuntimeError('Retention closure generation or set-aside candidate changed.')
        audit.mkdir(mode=0o700, exist_ok=True)
        retention_identity(audit)
        marker = audit / (candidate['transactionId'] + '.set-aside.json')
        intent = {'protocol': 1, 'status': 'intent', 'effect': 'set-aside', 'candidate': candidate, 'closureGeneration': current['closureGeneration']}
        durable(marker, intent, True)
        with before_removal(marker):
            if retention_effects(install_retention_plan((marker, intent))) != retention_effects(current): raise RuntimeError('Retention closure changed immediately before set-aside removal.')
        try:
            remove_set_aside(database_read(manifest_path)[0], candidate)
            durable(marker, dict(intent, status='removed'))
            set_aside_removed.append(candidate['transactionId'])
            set_aside_bytes += candidate['bytes']
        except Exception:
            durable(marker, dict(intent, status='held'))
            raise
    return outcome()

def interrupted_retention():
    # True when every open record is a published removal that its process never finished.
    audit = manifest_path.parent / 'jones-install-retention'
    # bounded_native_json also reads a record whose publishing scratch is still linked to it.
    states = [bounded_native_json(path)[0].get('status') for path in audit.iterdir() if not durable_scratch(path)] if database_present(audit) else []
    states += [record['status'] for record in database_records()[1].values()]
    return 'intent' in states and 'held' not in states

def retention_hold(error):
    result = dict(getattr(error, 'details', {}), status='held', reason=str(error)[:512])
    try:
        if interrupted_retention(): result.update(resumable=True, mode=retention_mode(database_read(manifest_path)[0])[0])
    except (OSError, KeyError, ValueError, TypeError, RuntimeError, SelectionRefused): pass
    try:
        prior, _, _ = bounded_native_json(manifest_path.parent / 'jones-install-retention-status.json')
        if prior.get('operation') == 'install-retention-gc' and prior.get('status') == 'held':
            since = prior.get('heldSince') or prior.get('checkedAt')
            if isinstance(since, str): result['heldSince'] = since
    except (OSError, KeyError, ValueError, SelectionRefused): pass
    return result

def propose_install_retention():
    try:
        plan = install_retention_plan()
        durable(manifest_path.parent / 'jones-install-retention-plan.json', plan)
        return plan
    except Exception as error:
        return dict(retention_hold(error), protocol=1, operation='install-retention')

def install_retention_summary():
    # Read-only report for the install doctor; it never changes the doctor's status.
    try: plan = install_retention_plan()
    except Exception as error: return retention_hold(error)
    pending = {'receipts': len(plan['candidates']), 'bundles': len(plan['bundleCandidates']), 'databaseSnapshots': len(plan['databaseCandidates'])}
    return {'status': 'clean' if not any(pending.values()) and not plan['setAsideCandidates'] else 'retirable' if plan['mode'] == 'retire' else 'proposed',
            'mode': plan['mode'], 'rollbackAnchor': plan['rollbackAnchor'], 'pending': pending,
            'databaseBytes': plan['databaseBytes'], 'preservedDatabases': len(plan['preservedDatabases']), 'keptBytes': plan['keptBytes'],
            'setAside': len(plan['setAsideCandidates']), 'setAsideBytes': sum(value['bytes'] for value in plan['setAsideCandidates']), 'uncovered': plan['uncovered'],
            'bundleBytes': sum(value['bytes'] for value in plan['bundleCandidates']), 'preservedBundles': len(plan['preservedBundles'])}

# A held receipt remains an accurate history. Only this companion, committed after
# proving the pre-swap invariants, classifies an interrupted attempt as aborted.
MANUAL_ABORT = 'aborted-before-swap.json'
MANUAL_EVIDENCE = 'manual-settlement-proof-'
MANUAL_PRE_SWAP = ('preparing', 'paired')
MANUAL_ADMITTED = ('admission-intent', 'launch-intent')
MANUAL_RECEIPT = {'protocol','operation','transactionId','phase','planSha256','originalManifest','installed','candidate',
    'automaticContinuationRequested','stateRecovery'}
MANUAL_PRE_SWAP_OPTIONAL = {'stoppedAt','message','storage','recoveryReserves','diagnostics','pairedState','recovery'}
MANUAL_STATE_FILES = tuple('state.sqlite' + suffix for suffix in DATABASE_SUFFIXES) + SETTINGS

class ManualInvariantError(RuntimeError):
    # The reason names the invariant that failed; receipt messages stay diagnostics.
    def __init__(self, reason):
        self.reason = reason
        super().__init__('Manual pre-swap settlement evidence changed; preserved.')

def manual_check(condition, reason='evidence-changed'):
    if not condition: raise ManualInvariantError(reason)

def manual_reason(error):
    if isinstance(error, (ManualInvariantError, SelectionRefused)): return error.reason
    if isinstance(error, KernelProcessError): return 'process-' + error.diagnostic['error']
    if isinstance(error, FileNotFoundError): return 'evidence-missing'
    return 'evidence-unreadable'

def live_database_integrity(active):
    # A read-only quick check; the running app may keep writing through WAL.
    database = pathlib.Path(active['databasePath'])
    if not database_present(database) or not stat.S_ISREG(database.lstat().st_mode): return 'missing'
    try:
        connection = sqlite3.connect(database.as_uri() + '?mode=ro', uri=True, timeout=5)
        try: rows = connection.execute('PRAGMA quick_check').fetchall()
        finally: connection.close()
    except sqlite3.Error: return 'unavailable'
    return 'ok' if rows == [('ok',)] else 'failed'

def manual_reserve_paths(directory, stable):
    return [directory / 'recovery-journal-reserve.bin', directory / 'recovery-reserve.bin',
            stable.parent / ('.jones-recovery-reserve-' + directory.name)]

def manual_recorded_reserves(directory, receipt, stable):
    # Reserves exist only as the receipt recorded them. They hold capacity, never
    # state, and are released only as the exact recorded inode.
    paths = manual_reserve_paths(directory, stable)
    if 'recoveryReserves' not in receipt:
        manual_check(not any(database_present(path) for path in paths), 'reserve-changed')
        return []
    reserves = receipt['recoveryReserves']
    manual_check(isinstance(reserves, list) and len(reserves) in (2, 3) and 'storage' in receipt and receipt['stateRecovery'] == 'clone-required', 'receipt-unknown')
    for reserve, path, purpose in zip(reserves, paths, ('journal', 'recovery', 'recovery')):
        manual_check(isinstance(reserve, dict) and set(reserve) == {'path', 'bytes', 'device', 'inode', 'purpose'}
                     and reserve['path'] == str(path) and reserve['purpose'] == purpose and type(reserve['bytes']) is int
                     and reserve['bytes'] > 0 and all(isinstance(reserve[key], str) and reserve[key].isdigit() for key in ('device', 'inode')), 'receipt-unknown')
    if len(reserves) < 3: manual_check(not database_present(paths[2]), 'reserve-changed')
    return reserves

def manual_reserve_present(reserve, committed):
    # Before the abort marker commits, every recovery reserve must still be the
    # exact allocated inode; the failure handler releases only the journal reserve.
    # Afterwards an absent reserve is a completed release.
    path = pathlib.Path(reserve['path'])
    if not database_present(path):
        manual_check(committed or reserve.get('purpose') == 'journal', 'reserve-changed')
        return False
    info = path.lstat()
    # A recorded device may predate a volume renumbering; the inode, size and private path still bind it.
    manual_check(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid() and info.st_dev == path.parent.stat().st_dev
                 and str(info.st_ino) == reserve['inode'] and info.st_size == reserve['bytes'], 'reserve-changed')
    return True

def manual_pair_record(directory, expected, receipt, stopped):
    # A failure while pairing may leave a partial pair; a recorded pair is whole.
    # Either is a copy of state that the candidate never used.
    pair = directory / 'previous-pair'
    if not database_present(pair):
        manual_check(stopped == 'preparing', 'pair-inventory-changed')
        return None
    identity = retention_identity(pair)
    names = {path.name for path in pair.iterdir()}
    manual_check(names <= set(MANUAL_STATE_FILES) | {'pair.json'}, 'pair-inventory-changed')
    metadata = pair_sha = None
    if 'pair.json' in names:
        value, raw = database_read(pair / 'pair.json')
        files, settings = value.get('files'), value.get('settings')
        manual_check(value.get('expected') == expected and value.get('stateScope') == 'database-settings' and isinstance(files, dict)
                     and set(files) == set(DATABASE_SUFFIXES) and isinstance(settings, dict) and set(settings) == set(SETTINGS)
                     and all(type(flag) is bool for flag in list(files.values()) + list(settings.values())), 'pair-inventory-changed')
        advertised = {'state.sqlite' + suffix for suffix in DATABASE_SUFFIXES if files[suffix]} | {name for name in SETTINGS if settings[name]}
        manual_check(names == advertised | {'pair.json'}, 'pair-inventory-changed')
        if 'recovery' in receipt: manual_check(value.get('recovery') == receipt['recovery'], 'pair-inventory-changed')
        metadata, pair_sha = database_file(pair / 'pair.json'), hashlib.sha256(raw).hexdigest()
    else: manual_check(stopped == 'preparing', 'pair-inventory-changed')
    files = [database_file(pair / name) for name in sorted(names - {'pair.json'})]
    if metadata is not None and 'recovery' in value:
        manual_check(sum(item['bytes'] for item in files) == value['recovery'].get('bytes'), 'pair-inventory-changed')
    return {'identity': identity, 'metadata': metadata, 'sha256': pair_sha, 'files': files}

def manual_incoming_path(stable, identifier):
    return stable.with_name(stable.name + '.jones-incoming-' + identifier)

def manual_incoming_record(stable, identifier, stopped):
    # An unswapped candidate copy: absent, partial or complete, never installed.
    incoming = manual_incoming_path(stable, identifier)
    if not database_present(incoming): return None
    manual_check(stopped == 'paired', 'incoming-changed')
    identity = retention_identity(incoming)
    manual_check(incoming.lstat().st_dev == stable.parent.lstat().st_dev, 'incoming-changed')
    try: content = app_digest(incoming, opaque_profile=True)
    except (OSError, RuntimeError) as error: raise ManualInvariantError('incoming-changed') from error
    return {'identity': identity, 'digest': content}

def manual_pre_swap_retained(directory):
    identity = retention_identity(directory)
    manual_check(stat.S_IMODE(directory.stat().st_mode) == 0o700, 'transaction-directory-changed')
    witnesses = [p for p in directory.iterdir() if p.name.startswith(MANUAL_EVIDENCE)]
    manual_check(len(witnesses) <= 1 and all(p.suffix == '.json' and database_hex(p.stem[len(MANUAL_EVIDENCE):]) for p in witnesses), 'witness-unknown')
    receipt, raw = database_read(directory / 'receipt.json')
    phase = receipt.get('phase')
    stopped = receipt.get('stoppedAt') if phase == 'held' else phase
    manual_check(stopped in MANUAL_PRE_SWAP, 'mid-swap' if stopped in ('swap-intent', 'swapped') else 'not-pre-swap')
    manual_check(MANUAL_RECEIPT <= set(receipt) <= MANUAL_RECEIPT | MANUAL_PRE_SWAP_OPTIONAL, 'receipt-unknown')
    manual_check(receipt['protocol'] == 1 and receipt['operation'] == 'manual-install' and receipt['transactionId'] == directory.name
        and receipt['automaticContinuationRequested'] is False and receipt['stateRecovery'] in ('clone-required', 'clone-or-copy')
        and database_hex(receipt['planSha256']), 'receipt-unknown')
    # A held receipt keeps its message as a diagnostic. An interrupted receipt
    # (no failure record, observed under the exclusion) has neither field.
    if phase == 'held': manual_check(isinstance(receipt.get('message'), str), 'receipt-unknown')
    else: manual_check('stoppedAt' not in receipt and 'message' not in receipt, 'receipt-unknown')
    if stopped == 'paired': manual_check(receipt.get('pairedState') == str(directory / 'previous-pair'), 'receipt-unknown')
    else: manual_check('pairedState' not in receipt and 'recovery' not in receipt, 'receipt-unknown')
    expected = json.loads(receipt['originalManifest'])
    manual_check(isinstance(expected, dict) and receipt['installed'] == expected, 'receipt-unknown')
    database_binding(expected)
    stable = pathlib.Path(expected['appPath'])
    reserves = manual_recorded_reserves(directory, receipt, stable)
    for reserve in reserves: manual_reserve_present(reserve, False)
    pair = manual_pair_record(directory, expected, receipt, stopped)
    incoming = manual_incoming_record(stable, directory.name, stopped)
    allowed = {'receipt.json'} | {p.name for p in witnesses} | ({'previous-pair'} if pair is not None else set())
    allowed |= {pathlib.Path(reserve['path']).name for reserve in reserves if pathlib.Path(reserve['path']).parent == directory}
    manual_check(not {p.name for p in directory.iterdir()} - allowed, 'unknown-file')
    return receipt, {'transactionId': directory.name, 'stoppedAt': stopped, 'directoryIdentity': identity,
            'receipt': database_file(directory / 'receipt.json'), 'receiptSha256': hashlib.sha256(raw).hexdigest(),
            'reserves': reserves, 'pair': pair, 'incoming': incoming}

def manual_live_unchanged(receipt, expected):
    # No swap occurred: the active record, the installed bundle and the retained
    # generation slot are exactly the pre-attempt state, so the candidate never ran.
    active, manifest_raw = database_read(manifest_path)
    manual_check(manifest_raw == receipt['originalManifest'].encode() and active == expected, 'manifest-changed')
    manual_check(not database_present(manifest_path.parent / 'jones-maintenance'), 'maintenance-pending')
    stable = pathlib.Path(expected['appPath'])
    manual_check(not existing_previous_bundles(expected), 'previous-bundle-present')
    try:
        bundle_identity(expected)
        installed = app_digest(stable)
    except (OSError, RuntimeError, KeyError, ValueError) as error: raise ManualInvariantError('installed-app-changed') from error
    manual_check(installed == expected.get('appDigest'), 'installed-app-changed')
    return manifest_raw

def manual_request(receipt, raw):
    request = json.loads(raw)
    manual_check(hashlib.sha256(raw).hexdigest() == receipt['planSha256'] and request['protocol'] == 1
        and request['restart'] == 'ordinary'
        and (request.get('stateRecovery') == 'clone-required' if receipt['stateRecovery'] == 'clone-required' else 'stateRecovery' not in request)
        and request['expectedManifestSha256'] == hashlib.sha256(receipt['originalManifest'].encode()).hexdigest()
        and request['installed'] == receipt['installed'] and request['candidate'] == receipt['candidate']
        and valid_kernel_processes(request['processes']) and all(p['executable'] == request['installed']['executablePath'] for p in request['processes']), 'plan-mismatch')
    return request

def manual_abort_proof(directory, request_raw=None, request_file=None):
    # The read-only abort-clean classification. The original plan, when given,
    # also binds its captured writers, which must be gone. Without it, a held
    # receipt alone proves no swap: its phase is recorded before each swap step.
    receipt, retained = manual_pre_swap_retained(directory)
    expected = json.loads(receipt['originalManifest'])
    manifest_raw = manual_live_unchanged(receipt, expected)
    stable = pathlib.Path(expected['appPath'])
    proof = {'retained': retained, 'manifest': database_file(manifest_path), 'stableIdentity': retention_identity(stable)}
    if request_raw is not None:
        request = manual_request(receipt, request_raw)
        manual_check(not any(alive(process) for process in request['processes']), 'captured-writer-alive')
        proof.update(requestRaw=request_raw.decode(), requestFile=request_file)
    else: proof['requestSha256'] = receipt['planSha256']
    if retained['pair'] is not None:
        # Releasing a pair is irreversible; the live database must stand alone.
        integrity = live_database_integrity(expected)
        manual_check(integrity == 'ok', 'database-integrity-' + integrity)
    manual_check(database_read(manifest_path)[1] == manifest_raw and manual_pre_swap_retained(directory)[1] == retained)
    return proof

def manual_abort_reserves(directory, retained):
    # Normalize current and earlier proof shapes to exact reserve identities.
    if 'reserves' in retained: return retained['reserves']
    reserve = retained.get('reserve')
    if reserve is None: return []
    return [{'path': str(directory / reserve['name']), 'bytes': reserve['bytes'], 'device': reserve['device'], 'inode': reserve['inode'], 'purpose': 'recovery'}]

def manual_abort_on_device(directory, retained):
    # macOS can renumber the store volume between boots: every other recorded field still has to match.
    recorded, current = retained['directoryIdentity'][0], directory.lstat().st_dev
    def visit(value, key=None):
        if key == 'device' and value == str(recorded): return str(current)
        if key in ('identity', 'directoryIdentity', 'incomingIdentity') and isinstance(value, list) and value[:1] == [recorded]: return [current] + value[1:]
        if isinstance(value, dict): return {name: visit(child, name) for name, child in value.items()}
        return [visit(child) for child in value] if isinstance(value, list) else value
    return visit(retained)

def manual_abort_remaining(directory, stable, retained):
    # After commit, each artifact is absent (released) or still its recorded identity.
    remaining, retained = [], manual_abort_on_device(directory, retained)
    for reserve in manual_abort_reserves(directory, retained):
        if manual_reserve_present(reserve, True): remaining.append(('reserve', reserve))
    pair, pair_path = retained.get('pair'), directory / 'previous-pair'
    if pair is None: manual_check(not database_present(pair_path), 'pair-inventory-changed')
    elif database_present(pair_path):
        manual_check(retention_identity(pair_path) == pair['identity'], 'pair-inventory-changed')
        recorded = {item['name']: item for item in pair['files'] + ([pair['metadata']] if pair.get('metadata') else [])}
        names = {path.name for path in pair_path.iterdir()}
        manual_check(names <= set(recorded) and all(database_file(pair_path / name) == recorded[name] for name in names), 'pair-inventory-changed')
        remaining.append(('pair', pair))
    incoming = manual_incoming_path(stable, directory.name)
    identity = (retained.get('incoming') or {}).get('identity') if 'incoming' in retained else retained.get('incomingIdentity')
    if identity is None: manual_check(not database_present(incoming), 'incoming-changed')
    elif database_present(incoming):
        manual_check(retention_identity(incoming) == identity, 'incoming-changed')
        remaining.append(('incoming', identity))
    return remaining

def manual_abort_record(directory):
    # An exclusive hard link is the commit point. Both names remain as evidence.
    # A lone evidence file, including a short write after a crash, never admits an install.
    manual_check(stat.S_IMODE(directory.stat().st_mode) == 0o700, 'transaction-directory-changed')
    value, raw, info = bounded_native_json(directory / MANUAL_ABORT)
    manual_check(database_hex(value.get('proofSha256')), 'witness-unknown')
    witness_name = MANUAL_EVIDENCE + value['proofSha256'] + '.json'
    witness = (directory / witness_name).lstat()
    manual_check(stat.S_ISREG(witness.st_mode) and stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 2 and
                 (info.st_dev, info.st_ino) == (witness.st_dev, witness.st_ino), 'witness-unknown')
    proof = value['proof']
    manual_check(value == {'protocol': 1, 'status': 'aborted-before-swap', 'proofSha256': retirement_digest(proof), 'proof': proof}
        and raw == database_canon(value), 'witness-unknown')
    retained = manual_abort_on_device(directory, proof['retained'])
    receipt, receipt_raw = database_read(directory / 'receipt.json')
    phase = receipt.get('phase')
    manual_check(retention_identity(directory) == retained['directoryIdentity'] and database_file(directory / 'receipt.json') == retained['receipt']
        and hashlib.sha256(receipt_raw).hexdigest() == retained['receiptSha256'] and retained['transactionId'] == directory.name
        and (receipt.get('stoppedAt') if phase == 'held' else phase) == retained.get('stoppedAt', 'paired'), 'receipt-unknown')
    if 'requestRaw' in proof: manual_request(receipt, proof['requestRaw'].encode())
    else: manual_check(proof.get('requestSha256') == receipt['planSha256'], 'plan-mismatch')
    stable = pathlib.Path(json.loads(receipt['originalManifest'])['appPath'])
    reserves = manual_abort_reserves(directory, retained)
    allowed = {'receipt.json', MANUAL_ABORT, witness_name} | ({'previous-pair'} if retained.get('pair') is not None else set())
    allowed |= {pathlib.Path(reserve['path']).name for reserve in reserves if pathlib.Path(reserve['path']).parent == directory}
    manual_check(not {p.name for p in directory.iterdir()} - allowed, 'unknown-file')
    manual_abort_remaining(directory, stable, retained)
    return value

def manual_aborted_before_swap(directory):
    return database_present(directory / MANUAL_ABORT) and bool(manual_abort_record(directory))

def publish_manual_abort(directory, record):
    evidence = directory / (MANUAL_EVIDENCE + record['proofSha256'] + '.json')
    marker = directory / MANUAL_ABORT
    raw = database_canon(record)
    try: fd = os.open(evidence, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    except FileExistsError: fd = os.open(evidence, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'r+b') as stream:
        info = os.fstat(fd)
        manual_check(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1 and
                     stat.S_IMODE(info.st_mode) == 0o600 and info.st_size <= len(raw) and os.path.samestat(info, evidence.lstat()), 'witness-unknown')
        prefix = stream.read(len(raw) + 1)
        manual_check(raw.startswith(prefix), 'witness-unknown')
        stream.write(raw[len(prefix):]); stream.flush(); os.fsync(fd)
        manual_check(os.path.samestat(os.fstat(fd), evidence.lstat()), 'witness-unknown')
        os.link(evidence, marker, follow_symlinks=False)
    sync_parent(marker)

def manual_proof_record(directory, proof, replace_stale=False):
    sha = retirement_digest(proof)
    record = {'protocol': 1, 'status': 'aborted-before-swap', 'proofSha256': sha, 'proof': proof}
    evidence = directory / (MANUAL_EVIDENCE + sha + '.json')
    for partial in directory.iterdir():
        if not partial.name.startswith(MANUAL_EVIDENCE): continue
        if partial != evidence and replace_stale:
            # Uncommitted evidence of an interrupted settlement admits nothing.
            info = partial.lstat()
            manual_check(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid(), 'witness-unknown')
            partial.unlink()
            sync_parent(partial)
            continue
        manual_check(partial == evidence, 'witness-unknown')
        metadata = database_file(partial)
        expected_bytes = database_canon(record)
        manual_check(metadata['bytes'] <= len(expected_bytes) and expected_bytes.startswith(partial.read_bytes()), 'witness-unknown')
    return sha, record

def manual_release_abort(directory, record):
    # Release only after the marker commits, and only each exact recorded identity:
    # capacity reserves, the unswapped candidate copy, then the stale state pair.
    # The receipt and both commit names remain as the audit record.
    retained = record['proof']['retained']
    receipt, _ = database_read(directory / 'receipt.json')
    stable = pathlib.Path(json.loads(receipt['originalManifest'])['appPath'])
    for kind, item in manual_abort_remaining(directory, stable, retained):
        if kind == 'reserve': release_recovery_reserve([dict(item)])
        elif kind == 'incoming': remove_retention_tree(manual_incoming_path(stable, directory.name), item, links=True)
        else:
            pair_path = directory / 'previous-pair'
            files = item['files'] + ([item['metadata']] if item.get('metadata') else [])
            for target in files:
                if database_present(pair_path / target['name']): database_unlink(pair_path, item['identity'], target, manual_abort=True)
            manual_check(retention_identity(pair_path) == item['identity'] and not any(pair_path.iterdir()), 'pair-inventory-changed')
            pair_path.rmdir()
            sync_parent(pair_path)
    manual_check(not manual_abort_remaining(directory, stable, retained))
    return {'proofSha256': record['proofSha256'], 'transactionId': retained['transactionId'], 'recoveryReserves': 'released', 'stateArtifacts': 'released'}

def manual_settle_abort(directory, origin):
    # Planless settlement for the install doctor and the next manual preflight:
    # the proof binds the receipt's plan digest and the current invariants.
    require_retention_exclusion()
    if database_present(directory / MANUAL_ABORT): record = manual_abort_record(directory)
    else:
        proof = dict(manual_abort_proof(directory), settledBy=origin)
        _, record = manual_proof_record(directory, proof, replace_stale=True)
        publish_manual_abort(directory, record)
        manual_check(manual_abort_record(directory) == record)
    return dict(manual_release_abort(directory, record), status='settled')

def manual_settlement(identifier, plan_path, expected_proof=None):
    require_retention_exclusion()
    manual_check(database_hex(identifier), 'invalid-transaction')
    root = manifest_path.parent / 'jones-manual-installs'
    retention_identity(root)
    directory = root / identifier
    retention_identity(directory)
    raw = bounded_native_json(pathlib.Path(plan_path))[1]
    request_file = database_file(pathlib.Path(plan_path))
    if database_present(directory / MANUAL_ABORT):
        record = manual_abort_record(directory)
        proof = record['proof']
        if 'requestRaw' in proof: manual_check(proof['requestRaw'] == raw.decode() and proof.get('requestFile') == request_file, 'plan-mismatch')
        # A planless (doctor or preflight) settlement still names the original plan by digest.
        else: manual_request(database_read(directory / 'receipt.json')[0], raw)
        manual_check(expected_proof is None or expected_proof == record['proofSha256'], 'stale-proof')
        if expected_proof is not None:
            sync_parent(directory / MANUAL_ABORT)
            # Finish a release interrupted after the commit link.
            return dict(manual_release_abort(directory, record), status='settled')
        return {'status': 'settled', 'proofSha256': record['proofSha256'], 'transactionId': identifier}
    receipt = database_read(directory / 'receipt.json')[0]
    request = manual_request(receipt, raw)
    active, manifest_raw = database_read(manifest_path)
    manual_check(manifest_raw == receipt['originalManifest'].encode() and active == request['installed'], 'manifest-changed')
    manual_check(not database_present(manifest_path.parent / 'jones-maintenance'), 'maintenance-pending')
    inspect_selection_transactions(active)
    proof = manual_abort_proof(directory, raw, request_file)
    sha, record = manual_proof_record(directory, proof)
    if expected_proof is None:
        return {'status': 'ready', 'proofSha256': sha, 'transactionId': identifier, 'stoppedAt': proof['retained']['stoppedAt']}
    manual_check(expected_proof == sha, 'stale-proof')
    publish_manual_abort(directory, record)
    manual_check(manual_abort_record(directory) == record)
    return dict(manual_release_abort(directory, record), status='settled')

def manual_rollback_pair(directory, expected):
    # The last verified rollback pair is never released by a roll-forward.
    pair = directory / 'previous-pair'
    value, _ = database_read(pair / 'pair.json')
    files, settings = value.get('files'), value.get('settings')
    manual_check(value.get('expected') == expected and value.get('stateScope') == 'database-settings' and isinstance(files, dict)
                 and set(files) == set(DATABASE_SUFFIXES) and isinstance(settings, dict) and set(settings) == set(SETTINGS), 'rollback-pair-missing')
    if database_present(pair / DATABASE_RETIREMENT_MARKER): return
    advertised = {'state.sqlite' + suffix for suffix in DATABASE_SUFFIXES if files[suffix] is True} | {name for name in SETTINGS if settings[name] is True}
    manual_check({path.name for path in pair.iterdir()} == advertised | {'pair.json'}, 'rollback-pair-missing')
    for name in advertised: database_file(pair / name)

def manual_forward_proof(directory):
    # Roll-forward: the admitted target is live and verified. Only recorded
    # capacity reserves remain to release; the rollback pair is kept.
    receipt, raw = database_read(directory / 'receipt.json')
    manual_check(receipt.get('protocol') == 1 and receipt.get('operation') == 'manual-install' and receipt.get('transactionId') == directory.name, 'receipt-unknown')
    phase = receipt.get('phase')
    stopped = receipt.get('stoppedAt') if phase == 'held' else phase
    manual_check(not database_present(directory / MANUAL_ABORT) and not any(child.name.startswith(MANUAL_EVIDENCE) for child in directory.iterdir()), 'witness-unknown')
    expected = json.loads(receipt['originalManifest'])
    database_binding(expected)
    stable = pathlib.Path(expected['appPath'])
    reserves = manual_recorded_reserves(directory, receipt, stable)
    target = receipt.get('nextActive')
    manual_check(isinstance(target, dict) and target.get('transactionId') == 'manual-' + directory.name, 'receipt-unknown')
    active, _ = database_read(manifest_path)
    manual_check(not database_present(manifest_path.parent / 'jones-maintenance'), 'maintenance-pending')
    if phase == 'launched':
        manual_check(receipt.get('recoveryReserveCleanup') == 'held', 'receipt-unknown')
        current = active == target
    else:
        manual_check(stopped in MANUAL_ADMITTED, 'mid-swap' if stopped in ('swap-intent', 'swapped') else 'not-admitted')
        # Neither generation verifies unless the admitted record is the active one.
        manual_check(active == target, 'admission-unproved')
        current = True
    if current:
        manual_rollback_pair(directory, expected)
        try:
            available = existing_previous_bundles(expected)
            manual_check(len(available) == 1, 'rollback-bundle-changed')
            previous = recorded_previous_bundle(expected, receipt) if 'previousBundle' in receipt else available[0]
            bundle_identity(target)
            manual_check(app_digest(stable) == target['appDigest'], 'installed-app-changed')
            manual_check(stat.S_ISDIR(previous.lstat().st_mode) and app_digest(previous) == expected.get('appDigest'), 'rollback-bundle-changed')
        except (OSError, KeyError, ValueError) as error: raise ManualInvariantError('installed-app-changed') from error
        except ManualInvariantError: raise
        except RuntimeError as error: raise ManualInvariantError('installed-app-changed') from error
    integrity = live_database_integrity(active)
    manual_check(integrity == 'ok', 'database-integrity-' + integrity)
    present = [reserve for reserve in reserves if manual_reserve_present(reserve, True)]
    return receipt, raw, stopped, present

def manual_roll_forward(directory):
    require_retention_exclusion()
    receipt, raw, stopped, present = manual_forward_proof(directory)
    manual_check(database_read(directory / 'receipt.json')[1] == raw)
    release_recovery_reserve(present)
    if receipt['phase'] == 'launched': updated = dict(receipt, recoveryReserveCleanup='released')
    else:
        updated = dict(receipt, phase='launched', rolledForwardFrom=stopped)
        if 'recoveryReserves' in receipt: updated['recoveryReserveCleanup'] = 'released'
    durable(directory / 'receipt.json', updated)
    return {'status': 'rolled-forward', 'transactionId': directory.name, 'from': stopped, 'recoveryReserves': 'released'}

def manual_settled(directory, cleanup_held_ok=False):
    # Shared admission predicate: settled aborts and completed launches only.
    if database_present(directory / MANUAL_ABORT): return manual_aborted_before_swap(directory)
    receipt, _ = database_read(directory / 'receipt.json')
    if receipt.get('protocol') != 1 or receipt.get('operation') != 'manual-install' or receipt.get('transactionId') != directory.name: return False
    return receipt.get('phase') == 'launched' and (cleanup_held_ok or receipt.get('recoveryReserveCleanup') != 'held')

def manual_classify(directory, deep=True):
    # Read-only. Class: clean, settled, abort-clean, roll-forward or hold.
    result = {'store': 'manual', 'transactionId': directory.name}
    try:
        manual_check(database_hex(directory.name), 'unknown-entry')
        retention_identity(directory)
        receipt, _ = database_read(directory / 'receipt.json')
        manual_check(receipt.get('protocol') == 1 and receipt.get('operation') == 'manual-install' and receipt.get('transactionId') == directory.name, 'receipt-unknown')
        phase = receipt.get('phase')
        stopped = receipt.get('stoppedAt') if phase == 'held' else phase
        result.update(phase=phase, stoppedAt=stopped)
        if isinstance(receipt.get('message'), str): result['diagnostic'] = receipt['message'][:512]
        if database_present(directory / MANUAL_ABORT):
            record = manual_abort_record(directory)
            stable = pathlib.Path(json.loads(receipt['originalManifest'])['appPath'])
            remaining = manual_abort_remaining(directory, stable, record['proof']['retained'])
            result['proofSha256'] = record['proofSha256']
            if remaining: return dict(result, **{'class': 'abort-clean', 'reason': 'release-pending'})
            return dict(result, **{'class': 'settled', 'reason': 'aborted-before-swap'})
        if phase == 'launched' and receipt.get('recoveryReserveCleanup') != 'held':
            return dict(result, **{'class': 'clean', 'reason': 'launched'})
        if not deep: return dict(result, **{'class': 'unsettled'})
        if stopped in MANUAL_PRE_SWAP:
            manual_abort_proof(directory)
            return dict(result, **{'class': 'abort-clean', 'reason': 'pre-swap-invariants-proved'})
        if phase == 'launched' or stopped in MANUAL_ADMITTED:
            manual_forward_proof(directory)
            return dict(result, **{'class': 'roll-forward', 'reason': 'admitted-target-verified'})
        return dict(result, **{'class': 'hold', 'reason': 'mid-swap' if stopped in ('swap-intent', 'swapped') else 'unknown-phase'})
    except Exception as error:
        return dict(result, **{'class': 'hold', 'reason': manual_reason(error)})

def warm_forward_proof(transaction, journal, intent):
    reserves = journal.get('recoveryReserves', [])
    stable = pathlib.Path(intent['expected']['appPath'])
    paths = [str(transaction / 'recovery-journal-reserve.bin'), str(transaction / 'recovery-reserve.bin'),
             str(stable.parent / ('.jones-recovery-reserve-' + transaction.name))]
    manual_check(isinstance(reserves, list) and len(reserves) <= 3 and all(isinstance(reserve, dict) and reserve.get('path') in paths
        and all(isinstance(reserve.get(key), str) for key in ('device', 'inode')) and type(reserve.get('bytes')) is int for reserve in reserves), 'reserve-changed')
    active, _ = database_read(manifest_path)
    manual_check(not database_present(manifest_path.parent / 'jones-maintenance'), 'maintenance-pending')
    if active.get('transactionId') == transaction.name:
        staged = intent['staged']
        try:
            bundle_identity(active)
            manual_check(active.get('appDigest') == staged['appDigest'] and app_digest(stable) == staged['appDigest'], 'installed-app-changed')
        except ManualInvariantError: raise
        except (OSError, RuntimeError, KeyError, ValueError) as error: raise ManualInvariantError('installed-app-changed') from error
    integrity = live_database_integrity(active)
    manual_check(integrity == 'ok', 'database-integrity-' + integrity)
    return [reserve for reserve in reserves if manual_reserve_present(dict(reserve, purpose='recovery'), True)]

def warm_classify(transaction):
    result = {'store': 'warm', 'transactionId': transaction.name}
    try:
        manual_check(database_hex(transaction.name) and not stat.S_ISLNK(transaction.lstat().st_mode), 'unknown-entry')
        retention_identity(transaction)
        journal_path, intent_path = transaction / 'journal.json', transaction / 'intent.json'
        if not database_present(journal_path):
            if database_present(intent_path): return dict(result, **{'class': 'hold', 'reason': 'activation-pending'})
            return dict(result, **{'class': 'in-progress', 'reason': 'preparation' if next(transaction.iterdir(), None) is not None else 'empty'})
        journal, _ = database_read(journal_path)
        intent, _ = database_read(intent_path)
        manual_check(journal.get('intent') == intent and intent.get('transactionId') == transaction.name, 'journal-unknown')
        phase = journal.get('phase')
        result['phase'] = phase
        if isinstance(journal.get('message'), str): result['diagnostic'] = journal['message'][:512]
        if any(key in intent for key in ('kind', 'maintenanceGeneration', 'handoffSha256', 'stateTransaction')):
            return dict(result, **{'class': 'hold', 'reason': 'cold-or-unknown-transaction'})
        if phase in ('resumed', 'rolled-back') and journal.get('recoveryReserveCleanup') != 'held':
            if database_present(transaction / 'retirement-intent.json') and not database_present(transaction / 'retirement-receipt.json'):
                return dict(result, **{'class': 'hold', 'reason': 'retirement-pending'})
            return dict(result, **{'class': 'clean', 'reason': phase})
        if phase == 'resumed':
            warm_forward_proof(transaction, journal, intent)
            return dict(result, **{'class': 'roll-forward', 'reason': 'resumed-target-verified'})
        return dict(result, **{'class': 'hold', 'reason': 'activation-' + str(phase)})
    except Exception as error:
        return dict(result, **{'class': 'hold', 'reason': manual_reason(error)})

def warm_roll_forward(transaction):
    require_retention_exclusion()
    journal, raw = database_read(transaction / 'journal.json')
    intent, _ = database_read(transaction / 'intent.json')
    manual_check(journal.get('intent') == intent and journal.get('phase') == 'resumed' and journal.get('recoveryReserveCleanup') == 'held', 'journal-unknown')
    present = warm_forward_proof(transaction, journal, intent)
    manual_check(database_read(transaction / 'journal.json')[1] == raw)
    release_recovery_reserve([dict(reserve) for reserve in present])
    durable(transaction / 'journal.json', dict(journal, recoveryReserveCleanup='released',
            message='Update resumed; recovery reserve cleanup was settled by the install doctor.'))
    return {'status': 'rolled-forward', 'transactionId': transaction.name, 'recoveryReserves': 'released'}

INSTALL_DOCTOR_PROTOCOL = 1

def install_doctor(fix=False):
    # Headless and journal-only: no Desktop IPC. Fixes run only proven abort-clean
    # and roll-forward settlements; holds are reported with their exact reason.
    require_retention_exclusion()
    result = {'protocol': INSTALL_DOCTOR_PROTOCOL, 'operation': 'install-doctor', 'mode': 'fix' if fix else 'inspect'}
    entries = []
    try:
        active, _ = database_read(manifest_path)
        database_binding(active)
        result['active'] = {key: active.get(key) for key in ('version', 'sourceSha', 'generation', 'transactionId')}
        if database_present(manifest_path.parent / 'jones-maintenance'):
            entries.append({'store': 'maintenance', 'transactionId': None, 'class': 'hold', 'reason': 'maintenance-pending'})
        for store, root, classify in (('manual', manifest_path.parent / 'jones-manual-installs', manual_classify),
                                      ('warm', manifest_path.parent / 'jones-updates' / 'transactions', warm_classify)):
            if not database_present(root): continue
            retention_identity(root)
            children = sorted(root.iterdir())
            if len(children) > 1000: raise SelectionRefused('unknown-state')
            entries.extend(classify(child) for child in children)
    except Exception as error:
        return dict(result, status='refused', reason=manual_reason(error), transactions=entries)
    if fix:
        for entry in entries:
            if entry['class'] not in ('abort-clean', 'roll-forward'): continue
            path = (manifest_path.parent / 'jones-manual-installs' if entry['store'] == 'manual' else manifest_path.parent / 'jones-updates' / 'transactions') / entry['transactionId']
            try:
                if entry['class'] == 'abort-clean': outcome = manual_settle_abort(path, 'install-doctor')
                elif entry['store'] == 'manual': outcome = manual_roll_forward(path)
                else: outcome = warm_roll_forward(path)
                entry['fix'] = outcome
            except Exception as error:
                entry['fix'] = {'status': 'held', 'reason': manual_reason(error)}
        reclassified = {(entry['store'], entry['transactionId']): entry for entry in entries}
        for entry in list(reclassified.values()):
            if 'fix' not in entry: continue
            root = manifest_path.parent / 'jones-manual-installs' if entry['store'] == 'manual' else manifest_path.parent / 'jones-updates' / 'transactions'
            after = (manual_classify if entry['store'] == 'manual' else warm_classify)(root / entry['transactionId'])
            entry.update({'class': after['class'], 'reason': after['reason']})
    classes = {entry['class'] for entry in entries}
    status = 'held' if 'hold' in classes else 'fixable' if classes & {'abort-clean', 'roll-forward'} else 'clean'
    return dict(result, status=status, transactions=entries, installRetention=install_retention_summary())

def kernel_user_pids():
    import ctypes
    if sys.platform != 'darwin': raise KernelProcessError('unsupported-platform', 'libSystem')
    try:
        lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
        lib.proc_listpids.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int]
        lib.proc_listpids.restype = ctypes.c_int
    except (OSError, AttributeError) as error:
        raise KernelProcessError('process-inspection-failed', 'libSystem', getattr(error, 'errno', None)) from None
    buffer = (ctypes.c_int * 16384)()
    ctypes.set_errno(0)
    # PROC_UID_ONLY: only this user's processes; no privileged or host-wide observer.
    size = lib.proc_listpids(4, os.getuid(), buffer, ctypes.sizeof(buffer))
    if size <= 0 or size >= ctypes.sizeof(buffer):
        raise KernelProcessError('process-inspection-failed', 'proc_listpids', ctypes.get_errno() or None)
    return sorted({value for value in buffer[:size // ctypes.sizeof(ctypes.c_int)] if 0 < value <= 2147483647})

def discover_installed_processes(active):
    # Roles come from exact kernel lineage of the installed executable: the Desktop
    # main process is launched by launchd; its backend is its same-executable child;
    # other bundle executables descended from main are helpers. Names never select.
    app, executable = os.path.realpath(active['appPath']), active['executablePath']
    result = {'protocol': 1, 'operation': 'discover-processes', 'executable': executable}
    try: pids = kernel_user_pids()
    except KernelProcessError as error: return dict(result, status='failed', reason=error.diagnostic['call'], processes=[])
    bundle, uninspectable = {}, []
    for pid in pids:
        if pid == os.getpid(): continue
        try: identity, ppid = kernel_process_sample(pid)
        except KernelProcessError as error:
            if error.diagnostic['error'] != 'process-exited': uninspectable.append(pid)
            continue
        path = identity['executable']
        if path == executable or path.startswith(app + '/'): bundle[pid] = (identity, ppid)
    if uninspectable:
        return dict(result, status='failed', reason='process-inspection-failed', uninspectable=uninspectable[:32], processes=[])
    mains = [pid for pid, (identity, ppid) in bundle.items() if identity['executable'] == executable and ppid == 1]
    if len(mains) > 1: return dict(result, status='failed', reason='multiple-desktop-main', processes=[])
    def descends(pid, root):
        seen = set()
        while pid in bundle and pid not in seen:
            seen.add(pid)
            parent = bundle[pid][1]
            if parent == root: return True
            pid = parent
        return False
    processes = []
    for pid, (identity, ppid) in sorted(bundle.items()):
        same = identity['executable'] == executable
        if pid in mains: role = 'main'
        elif mains and same and ppid == mains[0]: role = 'backend'
        elif mains and descends(pid, mains[0]): role = 'helper'
        else: role = 'external'
        processes.append(dict(identity, role=role, ppid=ppid))
    if not processes: return dict(result, status='desktop-down', processes=[])
    return dict(result, status='running' if mains else 'incomplete', processes=processes,
                **({} if mains else {'reason': 'desktop-main-missing'}))

def manual_process_preflight(expected, proofs):
    # Refuse before any effect: every captured writer must still be the exact live
    # process, and the plan must capture the live Desktop main and backend roles.
    for proof in proofs:
        if not alive(proof):
            raise RuntimeError('Captured process ' + str(proof['pid']) + ' is no longer running; stage the installation again.')
    found = discover_installed_processes(expected)
    if found['status'] == 'failed':
        raise RuntimeError('Jones Code process discovery failed (' + found['reason'] + '); installation was not started.')
    captured = {proof['pid'] for proof in proofs}
    required = sorted(p['pid'] for p in found['processes'] if p['role'] in ('main', 'backend'))
    missing = [pid for pid in required if pid not in captured]
    if missing:
        raise RuntimeError('Running Jones Code processes ' + ', '.join(map(str, missing)) + ' are not captured by the plan; stage the installation again.')
    if not any(p['role'] == 'main' and p['pid'] in captured for p in found['processes']):
        raise RuntimeError('The plan does not capture a live Desktop main process; stage the installation again.')

def manual_install_plan(plan_path, plan_sha256, clone_required=False, bootstrap=False):
    # Returns the plan and every earlier pre-swap abort proved abort-clean now;
    # apply settles those first, inspection only reports them.
    plan, raw, _ = bounded_native_json(pathlib.Path(plan_path))
    if hashlib.sha256(raw).hexdigest() != plan_sha256 or plan.get('protocol') != 1 or plan.get('restart') != 'ordinary':
        raise RuntimeError('Manual installation plan changed or restart mode is unsupported.')
    if ('stateRecovery' in plan) != clone_required or ('stateRecovery' in plan and plan['stateRecovery'] != 'clone-required'):
        raise RuntimeError('Manual state recovery policy must match --require-clone.')
    if ('identityBootstrap' in plan) != bootstrap or (bootstrap and plan['identityBootstrap'] != {'from': LEGACY_BUNDLE_ID, 'to': PRODUCTION_BUNDLE_ID}):
        raise RuntimeError('The plan must match --allow-identity-bootstrap.')
    expected, manifest_raw, _ = bounded_native_json(manifest_path)
    if hashlib.sha256(manifest_raw).hexdigest() != plan.get('expectedManifestSha256') or expected.get('owner') != 'desktop' or expected.get('protocol') != PROTOCOL:
        raise RuntimeError('Manual installation admission preimage changed.')
    if database_present(manifest_path.parent / 'jones-maintenance'):
        raise RuntimeError('Cold maintenance requires its own reconciliation.')
    inspect_selection_transactions(expected)
    transactions = manifest_path.parent / 'jones-updates' / 'transactions'
    for transaction in transactions.iterdir() if database_present(transactions) else ():
        if database_present(transaction / 'intent.json'):
            prior = read(transaction / 'intent.json')
            if any(key in prior for key in ('kind', 'maintenanceGeneration', 'handoffSha256', 'stateTransaction')):
                raise RuntimeError('Cold or unknown native transaction requires reconciliation.')
    manual_root = manifest_path.parent / 'jones-manual-installs'
    settle = []
    if database_present(manual_root):
        if not stat.S_ISDIR(manual_root.lstat().st_mode): raise RuntimeError('Manual recovery root is unknown.')
        for directory in sorted(manual_root.iterdir()):
            if not stat.S_ISDIR(directory.lstat().st_mode) or not stat.S_ISREG((directory / 'receipt.json').lstat().st_mode):
                raise RuntimeError('Unfinished manual installation requires reconciliation.')
            if database_present(directory / MANUAL_ABORT):
                try: committed = manual_aborted_before_swap(directory)
                except (OSError, ValueError, KeyError, TypeError, RuntimeError, SelectionRefused): committed = False
                if not committed: raise RuntimeError('Unfinished manual settlement requires reconciliation.')
                continue
            if read(directory / 'receipt.json').get('phase') == 'launched': continue
            state = manual_classify(directory)
            if state['class'] == 'abort-clean':
                settle.append({'transactionId': directory.name, 'stoppedAt': state['stoppedAt']})
                continue
            raise RuntimeError('Unfinished manual installation requires reconciliation. ' + directory.name + ' is ' + state['class'] +
                               ' (' + state['reason'] + '); run t3 jones install doctor.')
    installed, candidate = plan['installed'], plan['candidate']
    if any(not isinstance(value.get('bundleIdentifier'), str) or not value['bundleIdentifier'].strip() for value in (installed, candidate)):
        raise RuntimeError('Manual bundle identity is required before installation.')
    for key in ('home', 'databasePath', 'profile', 'environmentId', 'appPath', 'executablePath'):
        if installed.get(key) != expected.get(key):
            raise RuntimeError('The actual installed bundle must retain the existing state paths.')
    bundle_identity(installed)
    bundle_identity(candidate, stable=False)
    if bootstrap:
        # Rollback restores the recorded app, so the installed app must be exactly that one.
        if installed != expected: raise RuntimeError('The installed app differs from the active install record; reconcile it before the identity bootstrap.')
        verify_identity_bootstrap(expected, candidate['appPath'])
    elif installed.get('bundleIdentifier') != candidate.get('bundleIdentifier'):
        raise RuntimeError('Manual candidate bundle identity differs.')
    if pathlib.Path(candidate['appPath']).resolve() == pathlib.Path(installed['appPath']).resolve():
        raise RuntimeError('Manual candidate must be separate from the installed app.')
    for value in (installed, candidate):
        if app_digest(value['appPath']) != value.get('appDigest'):
            raise RuntimeError('Manual bundle bytes changed.')
    artifact = plan['artifact']
    if digest(artifact['path']) != artifact.get('sha256'):
        raise RuntimeError('Manual artifact bytes changed.')
    proofs = plan['processes']
    if not isinstance(proofs, list) or not proofs or len(proofs) > 100:
        raise RuntimeError('Manual installation requires captured owned process identities.')
    if not valid_process_proofs(proofs): raise RuntimeError('Manual process identity is invalid.')
    manual_process_preflight(expected, proofs)
    if not launch_services_available(): raise RuntimeError('LaunchServices is unavailable; manual installation was not started.')
    if clone_required:
        try: darwin_clonefile()
        except (OSError, AttributeError) as error:
            raise RuntimeError('Required clonefile capability is unavailable; installation was not started.') from error
        if pathlib.Path(expected['databasePath']).parent.stat().st_dev != manifest_path.parent.stat().st_dev:
            raise RuntimeError('Required state clones need same-volume recovery; installation was not started.')
    return plan, expected, manifest_raw, settle

def manual_install(plan_path, plan_sha256, apply=False, clone_required=False, bootstrap=False):
    # This explicit operator route uses ordinary restart, never forged warm
    # preparation/continuation receipts. Legacy relaunchers must be stopped by
    # the operator; lsof and cooperative leases do not establish universal exclusion.
    # Only explicit clone-required recovery omits state copy capacity and reserves
    # headroom before shutdown; defaults retain conservative copy fallback.
    plan, expected, manifest_raw, settle = manual_install_plan(plan_path, plan_sha256, clone_required, bootstrap)
    state_recovery = 'clone-required' if clone_required else 'clone-or-copy'
    if not apply:
        # Inspection reports the exact budget the apply preflight will enforce.
        recovery = manifest_path.parent / 'jones-manual-installs'
        while not recovery.exists(): recovery = recovery.parent
        try: storage = storage_budget(expected, plan['candidate'], recovery, clone_required)
        except (OSError, RuntimeError, KeyError, TypeError) as error: storage = {'status': 'unknown', 'reason': str(error)[:512]}
        return {'protocol': 1, 'operation': 'manual-install', 'status': 'ready', 'pendingSettlements': settle,
                'automaticContinuationRequested': False, 'sourceSha': plan['candidate']['sourceSha'], 'stateRecovery': state_recovery,
                'storage': storage, **({'identityBootstrap': plan['identityBootstrap']} if bootstrap else {})}
    # Earlier pre-swap aborts are settled before this attempt creates any record.
    for item in settle: manual_settle_abort(manifest_path.parent / 'jones-manual-installs' / item['transactionId'], 'manual-install-preflight')
    if bootstrap: return detached_identity_bootstrap(plan, plan_path, plan_sha256, expected, clone_required)
    transaction_id = uuid.uuid4().hex + uuid.uuid4().hex
    directory = manifest_path.parent / 'jones-manual-installs' / transaction_id
    directory.mkdir(parents=True, mode=0o700)
    sync_parent(directory)
    receipt_path = directory / 'receipt.json'
    receipt = {'protocol': 1, 'operation': 'manual-install', 'transactionId': transaction_id,
               'planSha256': plan_sha256, 'originalManifest': manifest_raw.decode(),
               'installed': plan['installed'], 'candidate': plan['candidate'],
               'automaticContinuationRequested': False, 'phase': 'preparing', 'stateRecovery': state_recovery}
    def record(phase, **fields):
        receipt.update(fields, phase=phase)
        durable(receipt_path, receipt)
    record('preparing')
    writers = []
    reserves = []
    try:
        storage = storage_preflight(expected, plan['candidate'], directory, clone_required)
        record('preparing', storage=storage)
        previous, _ = previous_bundle_paths(expected)
        require_empty_rollback_slot(expected, previous)
        prepare_rollback_root(previous, pathlib.Path(expected['appPath']))
        if clone_required:
            reserves = reserve_recovery_capacity(expected, directory, storage)
            record('preparing', recoveryReserves=list(reserves))
        stop_exact(plan['processes'])
        prove_quiescence(expected)
        writers = acquire_writer_exclusion(expected)
        # Refresh observations after acquiring the leases and before the pair.
        prove_quiescence(expected)
        if any(alive(proof) for proof in plan['processes']):
            raise RuntimeError('The captured old writers have not stopped.')
        if manifest_path.read_bytes() != manifest_raw or app_digest(plan['installed']['appPath']) != plan['installed']['appDigest']:
            raise RuntimeError('Manual installation preimage changed after shutdown.')
        pair_state(expected, directory / 'previous-pair', clone_required)
        pair = read(directory / 'previous-pair' / 'pair.json')
        record('paired', pairedState=str(directory / 'previous-pair'), **({'recovery': pair['recovery']} if 'recovery' in pair else {}))
        incoming, previous = prepare_bundle(expected, plan['candidate'], transaction_id)
        record('swap-intent', incomingBundle=str(incoming), previousBundle=str(previous))
        if manifest_path.read_bytes() != manifest_raw:
            raise RuntimeError('Admission changed before manual replacement.')
        swap_bundle(expected, incoming, previous)
        record('swapped')
        candidate = plan['candidate']
        next_active = dict(expected, generation=transaction_id, transactionId='manual-' + transaction_id,
                           **{key: candidate[key] for key in ('version', 'sourceSha', 'sourceTree', 'appDigest', 'bundleIdentifier')},
                           executablePath=str(pathlib.Path(expected['appPath']) / pathlib.Path(candidate['executablePath']).relative_to(candidate['appPath'])))
        bundle_identity(next_active)
        if app_digest(next_active['appPath']) != next_active['appDigest'] or manifest_path.read_bytes() != manifest_raw:
            raise RuntimeError('Manual candidate or admission changed before publication.')
        record('admission-intent', nextActive=next_active)
        durable(manifest_path, next_active)
        if read(manifest_path) != next_active:
            raise RuntimeError('Manual admission readback failed.')
        record('launch-intent')
        release_writer_exclusion(writers)
        writers = []
        process = launch(next_active)
        record('launched', process=process)
    except Exception as failure:
        # An ordinary candidate may already have migrated state. Preserve both
        # generations; a failed response never authorizes replay or stale restore.
        message = str(failure)
        try: release_recovery_reserve(reserves, 'journal')
        except Exception: message += '; recovery reserve ownership uncertain'
        diagnostics = {'diagnostics': {key: value for key, value in failure.diagnostic.items() if isinstance(value, (str, int))}} if isinstance(failure, (KernelProcessError, QuiescenceError)) else {}
        record('held', stoppedAt=receipt['phase'], message=message, **diagnostics)
        raise
    finally:
        release_writer_exclusion(writers)
    try: release_recovery_reserve(reserves)
    except Exception:
        try: record('launched', recoveryReserveCleanup='held')
        except Exception: pass
    return {'protocol': 1, 'operation': 'manual-install', 'status': 'launched',
            'sourceSha': next_active['sourceSha'], 'process': process, 'receiptPath': str(receipt_path),
            'automaticContinuationRequested': False, 'readinessVerified': False, 'stateRecovery': state_recovery}

${jonesIdentityBootstrapSource}
parser = argparse.ArgumentParser()
parser.add_argument('--manifest')
action = parser.add_mutually_exclusive_group(required=True)
action.add_argument('--process-identity', type=kernel_process_pid)
action.add_argument('--activate')
action.add_argument('--inspect-recovery')
action.add_argument('--inspect-laptop-startup')
action.add_argument('--settle-interrupted-activation')
action.add_argument('--reconcile-running')
action.add_argument('--inspect-manual-settlement')
action.add_argument('--settle-manual-install')
action.add_argument('--inspect-manual-install')
action.add_argument('--manual-install')
action.add_argument('--restore-identity-bootstrap')
action.add_argument('--inspect-install-retention', action='store_true')
action.add_argument('--resume-install-retention', action='store_true')
action.add_argument('--retire-install-retention')
action.add_argument('--inspect-pair-attestation')
action.add_argument('--attest-pair-removed')
action.add_argument('--inspect-database-retirement', action='store_true')
action.add_argument('--retire-database-snapshots', action='store_true')
action.add_argument('--install-doctor', action='store_true')
action.add_argument('--discover-processes', action='store_true')
action.add_argument('--launch', action='store_true')
action.add_argument('--cli', action='store_true')
action.add_argument('--discard-staged')
action.add_argument('--claim-activation')
action.add_argument('--claim-preparation')
action.add_argument('--inspect-retirement')
action.add_argument('--retire-transaction')
action.add_argument('--inspect-preparation')
action.add_argument('--retire-preparation')
action.add_argument('--withdraw-preparation')
parser.add_argument('--withdrawable', action='store_true')
parser.add_argument('--claim-sha256')
parser.add_argument('--quiescent', action='store_true')
parser.add_argument('--transaction')
parser.add_argument('--staged-handle')
parser.add_argument('--selection')
parser.add_argument('--selection-sha256')
parser.add_argument('--plan-sha256')
parser.add_argument('--manifest-sha256')
parser.add_argument('--manual-plan')
parser.add_argument('--snapshot', action='append')
parser.add_argument('--target-hashes')
parser.add_argument('--automatic-install-retention', action='store_true')
parser.add_argument('--require-clone', action='store_true')
parser.add_argument('--allow-identity-bootstrap', action='store_true')
migration = parser.add_mutually_exclusive_group()
migration.add_argument('--extended-migration', action='store_true')
migration.add_argument('--migration-seconds', type=migration_seconds, action='append')
parser.add_argument('--fix', action='store_true')
parser.add_argument('arguments', nargs=argparse.REMAINDER)
args = parser.parse_args()
if args.extended_migration and not args.activate: parser.error('--extended-migration requires --activate')
if args.migration_seconds is not None and (not args.activate or len(args.migration_seconds) != 1 or args.arguments):
    parser.error('--migration-seconds requires --activate and a single duration')
if args.process_identity is not None:
    if any(value not in (None, False, []) for name, value in vars(args).items() if name != 'process_identity'):
        parser.error('--process-identity cannot be combined with manifest, other flags or arguments')
    try:
        identity = kernel_process_identity(args.process_identity)
    except KernelProcessError as error:
        print(json.dumps(error.diagnostic, separators=(',', ':')), file=sys.stderr)
        raise SystemExit(1)
    print(json.dumps(identity, separators=(',', ':')))
    raise SystemExit(0)
if args.manifest is None: parser.error('--manifest is required for this action')
startup_inspection = args.inspect_laptop_startup is not None
if startup_inspection:
    allowed = {'manifest', 'inspect_laptop_startup', 'manifest_sha256', 'selection', 'selection_sha256'}
    if (not args.selection or not all(database_hex(value) for value in (args.inspect_laptop_startup, args.manifest_sha256, args.selection_sha256)) or
        any(value not in (None, False, []) for key, value in vars(args).items() if key not in allowed)):
        parser.error('Laptop startup inspection requires the exact manifest and stage digests.')
elif args.manifest_sha256 is not None: parser.error('--manifest-sha256 requires Laptop startup inspection')
settlement = args.inspect_manual_settlement or args.settle_manual_install
if args.manual_plan and not settlement: parser.error('--manual-plan requires a manual settlement action')
if settlement is not None:
    allowed = {'manifest','manual_plan','inspect_manual_settlement','settle_manual_install','plan_sha256'}
    if not database_hex(settlement) or not args.manual_plan or any(value not in (None, False, []) for key,value in vars(args).items() if key not in allowed):
        parser.error('Manual settlement requires the exact transaction and original manual plan.')
    if (args.settle_manual_install and not database_hex(args.plan_sha256)) or (args.inspect_manual_settlement and args.plan_sha256 is not None):
        parser.error('Manual settlement apply requires the inspected proof digest.')
pair_attestation = args.inspect_pair_attestation if args.inspect_pair_attestation is not None else args.attest_pair_removed
if pair_attestation is not None:
    allowed = {'manifest', 'inspect_pair_attestation', 'attest_pair_removed', 'plan_sha256'}
    if not database_hex(pair_attestation) or any(value not in (None, False, []) for key, value in vars(args).items() if key not in allowed):
        parser.error('Pair attestation requires a 64-character lowercase hex transaction id and no unrelated flags.')
    if args.attest_pair_removed is not None and not database_hex(args.plan_sha256):
        parser.error('--attest-pair-removed requires --plan-sha256 with 64 lowercase hex characters')
    if args.inspect_pair_attestation is not None and args.plan_sha256 is not None:
        parser.error('--plan-sha256 requires --attest-pair-removed')
database_action = args.inspect_database_retirement or args.retire_database_snapshots
if args.snapshot is not None and not database_action: parser.error('--snapshot requires a database retirement action')
if args.target_hashes is not None and not args.retire_database_snapshots: parser.error('--target-hashes requires --retire-database-snapshots')
if args.automatic_install_retention and not database_action: parser.error('--automatic-install-retention requires a database retirement action')
if database_action:
    if not args.snapshot: parser.error('--snapshot is required for database retirement')
    allowed = {'manifest', 'snapshot', 'inspect_database_retirement', 'retire_database_snapshots', 'plan_sha256', 'automatic_install_retention', 'target_hashes'}
    if any(value not in (None, False, []) for key, value in vars(args).items() if key not in allowed): parser.error('unrelated flags are not allowed for database retirement')
    if args.retire_database_snapshots and not database_hex(args.plan_sha256): parser.error('--retire-database-snapshots requires --plan-sha256 with 64 lowercase hex characters')
    if args.inspect_database_retirement and args.plan_sha256 is not None: parser.error('--plan-sha256 requires --retire-database-snapshots')
    try: database_selection(args.snapshot)
    except SelectionRefused: parser.error('--snapshot must be a unique manual:ID or warm:ID with 64 lowercase hex characters')
if args.require_clone and not (args.inspect_manual_install or args.manual_install): parser.error('--require-clone requires a manual installation action')
if args.allow_identity_bootstrap and not (args.inspect_manual_install or args.manual_install): parser.error('--allow-identity-bootstrap requires a manual installation action')
if args.fix and not args.install_doctor: parser.error('--fix requires --install-doctor')
if (args.install_doctor or args.discover_processes) and any(value not in (None, False, []) for key, value in vars(args).items() if key not in ('manifest', 'install_doctor', 'discover_processes', 'fix')):
    parser.error('unrelated flags are not allowed for the install doctor or process discovery')
if args.arguments and args.arguments[0] == '--': args.arguments = args.arguments[1:]
manifest_path = pathlib.Path(args.manifest).resolve(strict=True)
if (args.inspect_recovery or settlement or startup_inspection) and pathlib.Path(args.manifest) != manifest_path:
    raise SystemExit('Recovery manifest must be an exact confined native path.')
if sys.platform != 'darwin': raise SystemExit('The Jones native helper requires macOS.')
if args.discover_processes:
    # Read-only: the manifest names the installed bundle; no lock or journal is touched.
    active, _, _ = bounded_native_json(manifest_path)
    if active.get('protocol') != PROTOCOL or active.get('owner') != 'desktop': raise SystemExit('Native launcher bootstrap is required.')
    print(json.dumps(discover_installed_processes(active)))
    raise SystemExit(0)
if args.inspect_recovery:
    active, manifest_raw, _ = bounded_native_json(manifest_path)
    if active.get('protocol') != PROTOCOL or active.get('owner') != 'desktop':
        raise SystemExit('Native recovery binding is unavailable.')
    result = inspect_recovery(active, args.inspect_recovery, args.selection, args.selection_sha256)
    if manifest_path.read_bytes() != manifest_raw: raise SystemExit('Native recovery generation changed.')
    print(json.dumps(result))
    raise SystemExit(0)
lock_path = manifest_path.with_name('jones-activation.lock')
readonly_lock = bool(database_action or settlement or startup_inspection)
lock_operation = 'inspect-laptop-startup' if startup_inspection else 'manual-settlement' if settlement else 'database-retirement'
if readonly_lock:
    try: descriptor = os.open(lock_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        if startup_inspection:
            print(json.dumps(inspect_laptop_startup(args.inspect_laptop_startup, args.selection, args.selection_sha256, args.manifest_sha256, lock_absent=True)))
            raise SystemExit(0)
        print(json.dumps({'protocol': 1, 'operation': lock_operation, 'status': 'refused', 'reason': 'activation-lock-absent'}))
        raise SystemExit(0)
    except OSError:
        print(json.dumps({'protocol': 1, 'operation': lock_operation, 'status': 'refused', 'reason': 'activation-lock-unknown'}))
        raise SystemExit(0)
    info = os.fstat(descriptor)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1 or os.read(descriptor, 256) != b'jones-activation-lock-v1\n':
        os.close(descriptor)
        print(json.dumps({'protocol': 1, 'operation': lock_operation, 'status': 'refused', 'reason': 'activation-lock-unknown'}))
        raise SystemExit(0)
else:
    try:
        descriptor = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        os.write(descriptor, b'jones-activation-lock-v1\n')
        os.fsync(descriptor)
    except FileExistsError:
        descriptor = os.open(lock_path, os.O_RDWR | os.O_NOFOLLOW)
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or os.read(descriptor, 256) != b'jones-activation-lock-v1\n':
            os.close(descriptor)
            raise SystemExit('An occupied native activation lock is unknown and was preserved.')
with os.fdopen(descriptor, 'r' if readonly_lock else 'r+', encoding='utf8') as lock:
    operation = 'discard-staged' if args.discard_staged else 'claim-activation' if args.claim_activation else 'claim-preparation' if args.claim_preparation else None
    retirement_operation = 'inspect-retirement' if args.inspect_retirement else 'retire-transaction' if args.retire_transaction else None
    preparation_operation = 'inspect-preparation' if args.inspect_preparation else 'retire-preparation' if args.retire_preparation else None
    handle = args.discard_staged or args.claim_preparation or args.staged_handle
    transaction_id = args.transaction if args.claim_preparation else pathlib.Path(args.claim_activation).parent.name if args.claim_activation else None
    try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        if readonly_lock:
            print(json.dumps({'protocol': 1, 'operation': lock_operation, 'status': 'refused', 'reason': 'busy'}))
            raise SystemExit(0)
        if args.inspect_install_retention or args.retire_install_retention or args.resume_install_retention:
            print(json.dumps({'protocol': 1, 'operation': 'install-retention', 'status': 'held', 'reason': 'busy'}))
            raise SystemExit(0)
        if pair_attestation is not None:
            print(json.dumps({'protocol': 1, 'operation': 'pair-attestation', 'transactionId': pair_attestation, 'status': 'refused', 'reason': 'busy'}))
            raise SystemExit(0)
        if args.install_doctor:
            print(json.dumps({'protocol': INSTALL_DOCTOR_PROTOCOL, 'operation': 'install-doctor', 'mode': 'fix' if args.fix else 'inspect', 'status': 'refused', 'reason': 'busy', 'transactions': []}))
            raise SystemExit(0)
        if args.settle_interrupted_activation:
            print(json.dumps({'protocol': PROTOCOL, 'status': 'refused', 'reason': 'activation-running'}))
            raise SystemExit(0)
        if args.withdraw_preparation:
            print(json.dumps({'protocol': PROTOCOL, 'operation': 'withdraw-preparation', 'transactionId': args.withdraw_preparation, 'status': 'refused', 'reason': 'busy'}))
            raise SystemExit(0)
        if args.reconcile_running:
            print(json.dumps({'protocol': PROTOCOL, 'status': 'refused', 'reason': 'busy'}))
            raise SystemExit(0)
        if retirement_operation:
            print(json.dumps({'protocol': PROTOCOL, 'operation': retirement_operation, 'transactionId': args.inspect_retirement or args.retire_transaction, 'status': 'refused', 'reason': 'busy'}))
            raise SystemExit(0)
        if preparation_operation:
            print(json.dumps({'protocol': PROTOCOL, 'operation': preparation_operation, 'transactionId': args.inspect_preparation or args.retire_preparation, 'status': 'refused', 'reason': 'busy'}))
            raise SystemExit(0)
        if operation:
            result = {'protocol': PROTOCOL, 'operation': operation, 'handle': handle, 'status': 'refused', 'reason': 'busy'}
            if transaction_id is not None: result['transactionId'] = transaction_id
            print(json.dumps(result))
            raise SystemExit(0)
        raise
    retention_exclusion_held = True
    retention_exclusion_descriptor = lock.fileno()
    if not readonly_lock and (args.fix or not args.install_doctor) and args.inspect_pair_attestation is None: clear_interrupted_writes()
    if startup_inspection:
        print(json.dumps(inspect_laptop_startup(args.inspect_laptop_startup, args.selection, args.selection_sha256, args.manifest_sha256)))
        raise SystemExit(0)
    if settlement:
        print(json.dumps(manual_settlement(settlement, args.manual_plan, args.plan_sha256)))
        raise SystemExit(0)
    if database_action:
        print(json.dumps(database_retirement_command(args.retire_database_snapshots, args.snapshot, args.plan_sha256, automatic=args.automatic_install_retention, approved_hashes=args.target_hashes)))
        raise SystemExit(0)
    if args.settle_interrupted_activation:
        print(json.dumps(settle_interrupted_activation(args.settle_interrupted_activation)))
        raise SystemExit(0)
    if args.reconcile_running:
        result = reconcile_running(args.reconcile_running, args.plan_sha256)
        if result.get('status') == 'reconciled': propose_install_retention()
        print(json.dumps(result))
        raise SystemExit(0)
    if args.inspect_install_retention:
        print(json.dumps(propose_install_retention()))
        raise SystemExit(0)
    if pair_attestation is not None:
        print(json.dumps(pair_attestation_command(pair_attestation, args.plan_sha256, apply=args.attest_pair_removed is not None)))
        raise SystemExit(0)
    if args.install_doctor:
        print(json.dumps(install_doctor(args.fix)))
        raise SystemExit(0)
    if args.resume_install_retention:
        try: result = resume_install_retention()
        except Exception as error:
            result = {'protocol': 1, 'operation': 'install-retention', 'status': 'held', 'reason': getattr(error, 'reason', None) or str(error) or type(error).__name__}
        print(json.dumps(result))
        raise SystemExit(0)
    if args.retire_install_retention:
        # A hold is a normal, reportable outcome: automatic callers never parse tracebacks.
        try:
            plan, raw, _ = bounded_native_json(pathlib.Path(args.retire_install_retention))
            if hashlib.sha256(raw).hexdigest() != args.plan_sha256:
                raise RuntimeError('Exact retention plan approval changed; preserved.')
            result = apply_install_retention(plan)
        except Exception as error:
            result = {'protocol': 1, 'operation': 'install-retention', 'status': 'held', 'reason': str(error) or type(error).__name__}
        print(json.dumps(result))
        raise SystemExit(0)
    active = read(manifest_path)
    if active.get('protocol') != PROTOCOL or active.get('owner') != 'desktop':
        raise SystemExit('Native launcher bootstrap is required.')
    manual_plan = args.inspect_manual_install or args.manual_install
    if manual_plan:
        result = manual_install(manual_plan, args.plan_sha256, apply=args.manual_install is not None, clone_required=args.require_clone, bootstrap=args.allow_identity_bootstrap)
        print(json.dumps(result))
        raise SystemExit(0 if result['status'] in ('ready', 'launched') else 1)
    if args.restore_identity_bootstrap:
        print(json.dumps(restore_identity_bootstrap(args.restore_identity_bootstrap)))
        raise SystemExit(0)
    bundle_identity(active)
    if args.withdraw_preparation:
        print(json.dumps(withdrawal_command(active, args.withdraw_preparation, handle, args.selection, args.selection_sha256, args.claim_sha256)))
    elif retirement_operation:
        print(json.dumps(retirement_command(retirement_operation, active, args.inspect_retirement or args.retire_transaction, args.plan_sha256)))
    elif preparation_operation:
        print(json.dumps(preparation_command(preparation_operation, active, args.inspect_preparation or args.retire_preparation, args.plan_sha256, args.quiescent)))
    elif operation:
        print(json.dumps(selection_command(operation, active, handle, args.selection, args.selection_sha256, args.claim_activation, transaction_id, args.withdrawable)))
    elif args.activate:
        seconds = EXTENDED_TRIAL_READINESS_SECONDS if args.extended_migration else TRIAL_READINESS_SECONDS
        activate(args.activate, migration_seconds=args.migration_seconds[0] if args.migration_seconds else seconds)
    elif args.launch:
        transactions = manifest_path.parent / 'jones-updates' / 'transactions'
        if transactions.exists():
            for transaction in transactions.iterdir():
                journal = transaction / 'journal.json'
                if journal.exists():
                    if read(journal).get('phase') not in ('resumed', 'rolled-back'):
                        raise SystemExit('Native activation requires reconciliation before launch.')
                elif (transaction / 'intent.json').exists():
                    raise SystemExit('Unknown activation effects require reconciliation before launch.')
        prove_quiescence(active)
        launch(active)
    elif args.cli:
        if args.arguments not in (['--version'], ['--help']):
            raise SystemExit('This home is owned by desktop; the CLI refuses a parallel server writer.')
        env = dict(os.environ, ELECTRON_RUN_AS_NODE='1', T3CODE_HOME=active['home'])
        child = subprocess.run([active['executablePath'], str(pathlib.Path(active['appPath']) / 'Contents/Resources/app.asar/apps/server/dist/bin.mjs')] + args.arguments, env=env)
        raise SystemExit(child.returncode)
    else: raise SystemExit('Choose --activate, --launch, or --cli.')
`;
