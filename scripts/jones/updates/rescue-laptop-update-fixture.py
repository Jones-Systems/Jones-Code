# Test support for rescue-laptop-update.py. Appended to the real helper's definitions, it replaces
# only what needs macOS: the process table, open-file inspection, clonefile and LaunchServices.
os.umask(0o022)  # The helper refuses an app that others can write to.
RECOVERY_HEADROOM = 65536
STARTED = int(time.time()) - 5
trial_stopped = False
launch_services_available = lambda: True
stop_exact = lambda *rest: None
process_start = lambda pid, deadline=None: ('S', '')
process_identity = lambda pid, deadline=None: None

def kernel_process_sample(pid):
    if pid == 654: return {'pid': 654, 'startSec': STARTED + 1, 'startUsec': 0, 'executable': '/server'}, 456
    if pid == 456 and not trial_stopped: return {'pid': 456, 'startSec': STARTED, 'startUsec': 0, 'executable': '/app'}, 1
    raise KernelProcessError('process-exited', 'proc_pidinfo', 3)

def prove_quiescence(expected):
    # A file named 'open' stands for an app that has the database open. The real check judges it.
    if not (pathlib.Path(expected['home']) / 'open').exists(): return
    listed = '\n'.join(('p456', 'cJones Code', 'f30', 'au', 'tREG', 'n' + expected['databasePath']))
    subprocess.run = lambda *rest, **options: subprocess.CompletedProcess(rest, 0, listed, '')
    quiescence_observation(expected)

def darwin_clonefile():
    def clone(source, target, flags):
        shutil.copyfile(os.fsdecode(source), os.fsdecode(target))
        os.chmod(target, 0o600)
        return 0
    return clone

def make_app(app, version, source, tree):
    (app / 'Contents/Resources').mkdir(parents=True)
    (app / 'Contents/MacOS').mkdir()
    metadata = json.dumps({'version': version, 'jonesSource': {'repository': 'Jones-Systems/Jones-Code', 'sha': source, 'tree': tree}}).encode()
    header = json.dumps({'files': {'package.json': {'offset': '0', 'size': len(metadata)}}}).encode()
    (app / 'Contents/Resources/app.asar').write_bytes(struct.pack('<IIII', 4, len(header) + 8, len(header) + 4, len(header)) + header + metadata)
    (app / 'Contents/Info.plist').write_bytes(plistlib.dumps({'CFBundleIdentifier': 'test.jones', 'CFBundleExecutable': 'Jones', 'CFBundleShortVersionString': version}))
    executable = app / 'Contents/MacOS/Jones'
    executable.write_text('''#!/usr/bin/python3 -I
import json, sys
operation = json.load(sys.stdin)['operation']
print(json.dumps({'protocol': 1, 'operation': operation, **({'guard': {'kind': 'absent'}} if operation == 'fence' else {'state': 'absent'})}))
''')
    executable.chmod(0o755)

