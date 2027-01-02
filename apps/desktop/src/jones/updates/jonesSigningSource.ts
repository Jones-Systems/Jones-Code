/** The native transaction carries this policy outside Electron before shutdown. */
export const jonesSigningSource = String.raw`
PRODUCTION_BUNDLE_ID = 'com.jonessystems.jonescode'
LEGACY_BUNDLE_ID = 'com.t3tools.t3code'
PRODUCTION_TEAM_ID = '2CUPSQS986'

def signing_bundle_id(app):
    with open(pathlib.Path(app) / 'Contents/Info.plist', 'rb') as stream:
        return plistlib.load(stream).get('CFBundleIdentifier')

def verify_production_signature(app):
    if signing_bundle_id(app) != PRODUCTION_BUNDLE_ID:
        raise RuntimeError('Production code identity differs; activation held.')
    requirement = ('identifier "' + PRODUCTION_BUNDLE_ID + '" and anchor apple generic '
        'and certificate 1[field.1.2.840.113635.100.6.2.6] exists '
        'and certificate leaf[field.1.2.840.113635.100.6.1.13] exists '
        'and certificate leaf[subject.OU] = "' + PRODUCTION_TEAM_ID + '"')
    for command in (
        ['/usr/bin/codesign', '--verify', '--deep', '--strict', '-R', '=' + requirement, str(app)],
        ['/usr/bin/xcrun', 'stapler', 'validate', str(app)],
        ['/usr/sbin/spctl', '--assess', '--type', 'execute', str(app)],
    ):
        result = subprocess.run(command, capture_output=True, text=True, timeout=120)
        if result.returncode != 0:
            raise RuntimeError('Production signature, notarization or sealed resources failed; activation held.')

def verify_signing_transition(expected, candidate):
    installed_id = signing_bundle_id(expected['appPath'])
    candidate_id = signing_bundle_id(candidate)
    if PRODUCTION_BUNDLE_ID not in (installed_id, candidate_id, expected.get('bundleIdentifier')):
        return
    if installed_id != PRODUCTION_BUNDLE_ID or candidate_id != PRODUCTION_BUNDLE_ID:
        raise RuntimeError('Signing identity transition requires exceptional owner bootstrap; ordinary update held.')
    verify_production_signature(expected['appPath'])
    verify_production_signature(candidate)

def verify_identity_bootstrap(expected, candidate):
    # The one identity change Jones Code supports, and only through its explicit owner command.
    if (expected.get('bundleIdentifier') != LEGACY_BUNDLE_ID or signing_bundle_id(expected['appPath']) != LEGACY_BUNDLE_ID
            or signing_bundle_id(candidate) != PRODUCTION_BUNDLE_ID):
        raise RuntimeError('The identity bootstrap only replaces ' + LEGACY_BUNDLE_ID + ' with ' + PRODUCTION_BUNDLE_ID + '; nothing was changed.')
    verify_production_signature(candidate)

def identity_bootstrap_record(intent):
    # No ordinary update crosses this identity change, so the two bundle IDs identify the record.
    expected, staged = intent.get('expected'), intent.get('staged')
    return (isinstance(expected, dict) and isinstance(staged, dict) and expected.get('bundleIdentifier') == LEGACY_BUNDLE_ID
            and staged.get('bundleIdentifier') == PRODUCTION_BUNDLE_ID)

def verify_rollback_signature(expected, retained):
    retained_id = signing_bundle_id(retained)
    if PRODUCTION_BUNDLE_ID in (expected.get('bundleIdentifier'), retained_id):
        if expected.get('bundleIdentifier') != PRODUCTION_BUNDLE_ID:
            raise RuntimeError('Retained signed rollback identity is not bound to this transaction.')
        verify_production_signature(retained)
`;

/**
 * The one-time switch from the legacy bundle ID to the signed production app. It runs the same
 * trial, commit and paired rollback as an automatic update, but the owner starts it. It has no
 * preparation receipts, because the running app did not prepare it, and it never invents them.
 */
