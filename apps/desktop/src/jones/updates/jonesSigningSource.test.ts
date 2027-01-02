// oxlint-disable effecttsgo/node-builtin-import -- Isolated synthetic Python transaction; signing commands are stubbed and never access a keychain.
import * as NodeChildProcess from "node:child_process";
import { expect, it } from "vite-plus/test";
import { jonesNativeHelperSource } from "./jonesNativeHelperSource.ts";

const definitions = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()")[0];

it.each([
  "valid",
  "wrong-team",
  "adhoc",
  "tampered",
  "not-notarized",
  "wrong-id",
  "legacy-bootstrap",
  "rollback",
  "rollback-tampered",
  "rollback-adhoc",
])("native signing admission: %s", (scenario) => {
  const result = NodeChildProcess.spawnSync("python3", ["-", scenario], {
    input: `${definitions}
import tempfile
from types import SimpleNamespace
scenario = sys.argv[1]
with tempfile.TemporaryDirectory(prefix='jones-signing-test-') as temporary:
    root = pathlib.Path(temporary).resolve()
    active, incoming = (root / name for name in ('active.app', 'incoming.app'))
    manifest_path = root / 'runtime' / 'jones-active-install.json'
    manifest_path.parent.mkdir(mode=0o700)
    expected = {'appPath': str(active), 'generation': 'bootstrap', 'bundleIdentifier': PRODUCTION_BUNDLE_ID}
    previous, _ = previous_bundle_paths(expected)
    rollback = scenario.startswith('rollback')
    if rollback:
        prepare_rollback_root(previous, active)
        previous.parent.mkdir(mode=0o700)
    for app in ((active, previous) if rollback else (active, incoming)):
        (app / 'Contents').mkdir(parents=True)
        identifier = PRODUCTION_BUNDLE_ID
        if scenario == 'wrong-id' and app == incoming: identifier = 'com.other.app'
        if scenario == 'legacy-bootstrap' and app == active: identifier = 'com.t3tools.t3code'
        with open(app / 'Contents/Info.plist', 'wb') as stream: plistlib.dump({'CFBundleIdentifier': identifier}, stream)
        (app / 'marker').write_text('previous.app' if app == previous else app.name)
    commands = []
    def command(argv, **kwargs):
        commands.append(argv)
        if argv[0] == "/usr/bin/codesign":
            assert argv[argv.index("-R") + 1].startswith("="), "codesign -R requires literal source prefix"
        selected = str(previous if rollback else incoming) == argv[-1]
        invalid = selected and ((scenario in ('wrong-team', 'adhoc', 'tampered', 'rollback-tampered', 'rollback-adhoc') and argv[0] == '/usr/bin/codesign') or (scenario == 'not-notarized' and 'stapler' in argv))
        return SimpleNamespace(returncode=1 if invalid else 0)
    subprocess.run = command
    try:
        if rollback: restore_bundle(expected, incoming, previous)
        else: swap_bundle(expected, incoming, previous)
        assert scenario in ('valid', 'rollback'), 'invalid signing state reached swap'
        assert (active / 'marker').read_text() == ('previous.app' if rollback else 'incoming.app')
    except RuntimeError:
        assert scenario not in ('valid', 'rollback')
        assert (active / 'marker').read_text() == 'active.app', 'refusal moved active bundle'
    for command in commands:
        if command[0] == '/usr/bin/codesign':
            assert '--deep' in command and '--strict' in command
            requirement = command[command.index('-R') + 1]
            assert '2CUPSQS986' in requirement and PRODUCTION_BUNDLE_ID in requirement
            assert '1.2.840.113635.100.6.1.13' in requirement
`,
    encoding: "utf8",
    timeout: 10_000,
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
});

it.each(["valid", "unsigned", "not-notarized", "wrong-id", "already-signed", "ordinary"])(
  "identity bootstrap admission: %s",
  (scenario) => {
    const result = NodeChildProcess.spawnSync("python3", ["-", scenario], {
      input: `${definitions}
import tempfile
from types import SimpleNamespace
scenario = sys.argv[1]
with tempfile.TemporaryDirectory(prefix='jones-signing-test-') as temporary:
    root = pathlib.Path(temporary).resolve()
    active, incoming = (root / name for name in ('active.app', 'incoming.app'))
    manifest_path = root / 'runtime' / 'jones-active-install.json'
    manifest_path.parent.mkdir(mode=0o700)
    installed = PRODUCTION_BUNDLE_ID if scenario == 'already-signed' else LEGACY_BUNDLE_ID
    expected = {'appPath': str(active), 'generation': 'bootstrap', 'bundleIdentifier': installed}
    previous, _ = previous_bundle_paths(expected)
    for app, identifier in ((active, installed), (incoming, 'com.other.app' if scenario == 'wrong-id' else PRODUCTION_BUNDLE_ID)):
        (app / 'Contents').mkdir(parents=True)
        with open(app / 'Contents/Info.plist', 'wb') as stream: plistlib.dump({'CFBundleIdentifier': identifier}, stream)
    checked = set()
    def command(argv, **kwargs):
        assert argv[-1] == str(incoming), 'The ad-hoc installed app has no signature to check'
        checked.add(argv[0])
        return SimpleNamespace(returncode=int((scenario == 'unsigned' and argv[0] == '/usr/bin/codesign') or (scenario == 'not-notarized' and 'stapler' in argv)))
    subprocess.run = command
    try: swap_bundle(expected, incoming, previous, bootstrap=scenario != 'ordinary')
    except RuntimeError:
        assert scenario != 'valid'
        assert signing_bundle_id(active) == installed and incoming.exists(), 'refusal moved a bundle'
    else:
        assert scenario == 'valid', 'invalid signing state reached swap'
        assert signing_bundle_id(active) == PRODUCTION_BUNDLE_ID and signing_bundle_id(previous) == LEGACY_BUNDLE_ID
        assert checked == {'/usr/bin/codesign', '/usr/bin/xcrun', '/usr/sbin/spctl'}
`,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  },
);