def make_home(root):
    global manifest_path
    userdata, profile, app, staged_app = root / 'userdata', root / 'profile', root / 'Applications/Jones Code.app', root / 'staged/Jones Code.app'
    for folder in (userdata, profile): folder.mkdir(mode=0o700)
    database = userdata / 'statev2.sqlite'
    connection = sqlite3.connect(database, isolation_level=None)
    connection.execute('CREATE TABLE upgrades (step INTEGER)')
    connection.execute('INSERT INTO upgrades VALUES (1)')
    connection.close()
    (userdata / 'settings.json').write_text('old settings')
    (userdata / 'environment-id').write_text('laptop')
    make_app(app, 'old', 'a' * 40, 'b' * 40)
    make_app(staged_app, 'new', 'c' * 40, 'd' * 40)
    active = {'protocol': 1, 'owner': 'desktop', 'generation': 'previous', 'transactionId': 'bootstrap', 'home': str(root), 'databasePath': str(database),
              'profile': str(profile), 'environmentId': 'laptop', 'appPath': str(app), 'executablePath': str(app / 'Contents/MacOS/Jones'),
              'bundleIdentifier': 'test.jones', 'version': 'old', 'sourceSha': 'a' * 40, 'sourceTree': 'b' * 40, 'appDigest': app_digest(app)}
    manifest_path = root / 'runtime/jones-active-install.json'
    durable(manifest_path, active, True)
    manifest_path.with_name('jones-activation.lock').write_text('jones-activation-lock-v1\n')
    release_writer_exclusion(acquire_writer_exclusion(active))
    tx = root / 'runtime/jones-updates/transactions' / ('e' * 64)
    payload = root / 'native.dmg'; payload.write_text('dmg')
    candidate = {'repository': 'Jones-Systems/Jones-Code', 'source': 'c' * 40, 'tree': 'd' * 40, 'installedSource': 'a' * 40, 'artifactDigest': digest(payload)}
    staged = {'handle': 'f' * 64, 'receiptPath': str(root / 'app-receipt.json'), 'appPath': str(staged_app), 'executablePath': str(staged_app / 'Contents/MacOS/Jones'),
              'version': 'new', 'sourceSha': 'c' * 40, 'sourceTree': 'd' * 40, 'appDigest': app_digest(staged_app), 'asarDigest': digest(staged_app / 'Contents/Resources/app.asar'),
              'executableDigest': digest(staged_app / 'Contents/MacOS/Jones'), 'startupGateProtocol': 1, 'bundleIdentifier': 'test.jones'}
    durable(staged['receiptPath'], {'app': staged, 'candidate': candidate, 'artifact': {'candidate': candidate, 'payloadPath': str(payload), 'receipt': {'sha256': digest(payload)}}}, True)
    selection = root / 'runtime/jones-updates/staging' / ('a' * 40 + '-' + tx.name + '.json')
    durable(selection, {'schema': 1, 'source': 'jones-actions', 'home': str(root), 'profile': str(profile), 'currentVersion': 'old', 'installedSource': 'a' * 40,
                        'active': active, 'artifactDirectory': str(root / 'artifact'), 'app': staged}, True)
    selected = digest(selection)
    durable(root / 'runtime/jones-updates/attempt-selections' / (hashlib.sha256((str(selection) + '\n' + selected).encode()).hexdigest() + '.json'),
            {'protocol': 1, 'transactionId': tx.name, 'stagedHandle': staged['handle'], 'selectionPath': str(selection), 'selectionSha256': selected, 'expected': active}, True)
    claim = preparation_claim(active, staged['handle'], tx.name, selection, selected, 3)
    durable(tx / 'prepare-intent.json', claim, True)
    durable(tx / 'prepare-dispatched.json', claim, True)
    durable(tx / 'continuation.json', dict(claim, prepared=True), True)
    durable(tx / 'intent.json', {'protocol': 1, 'transactionId': tx.name, 'expected': active, 'staged': staged, 'continuationReceipt': str(tx / 'continuation.json'),
                                 'processes': [{'pid': 123, 'identity': 'old app'}], 'listener': 'http://127.0.0.1:3777', 'stateRecovery': 'clone-required'}, True)
    return tx

def launch(active, descriptor=None):
    global trial_stopped
    if descriptor is None: return {'pid': 789, 'startSec': 1, 'startUsec': 0, 'executable': active['executablePath']}
    database = pathlib.Path(active['databasePath'])
    connection = sqlite3.connect(database, isolation_level=None)
    connection.execute('INSERT INTO upgrades VALUES (2)')
    if stop_at == 'half upgraded': os._exit(9)
    connection.execute('INSERT INTO upgrades VALUES (3)')
    connection.close()
    (database.parent / 'settings.json').write_text('new settings')
    trial_stopped = undo
    if not undo:
        wanted = read(descriptor)
        fields = ('protocol', 'startupGateProtocol', 'transactionId', 'stagedHandle', 'home', 'databasePath', 'profile', 'environmentId', 'version', 'sourceSha', 'sourceTree', 'listener')
        durable(descriptor.with_name('trial-receipt.json'), dict({key: wanted[key] for key in fields}, resumeHeld=True, backendProcess={'pid': 654, 'identity': 'new server'}), True)
    return {'pid': 456, 'startSec': STARTED, 'startUsec': 0, 'executable': '/app'}

def run_update(root, stop, failing):
    """Runs the real activation until `stop`: a journal phase, 'record', 'half upgraded' or 'rename N'."""
    global durable, stop_at, undo
    stop_at, undo = stop, failing
    tx = make_home(pathlib.Path(root))
    if stop == 'preparation':
        (tx / 'intent.json').unlink()
        return
    write, rename, count = durable, os.rename, 0
    def durable(path, value, exclusive=False):
        write(path, value, exclusive)
        if stop == ('record' if path == manifest_path else value.get('phase')): os._exit(9)
    def counted(source, target):
        nonlocal count
        count += 1
        if stop == 'rename ' + str(count): os._exit(9)
        rename(source, target)
    os.rename = counted
    activate(tx / 'intent.json', migration_seconds=1)
