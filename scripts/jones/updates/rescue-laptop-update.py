#!/usr/bin/python3
"""Gets Jones Code on a Mac working again after its update was cut off.

Use it when the app says "Jones Code could not start safely", or is missing from
Applications, after a power cut, a forced restart or a stopped update.

    /usr/bin/python3 rescue-laptop-update.py           shows what it would do; changes nothing
    /usr/bin/python3 rescue-laptop-update.py --apply   does it

Use --move-aside-copy stage-NAME after a reboot for an interrupted copy, or
--move-aside-selection NAME.json for a cut-off selected-update record.
These options keep the original bytes in jones-updates/rescue-kept.

It decides from what is on the disk. An update that had finished is marked finished.
Any other update is undone: the earlier app goes back, and the recovery copy goes back
if the new version may have opened the database. The database the new version changed
stays in the update's own folder. Only records that the update had not finished writing
are deleted. Running it again is safe.

Every check and file operation comes from the update helper that the installed app left in
~/.t3/runtime/jones-updates, so this file needs nothing else from the repository.
"""
import argparse, fcntl, hashlib, json, os, pathlib, re, stat, subprocess, sys, tempfile

FINISHED = ('resumed', 'rolled-back')
# The new app has not been started yet in any of these.
BEFORE_FIRST_LAUNCH = ('quiescent', 'paired', 'swap-intent', 'swapped')
NEEDED = ('acquire_writer_exclusion', 'app_digest', 'bounded_native_json', 'durable', 'native_authority_transition',
          'pre_effect_unchanged', 'preparation_command', 'previous_bundle_paths', 'prove_quiescence',
          'release_writer_exclusion', 'remove_rollback_wrapper', 'require_unretired_pair', 'restore_bundle',
          'restore_pair', 'rollback_wrapper_identity', 'same_binding', 'settle_interrupted_activation', 'sync_parent', 'sync_tree',
          'verify_rollback_signature', 'warm_intent_shape', 'withdrawal_command')
# Earlier versions wrote these straight into place, so a cut could leave one empty or half written.
HANDED_OVER = ('prepare-dispatched.json', 'continuation.json', 'activation-request.json')
WRITTEN_IN_PLACE = ('prepare-request.json', 'prepare-refused.json', 'prepare-failure.json') + HANDED_OVER
# Every record that is written beside its place first, as the update helper lists them.
RECORDS = WRITTEN_IN_PLACE + ('prepare-intent.json', 'preparation-retirement.json', 'attempt-selection.json', 'intent.json', 'journal.json',
                              'preparation-withdrawal.json', 'preparation-retirement-receipt.json', 'trial-descriptor.json', 'commit-grant.json',
                              'advanced-state-authority-guard.json', 'retirement-intent.json', 'retirement-receipt.json', 'pair.json', 'retained.json')


class Stop(Exception):
    """The disk does not match any state this file knows. Nothing more is changed."""
    advice = 'No further changes were made. Keep the ~/.t3 folder as it is and ask for help.'


class NotYet(Stop):
    """Something else is still using the files. Nothing was changed."""
    advice = 'Nothing was changed.'


class Helper:
    """The newest intact helper on this Mac, without its command line."""

    def __init__(self, manifest):
        found = []
        for path in (manifest.parent / 'jones-updates').glob('activate-v1-*.py'):
            info, source = path.lstat(), None
            if stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o022: source = path.read_bytes()
            if source and path.name == 'activate-v1-' + hashlib.sha256(source).hexdigest() + '.py': found.append((info.st_mtime_ns, str(path), source))
        if not found: raise Stop('No intact update helper was found on this Mac.')
        _, path, source = max(found)
        definitions, separator, _ = source.decode('utf8').partition('\nparser = argparse.ArgumentParser()')
        self.scope = {'__name__': 'jones_update_helper', '__file__': path, 'manifest_path': manifest}
        exec(compile(definitions, path, 'exec'), self.scope)
        missing = [name for name in NEEDED if not callable(self.scope.get(name))]
        if not separator or missing: raise Stop('This update helper is not one this file knows: ' + ', '.join(missing))

    def __getattr__(self, name): return self.scope[name]