export const jonesIdentityBootstrapSource = String.raw`
BOOTSTRAP_STORE = 'jones-identity-bootstrap'
BOOTSTRAP_FIRST_PORT = 3773

def bootstrap_listener(backends):
    # Keep the port paired devices already use: the one the stopping backend listens on.
    # This is an exact origin; launch() reads the port after its last colon.
    import socket
    ports = set()
    for pid in backends:
        result = subprocess.run(['/usr/sbin/lsof', '-nP', '-a', '-p', str(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], capture_output=True, text=True, timeout=30)
        for line in result.stdout.splitlines():
            port = line.rpartition(':')[2]
            if line.startswith('n') and port.isdigit() and int(port) >= BOOTSTRAP_FIRST_PORT: ports.add(int(port))
    if ports: return 'http://127.0.0.1:' + str(min(ports))
    for port in range(BOOTSTRAP_FIRST_PORT, 65536):
        try:
            for host in ('127.0.0.1', '0.0.0.0'):
                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe: probe.bind((host, port))
        except OSError: continue
        return 'http://127.0.0.1:' + str(port)
    raise RuntimeError('No local port is available for the trial; nothing was changed.')

def bootstrap_intent(plan, plan_path, plan_sha256, expected, transaction_id, clone_required):
    candidate = plan['candidate']
    app = pathlib.Path(candidate['appPath'])
    if asar_metadata(app / 'Contents/Resources/app.asar').get('startupGateProtocol') != STARTUP_GATE_PROTOCOL:
        raise RuntimeError('The candidate does not support the startup gate; nothing was changed.')
    roles = {process['pid']: process['role'] for process in discover_installed_processes(expected)['processes']}
    processes = [{'pid': proof['pid'], 'role': roles.get(proof['pid'])} for proof in plan['processes']]
    if not valid_process_roles(processes):
        raise RuntimeError('The plan does not capture exactly one Desktop main process and its backend; stage the installation again.')
    staged = dict({key: candidate[key] for key in ('version', 'sourceSha', 'sourceTree', 'appPath', 'executablePath', 'appDigest', 'bundleIdentifier')},
                  handle=plan_sha256, receiptPath=str(pathlib.Path(plan_path).resolve()), startupGateProtocol=STARTUP_GATE_PROTOCOL,
                  asarDigest=digest(app / 'Contents/Resources/app.asar'), executableDigest=digest(candidate['executablePath']))
    # The receipt path is part of the shared record shape. No receipt is written there.
    continuation = manifest_path.parent / 'jones-updates' / 'transactions' / transaction_id / 'continuation.json'
    return dict({'protocol': PROTOCOL, 'transactionId': transaction_id, 'expected': expected, 'staged': staged,
                 'continuationReceipt': str(continuation), 'processes': processes,
                 'listener': bootstrap_listener([process['pid'] for process in processes if process['role'] == 'backend'])},
                **({'stateRecovery': 'clone-required'} if clone_required else {}))

def bootstrap_set_aside(transaction):
    # The restored app's older updater cannot classify this record, so it leaves the update
    # history. The database copies inside stay until the owner removes them.
    store = manifest_path.parent / BOOTSTRAP_STORE
    store.mkdir(mode=0o700, exist_ok=True)
    retention_identity(store)
    target = store / transaction.name
    if os.path.lexists(target): raise RuntimeError('An identity bootstrap record already exists; both were preserved.')
    os.rename(transaction, target)
    sync_parent(transaction)
    sync_parent(target)
    return target

def bootstrap_relaunch(expected):
    try: launch(expected)
    except Exception as failure: return {'relaunch': 'failed', 'relaunchReason': str(failure)[:512]}
    return {'relaunch': 'started'}

def bootstrap_result(transaction_id, status, journal, **fields):
    result = {'protocol': 1, 'operation': 'identity-bootstrap', 'transactionId': transaction_id, 'status': status}
    if isinstance(journal.get('message'), str): result['message'] = journal['message']
    return dict(result, **fields)

def bootstrap_finish(transaction, expected, proofs):
    journal = read(transaction / 'journal.json')
    if journal['phase'] == 'resumed':
        return bootstrap_result(transaction.name, 'launched', journal, sourceSha=journal['intent']['staged']['sourceSha'],
                                previousBundle=journal['previousBundle'], pairedState=journal['pairedState'])
    if journal['phase'] != 'rolled-back':
        return bootstrap_result(transaction.name, 'held', journal, phase=journal.get('phaseBeforeBlock', journal['phase']))
    try: fields = {'recordPath': str(bootstrap_set_aside(transaction))}
    except Exception as failure: fields = {'recordPath': str(transaction), 'recordReason': str(failure)[:512]}
    # A refusal before shutdown leaves the old app running; only a stopped one is reopened.
    try: running = [alive(proof) for proof in proofs]
    except Exception: running = [True, False]
    if not any(running): fields.update(bootstrap_relaunch(expected))
    elif all(running): fields['relaunch'] = 'not-needed'
    else: fields.update(relaunch='skipped', relaunchReason='Jones Code may have stopped only partly. Quit it, then open it again.')
    return bootstrap_result(transaction.name, 'rolled-back', journal, **fields)

def identity_bootstrap(plan, plan_path, plan_sha256, expected, clone_required, control=None):
    control = {} if control is None else control
    control['processes'] = plan['processes']
    root = manifest_path.parent / 'jones-updates' / 'transactions'
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    for prior in sorted(root.iterdir()):
        # An interruption before the swap is settled by the old app when it starts.
        if not database_present(prior / 'journal.json'): continue
        journal = read(prior / 'journal.json')
        if journal.get('phase') == 'rolled-back' and identity_bootstrap_record(journal['intent']): bootstrap_set_aside(prior)
    transaction_id = uuid.uuid4().hex + uuid.uuid4().hex
    intent = bootstrap_intent(plan, plan_path, plan_sha256, expected, transaction_id, clone_required)
    transaction = root / transaction_id
    transaction.mkdir(mode=0o700)
    sync_parent(transaction)
    durable(transaction / 'intent.json', intent, True)
    control['transactionId'] = transaction_id
    activate(transaction / 'intent.json', migration_seconds=EXTENDED_TRIAL_READINESS_SECONDS, bootstrap=control)
    return bootstrap_finish(transaction, expected, plan['processes'])

def detached_identity_bootstrap(*arguments):
    # A closed terminal or Ctrl-C must not stop a recovery command halfway. The work runs in its
    # own session; an interrupt reaches it only as the owner's request to stop before commit.
    reader, writer = os.pipe()
    child = os.fork()
    if child == 0:
        status = 1
        try:
            os.close(reader)
            os.setsid()
            control = {}
            def owner_stop(*_):
                control['stopped'] = True
                if 'trial' in control: control['trial'].stopped = True
            for name in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP): signal.signal(name, owner_stop)
            try: result = identity_bootstrap(*arguments, control=control)
            except Exception as failure:
                result = {'protocol': 1, 'operation': 'identity-bootstrap', 'status': 'refused', 'message': str(failure) or type(failure).__name__}
                # Once its transaction exists, a failure no longer proves that nothing changed.
                if 'transactionId' in control: result.update(status='held', transactionId=control['transactionId'])
            status = 0 if result['status'] == 'launched' else 1
            try: os.write(writer, json.dumps(result).encode())
            except OSError: pass
        finally: os._exit(status)
    os.close(writer)
    def forward(*_):
        print('Asked the bootstrap to stop. It restores the previous app unless it already committed.', file=sys.stderr, flush=True)
        try: os.kill(child, signal.SIGINT)
        except ProcessLookupError: pass
    for name in (signal.SIGINT, signal.SIGTERM): signal.signal(name, forward)
    with os.fdopen(reader, 'rb') as stream: raw = stream.read()
    os.waitpid(child, 0)
    if not raw: return {'protocol': 1, 'operation': 'identity-bootstrap', 'status': 'held', 'message': 'The bootstrap ended without a result; run the install doctor to find its transaction.'}
    return json.loads(raw)

def restore_identity_bootstrap(transaction_id):
    # The owner's explicit way back when a trial was interrupted or its outcome was unknown.
    if not database_hex(transaction_id): raise RuntimeError('Pass the exact identity bootstrap transaction ID.')
    transaction = manifest_path.parent / 'jones-updates' / 'transactions' / transaction_id
    retention_identity(transaction)
    intent, _ = database_read(transaction / 'intent.json')
    journal = database_read(transaction / 'journal.json')[0] if database_present(transaction / 'journal.json') else {'intent': intent, 'phase': 'intent'}
    if not warm_intent_shape(intent) or intent['transactionId'] != transaction_id or not identity_bootstrap_record(intent) or journal.get('intent') != intent:
        raise RuntimeError('This transaction is not an identity bootstrap; nothing was changed.')
    expected, staged = intent['expected'], intent['staged']
    if (journal['phase'] in ('committed', 'resume-intent', 'resumed') or not same_binding(read(manifest_path), expected)
            or any(os.path.lexists(transaction / name) for name in ('commit-grant.json', 'resume-dispatched.json'))):
        raise RuntimeError('The identity change was committed; it is not restored automatically.')
    if discover_installed_processes(expected)['status'] != 'desktop-down':
        raise RuntimeError('Quit Jones Code completely, then run this restore again.')
    if journal['phase'] != 'rolled-back':
        if os.path.lexists(transaction / 'advanced-state') or os.path.lexists(transaction / 'advanced-state-authority-guard.json'):
            raise RuntimeError('An earlier state restore stopped partway; every copy was preserved for manual reconciliation.')
        stopped = journal.get('phaseBeforeBlock', journal['phase'])
        stable = pathlib.Path(expected['appPath'])
        incoming = stable.with_name(stable.name + '.jones-incoming-' + transaction_id)
        previous = recorded_previous_bundle(expected, journal)
        known = journal.get('rollbackDigest', expected.get('appDigest'))
        writers = acquire_writer_exclusion(expected)
        try:
            prove_quiescence(expected)
            if rollback_path_exists(previous):
                if known is None: raise RuntimeError('The original app generation is unproved; both apps were preserved.')
                verify_bundle_generation(previous, known)
                verify_rollback_signature(expected, previous)
                if os.path.lexists(stable):
                    if os.path.lexists(incoming): raise RuntimeError('Occupied trial bundle path; restore held.')
                    verify_bundle_generation(stable, staged['appDigest'])
                    restore_bundle(expected, incoming, previous)
                else:
                    wrapper = rollback_wrapper_identity(previous)
                    os.rename(previous, stable)
                    sync_parent(stable)
                    remove_rollback_wrapper(previous, wrapper)
            installed_bundle_digest(expected, known)
            release_recovery_reserve([dict(reserve) for reserve in journal.get('recoveryReserves', []) if os.path.lexists(reserve['path'])])
            # Before the swap was recorded the candidate never ran, so the live state is the old app's own.
            if stopped not in PRE_EFFECT_PHASES + ('paired', 'swap-intent'):
                candidate = staged
                if not os.path.lexists(staged['appPath']):
                    candidate = dict(staged, appPath=str(incoming), executablePath=str(incoming / pathlib.Path(staged['executablePath']).relative_to(staged['appPath'])))
                recovery_capacity_before_restore(expected, transaction / 'previous-pair')
                restore_pair(expected, transaction / 'previous-pair', transaction / 'advanced-state', candidate)
            journal = dict(journal, phase='rolled-back', message='The owner restored the previous app before commit.', **set_aside(transaction, expected))
            durable(transaction / 'journal.json', journal)
        finally: release_writer_exclusion(writers)
        discard_rolled_back_copy(expected, transaction, incoming)
    record = bootstrap_set_aside(transaction)
    return bootstrap_result(transaction_id, 'restored', journal, recordPath=str(record), **bootstrap_relaunch(expected))
`;
