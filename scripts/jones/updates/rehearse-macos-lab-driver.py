"""macOS rehearsal lab driver. Run only by rehearse-macos-lab.ts, never imported by product source.

Usage: /usr/bin/python3 -I -B rehearse-macos-lab-driver.py <command> ...

  helper HELPER ARGS...   Runs the materialized native helper's own CLI with three lab seams:
                          LaunchServices is replaced by a direct spawn of the sandbox app
                          (the helper still proves the launched process identity), recovery
                          reserves use JONES_LAB_HEADROOM_BYTES instead of 256 MiB, and
                          JONES_LAB_FAULT=after-paired fails the bundle copy after pairing.
                          Every other definition, check and effect is the helper's own.
  app-digest HELPER APP   Prints the helper's own app_digest of APP.
  identities HELPER PID.. Prints kernel identities (with parent PIDs) of live PIDs.
  scan HELPER             Prints this user's processes whose executable is inside the root.
  spawn EXE ROLE ENV_JSON Starts EXE detached and reparented to launchd; prints its identity.
  db-seed PATH ROWS       Creates the WAL-mode state database with ROWS 4 KiB rows.
  db-stats PATH [COPY]    Reads row counts and quick_check, from a private copy when COPY is set.

Every path must stay inside JONES_REHEARSAL_ROOT, an owned directory under
~/Library/Caches/jones-install-rehearsal; the driver refuses anything else.
"""
import json
import os
import pathlib
import shutil
import sqlite3
import stat
import sys
import time

MARKER = '\nparser = argparse.ArgumentParser()\n'
LAB_BASE = pathlib.Path.home() / 'Library' / 'Caches' / 'jones-install-rehearsal'


def refuse(message):
    print('rehearsal driver refused: ' + message, file=sys.stderr)
    raise SystemExit(65)


def owned_root():
    raw = os.environ.get('JONES_REHEARSAL_ROOT', '')
    root = pathlib.Path(raw)
    if not root.is_absolute() or root.parent != LAB_BASE.resolve():
        refuse('JONES_REHEARSAL_ROOT is not a lab run directory')
    info = root.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077
            or root.resolve(strict=True) != root):
        refuse('the lab root is not a private real directory owned by this user')
    return root


def inside(root, value, must_exist=True):
    """Resolves VALUE and requires it, and every existing component, inside ROOT without links."""
    path = pathlib.Path(value)
    if not path.is_absolute():
        refuse(str(value) + ' is not absolute')
    resolved = path.resolve(strict=must_exist)
    if resolved != path or not resolved.is_relative_to(root):
        refuse(str(value) + ' escapes the lab root')
    return resolved


def definitions(helper_path):
    text = helper_path.read_text(encoding='utf8')
    if text.count(MARKER) != 1:
        refuse('the helper has an unsupported layout')
    head, tail = text.split(MARKER)
    scope = {'__name__': '__main__', '__file__': str(helper_path)}
    exec(compile(head, str(helper_path), 'exec'), scope)
    return scope, 'parser = argparse.ArgumentParser()\n' + tail


def wait_for_exec(scope, pid, executable, seconds=5.0):
    deadline = time.monotonic() + seconds
    while True:
        try:
            identity, ppid = scope['kernel_process_sample'](pid)
            if os.path.samefile(identity['executable'], executable):
                return identity, ppid
        except (OSError, scope['KernelProcessError']):
            pass
        if time.monotonic() >= deadline:
            refuse('spawned process ' + str(pid) + ' did not start ' + executable)
        time.sleep(0.01)


