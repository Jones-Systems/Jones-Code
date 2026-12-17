---
name: test-t3-mobile
description: Test T3 Code's native iOS and Android app through its Device panel and typed device tools. Use for mobile verification, native-client builds, Metro launch, and mobile pairing against isolated development state.
---

# Test T3 Mobile

## Open the device

Call `device_list`, then `device_open` with the selected host and device IDs.
T3 boots the device and shows its live stream in the Device panel. Follow its
returned `quickStart`. Launch or relaunch the app with `device_open_app`, get
element refs with `device_snapshot`, and interact with `device_press`,
`device_fill`, and `device_scroll`. Use `device_screenshot` to inspect the screen.
For actions outside the typed tools, such as pairing deep links, alerts,
settings, recording, and install, use the exact returned `agentDevice.command`.

If T3 device tools or the selected device are unavailable, report the blocker
and stop verification. Do not install or switch to another automation system.

## Use an isolated backend

Reuse this task's healthy backend. Otherwise run `vp run dev` from the
repository root, retain its terminal session, and read the actual backend port
from the dev-runner output. Use the worktree's ignored `.t3` state. Never run
against `~/.t3/userdata`. The Browser panel is not required for this workflow.

Test with meaningful project and thread data. Read the shared
[SQLite fixture reference](../test-t3-app/references/sqlite-fixtures.md) only
when inspecting or seeding SQLite. Stop the test server before fixture writes.

## Launch T3 Code Dev

From the checkout being tested on the selected device host, run:

```bash
vp run mobile:install <ios|android> <device-id>
```

The command checks the installed client and the local and shared caches for
the checkout's native fingerprint. A matching installed client is already
ready, and a cache hit supplies the matching artifact for installation. The
device ID can be omitted when exactly one local device is booted.

On a cache miss, prepare the matching fingerprint on a build-capable linked
host from the checkout being tested. Start preparation before opening the
Device session so the build can finish before the lease starts.

```bash
vp run mobile:install <ios|android> --prepare
```

Use the session's Android ABI in both commands (default `x86_64`, or
`--abi arm64-v8a` for an ARM device). When the required fingerprint is known,
pass `--expect-fingerprint <fingerprint>` to preparation.

Install the prepared client through the Device session from the directory in
which you opened it. Use the session ID and the `--config` path from
`device_open`'s `targetArgs`.

```bash
vp run mobile:install <ios|android> --session <s> --config <file>
```

Add `--metro <url>` to launch the installed client against Metro.

For the Nitro UI client (`apps/mobile-nitro`), add `--app nitro` to the same
commands instead of building it with Xcode or Gradle. It installs
`com.t3tools.nitrotrial.dev` (Android: `com.t3tools.nitrotrial`); run
`vp run start` in `apps/mobile-nitro` and pass the dev server as launch
arguments: `-NitroUIDevServerURL <url>` on iOS, `--es NitroUIDevServerURL <url>`
on Android (`--metro <url>` does this for a session).

Start `vp run dev:client` from `apps/mobile`, or reuse a healthy Metro belonging
to this checkout. Open its printed development-client URL with AgentDevice
`open com.t3tools.t3code.dev <url>` and all returned target arguments.
The device must be able to reach both Metro and the isolated backend.
Append `&disableAutoLaunch=1&disableFab=1` to the development-client URL query
when developer chrome would obscure screenshots or taps; the SDK 58 dev client
applies these preferences before the app loads.

## Pair and verify

Use the helper from the repository root, with the returned executable and target
arguments stored in `agent_device_command` and the Bash array
`agent_device_target_args`:

```bash
.agents/skills/test-t3-mobile/scripts/pair-client.sh \
  <server-port> <base-dir> <device-reachable-backend-origin> \
  "$agent_device_command" "${agent_device_target_args[@]}"
```

It issues a fresh credential and opens T3 Code Dev's existing pairing route
through AgentDevice. For a backend on the device host, use
`http://127.0.0.1:<server-port>` on iOS or `http://10.0.2.2:<server-port>`
on Android. For a remote backend, use its reachable origin.

Confirm the intended projects appear, exercise the affected flow, and capture
evidence using the common format in
[capture-ui-evidence](../capture-ui-evidence/SKILL.md). Record the candidate
revision, native-client and served-backend build correspondence, device and
platform, actual viewport/scale/theme, fixture, action/readback, and coverage
limits. Distinguish interaction states in one build from two source builds.
Retain the app and environment while iterating. At teardown, remove
the disposable connection, close the AgentDevice session, call `device_close`,
and stop only your backend and Metro processes.

## Publish mobile PR evidence

Use `mobile-showcase` or `mobile-audit` as the import source with
`--dir <capture-dir>`. The following commands use `agent-device` with a
standalone Device session screenshot. Repeat `--file` for additional frames.

```sh
vp run visuals:import --source agent-device --mode single-revision --file <screenshot.png> --sha <SHA> --out <bundle>
vp run visuals:publish --bundle <bundle> --pr <N>
vp run visuals:verify --pr <N> --bundle <bundle>
```

For a source comparison, pass `--mode source-diff` with paired manifests or
capture directories from two revisions. Open the published images and play
any recordings in the PR.