def present(path): return os.path.lexists(path)


def exists(path):
    try: path.lstat()
    except FileNotFoundError: return False
    return True


def owned(path, device, kind, mode=0o022):
    info = path.lstat()
    if (not kind(info.st_mode) or info.st_dev != device or info.st_uid != os.getuid() or
            (not stat.S_ISLNK(info.st_mode) and info.st_mode & mode)):
        raise Stop('An update path has unexpected type, ownership or permissions: ' + path.name)
    return info


def children(path, device):
    if not exists(path): return []
    owned(path, device, stat.S_ISDIR)
    found = sorted(path.iterdir())
    if len(found) > 1000: raise Stop('Too many update paths to inspect.')
    return found


def regular_bytes(path, device, limit):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_dev != device or info.st_nlink != 1 or info.st_mode & 0o022 or info.st_size > limit:
            raise Stop('An update record is not a bounded private file: ' + path.name)
        raw = stream.read(limit + 1)
    if len(raw) > limit: raise Stop('An update record exceeds its size limit: ' + path.name)
    return raw


def no_stage_references(root, active, device, handle, source):
    def check(record):
        if any(token in json.dumps(record, ensure_ascii=False) for token in (handle, source)):
            raise Stop('An install plan, selection or install record may still use this copy.')

    check(active)
    for name in ('staging', 'selections', 'attempt-selections'):
        for file in children(root / name, device):
            check(json.loads(regular_bytes(file, device, 1024 * 1024)))
    for base in (root / 'transactions', root / 'retired-preparations',
                 root.parent / 'jones-install-plan', root.parent / 'jones-manual-installs'):
        for folder in children(base, device):
            for file in children(folder, device):
                if file.name in ('advanced-state', 'previous-pair'):
                    for record in children(file, device):
                        if record.suffix == '.json': check(json.loads(regular_bytes(record, device, 1024 * 1024)))
                elif file.suffix == '.json':
                    check(json.loads(regular_bytes(file, device, 32 * 1024 * 1024)))
                elif file.suffix != '.lock' and file.name not in ('reserve.bin', 'recovery-reserve.bin', 'recovery-journal-reserve.bin'):
                    raise Stop('An unrecognized install record prevents proving the copy is unreferenced.')


def probe(command, *args):
    return subprocess.run([command, *args], check=True, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True, timeout=10).stdout


def old_copy(root, active, device, name):
    if not re.fullmatch(r'stage-[A-Za-z0-9]{6}', name): raise Stop('Use an exact stage directory name.')
    apps, attempts = root / 'apps', root / 'apps/attempts'
    for folder in (apps, attempts): owned(folder, device, stat.S_ISDIR, 0o077)
    attempt = attempts / name
    info = owned(attempt, device, stat.S_ISDIR, 0o077)
    if exists(attempt / 'completion.json'): raise Stop('This copy has completion evidence.')
    names = {path.name for path in children(attempt, device)}
    worker_path = attempt / 'worker.json'
    handle = next((item for item in names if re.fullmatch('[0-9a-f]{64}', item)), None)
    if handle is None or names != {handle, worker_path.name}:
        raise Stop('This copy has no exact recorded worker and payload.')
    copy = attempt / handle
    owned(copy, device, stat.S_ISDIR, 0o077)
    if exists(copy / 'completion.json'): raise Stop('This copy has completion evidence.')
    completed = apps / 'completed'
    if exists(completed): owned(completed, device, stat.S_ISDIR)
    if exists(apps / handle) or exists(completed / (handle + '.json')):
        raise Stop('A stage with this handle was already published.')
    worker = json.loads(regular_bytes(worker_path, device, 4096))
    source = worker.get('source')
    if type(worker.get('protocol')) is not int or worker['protocol'] != 1 or worker.get('handle') != handle or not isinstance(source, str) or not re.fullmatch('[0-9a-f]{40}', source):
        raise Stop('The worker record does not identify this copy.')
    no_stage_references(root, active, device, handle, source)
    for key, sign in (('pid', 1), ('processGroup', -1)):
        pid = worker.get(key)
        if type(pid) is not int or not 1 < pid <= 2147483647:
            raise Stop('The copy does not record a valid worker and process group.')
        try: os.kill(sign * pid, 0)
        except ProcessLookupError: continue
        raise Stop('The copy worker or its process group is still present.')
    boot = re.match(r'^\{\s*sec = ([1-9][0-9]*),\s*usec = [0-9]+\s*\}', probe('/usr/sbin/sysctl', '-n', 'kern.boottime'))
    if not boot or max(getattr(info, 'st_birthtime', 0), info.st_mtime, worker_path.lstat().st_mtime) >= int(boot[1]):
        raise Stop('The copy is not proved older than the current boot.')
    # Check the mount table before walking the tree, including mounts on the same device.
    # Darwin prints the mount point verbatim after " on ". Refuse ambiguous output.
    mounts = probe('/sbin/mount').splitlines()
    prefix = ' on ' + str(copy / 'mount')
    if (not mounts or '\n' in prefix or '\r' in prefix or
            any(not re.fullmatch(r'.+ on /.* \(.+\)', line) or prefix in line for line in mounts)):
        raise Stop('The absence of a mount below this copy could not be proved.')
    pending = [copy]
    while pending:
        path = pending.pop()
        parts = path.relative_to(copy).parts
        in_bundle = len(parts) > 1 and parts[0].endswith('.app')
        # Electron frameworks contain symlinks. Their own identity matters, and
        # the tree walk and rename never follow their targets.
        info = owned(path, device, lambda mode: stat.S_ISDIR(mode) or stat.S_ISREG(mode) or
                     (in_bundle and stat.S_ISLNK(mode)))
        if stat.S_ISDIR(info.st_mode): pending.extend(path.iterdir())
    return attempt