def spawn_detached(scope, root, executable, role, environment):
    """Double-fork so the process is reparented to launchd, as a LaunchServices launch is."""
    executable = str(inside(root, executable))
    logs = inside(root, str(root / 'run' / 'logs'))
    read_end, write_end = os.pipe()
    child = os.fork()
    if child == 0:
        try:
            os.close(read_end)
            os.setsid()
            grandchild = os.fork()
            if grandchild:
                os.write(write_end, str(grandchild).encode())
                os._exit(0)
            log = os.open(logs / (role + '-' + str(os.getpid()) + '.log'), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            null = os.open('/dev/null', os.O_RDONLY)
            os.dup2(null, 0)
            os.dup2(log, 1)
            os.dup2(log, 2)
            # LaunchServices starts apps without the caller's descriptors; never leak the
            # helper's activation lock or SQLite handles into the launched app.
            os.closerange(3, 65536)
            args = [executable] if role == 'main' else [executable, '--' + role]
            os.execve(executable, args, environment)
        finally:
            os._exit(127)
    os.close(write_end)
    with os.fdopen(read_end, 'rb') as stream:
        raw = stream.read()
    os.waitpid(child, 0)
    if not raw.isdigit():
        refuse('the detached spawn did not report its process')
    identity, ppid = wait_for_exec(scope, int(raw), executable)
    return dict(identity, ppid=ppid)


def lab_environment(base):
    environment = {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'HOME': os.environ['HOME'], 'LANG': 'C'}
    environment.update(base)
    for name in ('JONES_STUB_PIDS', 'JONES_STUB_HELPER', 'JONES_STUB_HELPER_LINGER_MS', 'JONES_STUB_DB_ROWS'):
        if name in os.environ:
            environment[name] = os.environ[name]
    return environment


def observe(event):
    target = os.environ.get('JONES_LAB_OBSERVE')
    if target:
        with open(target, 'a', encoding='utf8') as stream:
            stream.write(json.dumps(event, sort_keys=True) + '\n')


def run_helper(root, helper_path, arguments):
    scope, parser = definitions(helper_path)
    # Every path the helper is given (manifest, plan) must be a lab path.
    for value in arguments:
        if value.startswith('/'):
            inside(root, value)
    if '--manifest' not in arguments:
        refuse('the helper must be bound to a lab manifest')
    scope['RECOVERY_HEADROOM'] = int(os.environ.get('JONES_LAB_HEADROOM_BYTES', str(8 * 1024 * 1024)))

    def launch_services(request):
        if request.get('probe') is True:
            return {'protocol': 1, 'status': 'available'}
        app = inside(root, request['appPath'])
        with open(app / 'Contents' / 'Info.plist', 'rb') as stream:
            info = scope['plistlib'].load(stream)
        executable = inside(root, str(app / 'Contents' / 'MacOS' / info['CFBundleExecutable']))
        identity = spawn_detached(scope, root, str(executable), 'main', lab_environment(request['environment']))
        observe({'event': 'launch', 'identity': identity})
        return {'protocol': 1, 'status': 'launched', 'pid': identity['pid'],
                'bundlePath': str(app), 'executablePath': str(executable)}

    scope['launch_services'] = launch_services
    native_run = scope['subprocess'].run

    def observed_run(command, *args, **kwargs):
        result = native_run(command, *args, **kwargs)
        if command and command[0] == '/usr/sbin/lsof':
            observe({'event': 'lsof', 'returncode': result.returncode})
        return result

    scope['subprocess'].run = observed_run
    if os.environ.get('JONES_LAB_FAULT') == 'after-paired':
        def interrupted_prepare(expected, staged, transaction_id):
            raise RuntimeError(os.environ.get('JONES_LAB_FAULT_MESSAGE', 'Rehearsal interruption after pairing.'))
        scope['prepare_bundle'] = interrupted_prepare
    elif os.environ.get('JONES_LAB_FAULT'):
        refuse('unknown lab fault')
    sys.argv = [str(helper_path)] + arguments
    exec(compile(parser, str(helper_path), 'exec'), scope)


def scan(scope, root):
    found = []
    for pid in scope['kernel_user_pids']():
        if pid == os.getpid():
            continue
        try:
            identity, ppid = scope['kernel_process_sample'](pid)
        except scope['KernelProcessError']:
            continue
        if identity['executable'].startswith(str(root) + '/'):
            found.append(dict(identity, ppid=ppid))
    return found


def db_seed(root, path, rows):
    path = inside(root, path, must_exist=False)
    if path.exists():
        refuse('the database already exists')
    connection = sqlite3.connect(path, isolation_level=None)
    try:
        connection.execute('PRAGMA journal_mode=WAL')
        connection.execute('CREATE TABLE lab_seed (id INTEGER PRIMARY KEY, payload BLOB NOT NULL)')
        connection.execute('BEGIN')
        for _ in range(rows):
            connection.execute('INSERT INTO lab_seed (payload) VALUES (randomblob(4096))')
        connection.execute('COMMIT')
    finally:
        connection.close()
    os.chmod(path, 0o600)
    return {'bytes': path.stat().st_size}


def db_stats(root, path, copy_dir=None):
    path = inside(root, path)
    target = path
    if copy_dir is not None:
        # Reading a retained pair in place would create or touch its -shm; read a private copy.
        directory = inside(root, copy_dir, must_exist=False)
        directory.mkdir(mode=0o700)
        for suffix in ('', '-wal', '-shm'):
            source = pathlib.Path(str(path) + suffix)
            if source.exists():
                shutil.copy2(source, directory / (path.name + suffix))
        target = directory / path.name
    connection = sqlite3.connect(target.as_uri() + ('' if copy_dir else '?mode=ro'), uri=True, timeout=5)
    try:
        tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        seed = connection.execute('SELECT count(*) FROM lab_seed').fetchone()[0] if 'lab_seed' in tables else 0
        events = connection.execute(
            'SELECT role, pid, executable, count(*) FROM lab_events GROUP BY role, pid, executable ORDER BY min(id)'
        ).fetchall() if 'lab_events' in tables else []
        check = connection.execute('PRAGMA quick_check').fetchall()
    finally:
        connection.close()
    files = {}
    for suffix in ('', '-wal', '-shm'):
        candidate = pathlib.Path(str(path) + suffix)
        if candidate.exists():
            info = candidate.stat()
            files['state.sqlite' + suffix] = {'bytes': info.st_size, 'mtimeNs': info.st_mtime_ns, 'inode': info.st_ino}
    return {'seedRows': seed, 'events': [{'role': r, 'pid': p, 'executable': e, 'rows': n} for r, p, e, n in events],
            'quickCheck': [row[0] for row in check], 'files': files}


def main():
    if sys.platform != 'darwin':
        refuse('the rehearsal lab requires macOS')
    root = owned_root()
    if len(sys.argv) < 2:
        refuse('a command is required')
    command, arguments = sys.argv[1], sys.argv[2:]
    if command == 'helper':
        run_helper(root, inside(root, arguments[0]), arguments[1:])
        return
    if command in ('db-seed', 'db-stats'):
        result = db_seed(root, arguments[0], int(arguments[1])) if command == 'db-seed' else db_stats(root, *arguments)
        print(json.dumps(result, sort_keys=True))
        return
    if command == 'spawn':
        scope, _ = definitions(inside(root, arguments[0]))
        environment = json.loads(arguments[3])
        if not isinstance(environment, dict) or not all(isinstance(v, str) for v in environment.values()):
            refuse('the spawn environment is invalid')
        print(json.dumps(spawn_detached(scope, root, arguments[1], arguments[2], lab_environment(environment))))
        return
    scope, _ = definitions(inside(root, arguments[0]))
    if command == 'app-digest':
        print(json.dumps({'appDigest': scope['app_digest'](inside(root, arguments[1]))}))
    elif command == 'identities':
        result = {}
        for value in arguments[1:]:
            try:
                identity, ppid = scope['kernel_process_sample'](int(value))
                result[value] = dict(identity, ppid=ppid)
            except scope['KernelProcessError'] as error:
                result[value] = {'error': error.diagnostic['error']}
        print(json.dumps(result))
    elif command == 'scan':
        print(json.dumps(scan(scope, root)))
    else:
        refuse('unknown command ' + command)


if __name__ == '__main__':
    main()