def cut_selection(root, active, device, name):
    if not re.fullmatch(r'[0-9a-f]{40}-[0-9a-f]{64}\.json', name) or name[:40] != active.get('sourceSha'):
        raise Stop('Use the exact selected-update filename for the installed build.')
    if active.get('transactionId') != 'bootstrap' or any(
            children(folder, device) for folder in
            (root / 'transactions', root / 'attempt-selections', root.parent / 'jones-manual-installs')):
        raise Stop('An install intent, journal or active update is present.')
    for folder in children(root.parent / 'jones-install-plan', device):
        if any(file.name.startswith('plan.json') for file in children(folder, device)):
            raise Stop('An install plan journal is present.')
    staging = root / 'staging'
    owned(staging, device, stat.S_ISDIR)
    selection = staging / name
    raw = regular_bytes(selection, device, 131072).decode('utf8')
    if not raw: return selection
    header = '{"schema":1,"source":"jones-actions"'
    if header.startswith(raw) or raw.startswith(header):
        try: json.loads(raw)
        except json.JSONDecodeError as error:
            tail = raw[error.pos:]
            if not tail or error.msg == 'Unterminated string starting at' or (
                    error.msg == 'Expecting value' and any(literal.startswith(tail) for literal in ('true', 'false', 'null'))):
                return selection
    raise Stop('The selection is not a recognizable cut-off update record.')


def move_aside(helper, manifest, operation, name, apply):
    root = manifest.parent / 'jones-updates'
    device = manifest.parent.lstat().st_dev
    owned(manifest.parent, device, stat.S_ISDIR)
    owned(root, device, stat.S_ISDIR)
    rescue = Rescue(helper, manifest, None)

    def candidate():
        if helper.bounded_native_json(manifest)[0] != rescue.active:
            raise Stop('The active install changed during recovery.')
        return operation(root, rescue.active, device, name)

    path = candidate()
    print('Move ' + path.name + ' aside into ' + str(root / 'rescue-kept') + '.')
    if not apply:
        print('Nothing was changed. Quit Jones Code, then run this again with --apply.')
        return 0
    lock = activation_lock(manifest, create=True)
    try:
        writers = rescue.quiet(initialize=False)
        try:
            path = candidate()
            kept = root / 'rescue-kept'
            kept.mkdir(mode=0o700, exist_ok=True)
            owned(kept, device, stat.S_ISDIR, 0o077)
            target = pathlib.Path(tempfile.mkdtemp(prefix='saved-', dir=kept)) / path.name
            rescue.move(path, target)
            helper.sync_parent(target.parent)
            helper.sync_parent(kept)
        finally: helper.release_writer_exclusion(writers)
    finally: os.close(lock)
    print('Preserved at ' + str(target))
    return 0


def activation_lock(manifest, create=False):
    path = manifest.with_name('jones-activation.lock')
    flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
    expected = b'jones-activation-lock-v1\n'
    if create:
        try: lock = os.open(path, flags | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError: lock = os.open(path, flags)
        else:
            os.write(lock, expected)
            os.fsync(lock)
    else:
        lock = os.open(path, flags)
    info = os.fstat(lock)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1 or os.pread(lock, 256, 0) != expected:
        raise Stop('The activation lock is unknown.')
    try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError: raise NotYet('The update is still running. Leave it alone and try again later.') from None
    return lock


def cut_short(path):
    record, _, rest = path.name.rpartition('.')
    return path.name.startswith('.jones-recovery-probe-') or (record in RECORDS and re.fullmatch('[0-9a-f]{32}', rest))


# The other files the app writes that way: the install record, a finished download and the update helper.
PUBLISHED = (('.', r'jones-active-install\.json'), ('jones-updates/staging', r'[0-9a-f]{40}-[0-9a-f]{64}\.json'), ('jones-updates', r'activate-v1-[0-9a-f]{64}\.py'))


def put_aside(root):
    """The preparations that were put aside. The helper writes a receipt in each one last."""
    folder = root.with_name('retired-preparations')
    found = sorted(folder.iterdir()) if folder.is_dir() and not folder.is_symlink() else []
    return [path for path in found if re.fullmatch('[0-9a-f]{64}', path.name) and path.is_dir() and not path.is_symlink()]


def leftovers(root):
    """What a write that was cut short leaves: a file beside its place, or a folder for trying out a file copy."""
    found = []
    for name, wanted in PUBLISHED:
        folder = root.parent.parent / name
        for path in sorted(folder.iterdir()) if folder.is_dir() and not folder.is_symlink() else []:
            if re.fullmatch(wanted + r'\.[0-9a-f]{32}', path.name) and path.is_file() and not path.is_symlink(): found.append(path)
    updates = [folder for folder in sorted(root.iterdir()) if not cut_short(folder)] if root.is_dir() else []
    for folder in [root] + updates + put_aside(root) + [update / name for update in updates for name in ('previous-pair', 'advanced-state')]:
        for path in filter(cut_short, sorted(folder.iterdir()) if folder.is_dir() and not folder.is_symlink() else []):
            trial = path.name.startswith('.jones-recovery-probe-')
            inside = sorted(path.iterdir()) if trial and path.is_dir() and not path.is_symlink() else []
            if path.is_symlink() or path.is_dir() != trial or any(item.name not in ('source', 'clone') or item.is_symlink() or not item.is_file() for item in inside):
                raise Stop('Unknown item in the update folder: ' + path.name)
            found += inside + [path]
    return found


def unfinished(helper, root):
    found = []
    for folder in sorted(root.iterdir()) if root.is_dir() else []:
        if cut_short(folder): continue
        if not re.fullmatch('[0-9a-f]{64}', folder.name) or folder.is_symlink() or not folder.is_dir(): raise Stop('Unknown item in the update folder: ' + folder.name)
        if present(folder / 'journal.json'):
            if helper.bounded_native_json(folder / 'journal.json')[0].get('phase') not in FINISHED: found.append(folder)
        elif not all(map(cut_short, folder.iterdir())): found.append(folder)
    return found


class Rescue:
    def __init__(self, helper, manifest, folder):
        self.helper, self.manifest, self.folder, self.steps = helper, manifest, folder, []
        self.active = helper.bounded_native_json(manifest)[0]
        if self.active.get('protocol') != 1 or self.active.get('owner') != 'desktop': raise Stop('The install record does not belong to the desktop app.')
        if folder is None:
            self.outcome = 'No update is unfinished, but the last write was cut short.'
            return
        if not present(folder / 'intent.json'):
            if present(folder / 'journal.json') or not present(folder / 'prepare-intent.json'): raise Stop('This update has no record of what it was installing.')
            self.outcome = 'The update had only been prepared. Nothing was changed.'
            cut = 'clear away the records it had not finished writing, and ' if self.half_written() else ''
            self.steps.append((cut + 'put the unused preparation aside', self.retire_preparation))
            return
        self.intent = helper.bounded_native_json(folder / 'intent.json')[0]
        self.journal = helper.bounded_native_json(folder / 'journal.json')[0] if present(folder / 'journal.json') else {'intent': self.intent, 'phase': 'intent'}
        if not helper.warm_intent_shape(self.intent) or self.intent['protocol'] != 1 or self.intent['transactionId'] != folder.name or self.journal.get('intent') != self.intent:
            raise Stop('The update record does not match its folder.')
        self.phase = self.journal.get('phase')
        if self.phase == 'blocked': self.phase = self.journal.get('phaseBeforeBlock')
        self.old, self.new = self.intent['expected'], self.intent['staged']
        self.app = pathlib.Path(self.old['appPath'])
        self.incoming = self.app.with_name(self.app.name + '.jones-incoming-' + folder.name)
        self.kept, legacy = helper.previous_bundle_paths(self.old)
        if present(legacy): raise Stop('An app copy from an older updater is in the way: ' + str(legacy))
        if helper.same_binding(self.active, self.old): self.plan_undo()
        elif self.active.get('transactionId') == folder.name and self.active.get('appDigest') == self.new['appDigest']: self.plan_finish()
        else: raise Stop('The install record names neither the earlier nor the new version of this update.')

    def is_app(self, path, wanted):
        return present(path) and not path.is_symlink() and path.is_dir() and self.helper.app_digest(path) == wanted

    def plan_finish(self):
        if not self.is_app(self.app, self.new['appDigest']): raise Stop('The update finished, but the installed app is not the new version.')
        self.outcome = 'The update had finished. The new version stays.'
        self.steps.append(('mark the update finished', lambda: self.close('resumed', 'The update had finished before it was cut off.')))

    def plan_undo(self):
        self.outcome = 'The update had not finished. The earlier version stays.'
        old = self.old.get('appDigest')
        if not isinstance(old, str): raise Stop('The earlier app has no recorded fingerprint.')
        if present(self.kept):
            if not self.is_app(self.kept, old): raise Stop('The kept copy of the earlier app is not intact.')
            if not present(self.app): self.steps.append(('put the earlier app back in Applications', self.return_app))
            elif self.is_app(self.app, self.new['appDigest']) and not present(self.incoming): self.steps.append(('swap the new app for the earlier one', self.swap_back))
            else: raise Stop('The app in Applications is neither the earlier nor the new version.')
        elif not self.is_app(self.app, old): raise Stop('The app in Applications is not the earlier version, and no kept copy was found.')
        pair, aside = self.folder / 'previous-pair', self.folder / 'advanced-state'
        if not present(pair / 'pair.json'):
            if self.steps or not self.helper.pre_effect_unchanged(self.old, self.folder, dict(self.journal, phase=self.phase)): raise Stop('There is no complete recovery copy, but the update went further than that.')
            # The app settles such an update itself when it starts, so it is recorded the same way.
            if self.journal.get('phase') != 'blocked': return self.steps.append(('mark the update undone', self.settle))
        elif self.phase not in BEFORE_FIRST_LAUNCH and not present(aside / 'retained.json'):
            self.helper.require_unretired_pair(pair)
            self.steps.append(('put the recovery copy of the database and settings back', self.resume_restore if present(aside) else self.restore))
        self.steps.append(('mark the update undone', lambda: self.close('rolled-back', 'The update was cut off; the earlier version was put back.')))

    def settle(self):
        answer = self.helper.settle_interrupted_activation(self.folder.name)
        if answer['status'] != 'settled': raise Stop('The update could not be marked undone: ' + str(answer.get('reason', answer['status'])))

    def half_written(self):
        """Only an update that has replaced nothing yet can spare a record. The helper judges any other fault."""
        found = []
        # Without a withdrawal nothing stops an update that was handed over, so the helper has to see those records.
        for path in (self.folder / name for name in WRITTEN_IN_PLACE if self.can_withdraw() or name not in HANDED_OVER):
            try: self.helper.bounded_native_json(path)
            except ValueError: found.append(path)
            except (OSError, self.helper.SelectionRefused): continue
        return found

    def retire_preparation(self):
        """The unfinished records step aside, and come back if the helper refuses. A cut leaves them where the next run clears them."""
        aside = [(path, self.folder.with_name(path.name + '.' + os.urandom(16).hex())) for path in self.half_written()]
        for path, spare in aside: os.rename(path, spare)
        try: self.retire_claim()
        except BaseException:
            for path, spare in aside:
                if self.folder.is_dir(): os.rename(spare, path)
            raise
        for _, spare in aside: spare.unlink()

    def can_withdraw(self):
        return self.helper.bounded_native_json(self.folder / 'prepare-intent.json')[0].get('preparationClaimProtocol') == 3

    def retire_claim(self):
        claim, raw, _ = self.helper.bounded_native_json(self.folder / 'prepare-intent.json')
        name, proof = self.folder.name, ()
        if self.can_withdraw():
            answer = self.helper.withdrawal_command(self.active, name, claim['stagedHandle'], claim['selectionPath'], claim['selectionSha256'], hashlib.sha256(raw).hexdigest())
            if answer['status'] != 'withdrawn': raise Stop('The preparation could not be withdrawn: ' + str(answer.get('reason')))
        else:
            # An older claim cannot be withdrawn. The helper then proves for itself that nothing runs any more.
            self.helper.release_writer_exclusion(self.writers)
            proof = (True,)
        self.put_aside(name, *proof)

    def put_aside(self, name, *proof):
        answer = self.helper.preparation_command('inspect-preparation', self.active, name, None, *proof)
        if answer['status'] == 'ready': answer = self.helper.preparation_command('retire-preparation', self.active, name, answer['planSha256'], *proof)
        if answer['status'] != 'retired': raise Stop('The preparation could not be put aside: ' + str(answer.get('reason')))

    def return_app(self):
        wrapper = self.helper.rollback_wrapper_identity(self.kept)
        self.helper.verify_rollback_signature(self.old, self.kept)
        os.rename(self.kept, self.app)
        self.helper.sync_parent(self.app)
        self.helper.remove_rollback_wrapper(self.kept, wrapper)

    def swap_back(self):
        self.helper.restore_bundle(self.old, self.incoming, self.kept)

    def restore(self):
        self.record('rollback-intent')
        self.helper.restore_pair(self.old, self.folder / 'previous-pair', self.folder / 'advanced-state', self.new)

    def resume_restore(self):
        """Finishes the helper's restore: every live file moves out before the first saved file moves in."""
        helper, pair, aside = self.helper, self.folder / 'previous-pair', self.folder / 'advanced-state'
        guard = self.folder / 'advanced-state-authority-guard.json'
        if present(guard) and helper.bounded_native_json(guard)[0].get('guard') != {'kind': 'absent'}: raise Stop('A store transfer was in progress.')
        if not present(guard): helper.durable(guard, {'protocol': 1, 'guard': helper.native_authority_transition(self.old, self.new, 'fence')}, True)
        saved = helper.bounded_native_json(pair / 'pair.json')[0]
        if saved.get('expected') != self.old or saved.get('stateScope') != 'database-settings': raise Stop('The recovery copy belongs to another update.')
        database = pathlib.Path(self.old['databasePath'])
        live = {'state.sqlite' + suffix: database.with_name(database.name + suffix) for suffix in ('', '-wal', '-shm')}
        wanted = ['state.sqlite' + suffix for suffix, had in saved['files'].items() if had] + [name for name, had in saved['settings'].items() if had]
        live.update((name, database.parent / name) for name in saved['settings'])
        if all(present(pair / name) for name in wanted):
            for path in live.values():
                if not present(path): continue
                if present(aside / path.name): raise Stop('Two copies of ' + path.name + ' are in the way.')
                self.move(path, aside / path.name)
            helper.sync_tree(aside)
        if any(present(pair / name) == present(live[name]) for name in wanted): raise Stop('The recovery copy is not complete.')
        for name in wanted:
            if present(pair / name): self.move(pair / name, live[name])
        helper.durable(aside / 'retained.json', {'protocol': 1, 'previous': self.old}, True)

    def move(self, source, target):
        os.rename(source, target)
        self.helper.sync_parent(source)
        self.helper.sync_parent(target)

    def record(self, phase, **fields):
        self.journal.update(fields, phase=phase)
        self.helper.durable(self.folder / 'journal.json', self.journal)

    def close(self, phase, message):
        # Newer helpers name the database files left behind, so the app's own cleanup can offer them.
        name_leftovers = self.helper.scope.get('set_aside')
        self.record(phase, message=message, **(name_leftovers(self.folder, self.old) if name_leftovers and phase == 'rolled-back' else {}))

    def quiet(self, initialize=True):
        """Nothing may have the database or profile open, and nothing may open them meanwhile."""
        try:
            if present(self.active['databasePath']): self.helper.prove_quiescence(self.active)
            return self.helper.acquire_writer_exclusion(self.active, initialize=initialize)
        except Exception as problem:
            if not any(text in str(problem) for text in ('still has open writers', 'database is locked')): raise
            raise NotYet('Jones Code is still open, even if only its error window shows, or another program has its database open. Quit it, wait a few seconds, then run this again.') from problem


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('--apply', action='store_true', help='do it; without this, only show it')
    parser.add_argument('--home', default='~/.t3', help='the Jones Code folder (default ~/.t3)')
    target = parser.add_mutually_exclusive_group()
    target.add_argument('--move-aside-copy', metavar='STAGE', help='preserve one proved interrupted app copy')
    target.add_argument('--move-aside-selection', metavar='FILE', help='preserve one cut-off selected-update record')
    choice = parser.parse_args()
    home = pathlib.Path(choice.home).expanduser()
    manifest = home.resolve() / 'runtime' / 'jones-active-install.json'
    if not manifest.is_file(): raise Stop('No desktop install record was found in ' + str(home) + '.')
    if choice.move_aside_copy is not None:
        return move_aside(Helper(manifest), manifest, old_copy, choice.move_aside_copy, choice.apply)
    if choice.move_aside_selection is not None:
        return move_aside(Helper(manifest), manifest, cut_selection, choice.move_aside_selection, choice.apply)
    lock = activation_lock(manifest)
    helper = Helper(manifest)
    root = manifest.parent / 'jones-updates' / 'transactions'
    folders, scraps = unfinished(helper, root), leftovers(root)
    unnoted = [path.name for path in put_aside(root) if not present(path / 'preparation-retirement-receipt.json')]
    if not folders and not scraps and not unnoted:
        print('No unfinished update was found. Open Jones Code as usual.')
        return 0
    if len(folders) > 1: raise Stop('More than one unfinished update was found.')
    rescue = Rescue(helper, manifest, folders[0] if folders else None)
    if scraps: rescue.steps.insert(0, ('clear away what a write that was cut short left behind', lambda: [path.rmdir() if path.is_dir() else path.unlink() for path in scraps]))
    if unnoted: rescue.steps.append(('finish the receipt of a preparation that was put aside', lambda: [rescue.put_aside(name) for name in unnoted]))
    print(rescue.outcome)
    for text, _ in rescue.steps: print('  - ' + text)
    if not choice.apply:
        print('Nothing was changed. Quit Jones Code, then run this again with --apply.')
        return 0
    rescue.writers = rescue.quiet()
    try:
        for _, act in rescue.steps: act()
    finally: helper.release_writer_exclusion(rescue.writers)
    print('Done. Open Jones Code.')
    return 0


if __name__ == '__main__':
    try: sys.exit(main())
    except Exception as problem:
        print('Stopped: ' + (str(problem) or type(problem).__name__) + '\n' + getattr(problem, 'advice', Stop.advice), file=sys.stderr)
        sys.exit(1)
