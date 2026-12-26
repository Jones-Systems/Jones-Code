# Trial build artifacts

The **Linux CLI artifacts** workflow produces unsigned Linux x64 and arm64
archives for a headless server trial. These are GitHub Actions artifacts retained
for 30 days. They are not GitHub Releases, package publications, or a deployed
Jones-Code installation. Native GitHub-hosted Ubuntu 24.04 runners build each
architecture; the minimum compatible Linux environment is not yet established.

Main pushes build trial artifacts for each source change. For a manual trial, run the
workflow from Actions on the default branch, selecting the intended source ref. Pull requests touching the workflow or its selected build
inputs run it automatically. The narrow PR trigger validates packaging; main pushes build every source change. Check both architecture jobs and the source
commit in the run summary. PR runs build GitHub's merge ref; `SOURCE_COMMIT` records
the exact built commit, which may differ from the PR head.

Each successful job packages the executable, web client, resource monitor, and
native runtime dependencies, then extracts the archive and verifies `--version`
and a loopback HTTP response with an empty executable search path and isolated
home. No Node installation is required to run the resulting archive. The smoke
check does not prove provider login, remote access, or compatibility with a real
user database. Build and smoke scratch live inside the disposable runner workspace;
scoped script cleanup and the final always-run cleanup own their removal. GitHub
owns disposal of the runner if the job is forcibly terminated.

## Download and verify

Choose a successful run in **Actions → Linux CLI artifacts**, download the artifact
for your architecture, and unzip it into a new empty directory. Alternatively:

```bash
gh run download RUN_ID --repo Jones-Systems/Jones-Code \
  --name jones-code-cli-linux-x64-RUN_ID-RUN_ATTEMPT--VERSION --dir ./jones-code-trial
cd ./jones-code-trial
sha256sum --check SHA256SUMS
cat SOURCE_COMMIT
```

Replace the placeholders with the run's identifiers and preview version; use `arm64` on an ARM host.
Confirm the recorded source matches the intended workflow checkout. Checksums
detect download corruption; these unsigned archives have no independent signature.

## Isolated manual trial

Only run a build whose source you trust. On a separate approved test environment,
extract the archive and run it in the foreground with a new, empty home. Replace
`VERSION` with the preview version in the archive filename. Choose an unused
loopback port; this example uses 47991.

```bash
tar -xzf t3-VERSION-linux-x64.tar.gz
mkdir trial-home
env -i PATH=/usr/bin:/bin HOME="$PWD/trial-home" \
  T3CODE_HOME="$PWD/trial-home" \
  "$PWD/t3-VERSION-linux-x64/t3" serve \
  --host 127.0.0.1 --port 47991 --no-browser
```

Stop this foreground process with Ctrl-C. Keep the extracted tree together because
the executable needs its adjacent files. The trial directory and its home are
owned by the person running the trial; retain them only as long as needed and
remove only that exact directory after stopping the trial. Do not copy credentials
or real user state into this first smoke trial.

Versions use `BASE-preview.YYYYMMDD.RUN_ID.RUN_ATTEMPT`, where `BASE` is the
checked-in server package version. Both the CLI channel parser and desktop build
recognize that preview form. The archive retains T3 branding. Each workflow run
stamps its own run ID, so the Linux CLI, Mac CLI and Mac desktop builds of one
commit carry different versions; compare hosts by the recorded source commit and
tree, not the version string. Rebuilding a commit produces a new version. These Actions
outputs do not create GitHub Releases or populate a release channel: download
another successful workflow artifact for subsequent trials. Once an artifact
expires it cannot be downloaded again, so keep any build needed for rollback or a
later install in a retained local copy. Upstream installers and release discovery
remain separate from these Jones trial workflows: `scripts/install.sh` and
`scripts/install.ps1` resolve `pingdotgg/t3code` Releases and install upstream
T3 Code, never a Jones build. On a Jones preview runtime, `t3 update` refuses a
version-only release update.

Publishing this workflow does not authorize a VPS service restart, installation,
replacement of an active binary, or use of the real T3 home. Those steps need a
separate decision covering the target, state backup, rollback, and verification.

## Mac CLI artifact

The separate **Mac CLI artifact** workflow builds a headless Apple Silicon CLI
archive on a GitHub-hosted `macos-15` runner and asserts the runner is `arm64`.
It runs only through manual dispatch: no main push or pull request starts it.
Once this workflow policy has been reviewed and a native run is authorized,
select the intended source ref in Actions. A successful job packages
`t3-VERSION-darwin-arm64.tar.gz`, then extracts it and runs `--version` and a real
loopback server with an empty `PATH` and an isolated home. Its build and smoke
scratch use the exact workspace directory `.artifact-cli-mac-scratch`; scoped
script cleanup and the always-run job cleanup own removal, with disposable-runner
teardown covering forced termination.

Download the successful run's 30-day artifact into a new empty directory and
verify it on a Mac:

```bash
gh run download RUN_ID --repo Jones-Systems/Jones-Code \
  --name jones-code-cli-mac-arm64-RUN_ID-RUN_ATTEMPT--VERSION --dir ./jones-code-mac-trial
cd ./jones-code-mac-trial
shasum -a 256 -c SHA256SUMS
cat SOURCE_COMMIT
cat ARTIFACT.json
```

Confirm the source, version, architecture, checksum, and run identity before an
approved isolated foreground trial. Use the manual trial procedure above with
`t3-VERSION-darwin-arm64.tar.gz` and its matching extracted directory, keeping all
adjacent runtime files together. The archive builder ad hoc signs the CLI and
native dependencies. `ARTIFACT.json` records `signing: "ad-hoc"`, `signed: false`,
and `notarized: false`: `signed` means publisher-authenticated signing, which ad
hoc signing does not provide. There is no Developer ID identity, notarization,
GitHub Release, or release feed.

Workflow source alone proves no successful native artifact. A successful smoke
run would establish native archive startup and loopback serving, but not
Gatekeeper acceptance, provider login or work, private pairing, installed service
startup, boot behavior, or host rollout. Those require separately authorized
native evidence. Publishing this manual workflow does not authorize dispatch or
installation.

## Mac desktop artifact

The companion **Mac Desktop Artifact** workflow builds an Apple Silicon
DMG on `macos-15`. It runs on main pushes, a nightly schedule (04:45 America/New_York)
and manual dispatch, and on matching pull requests whose
base is `main` or `work/jones-rebuild/staging` and whose head belongs to the same repository. Other dependency-base
pull requests do not trigger this workflow;
use a separate manual run for DMG evidence when needed. Download it the same way
as the CLI artifacts, but its artifacts are retained for only 7 days, not 30.
The artifact name is
`desktop-mac-arm64-RUN_ID-RUN_ATTEMPT--VERSION`. Confirm the source revision in its run
summary and downloaded `SOURCE_COMMIT`/`ARTIFACT.json`. After downloading into an empty directory on a Mac, verify:

```bash
shasum -a 256 -c T3-Code-VERSION-arm64.dmg.sha256
hdiutil verify T3-Code-VERSION-arm64.dmg
```

The build stamps the exact source commit and tree and checks the packaged
`app.asar/package.json` for the matching version, source and startup-gate protocol.
The app retains its native update helper and install-time startup handshake.
Artifact production does not run the retired legacy bootstrap or offline
preparation producer, and no source, worker or lockfile byte pin controls whether
the DMG can be built. The workflow verifies the DMG container, writes its SHA-256
checksum and checks the shipped app's signature from a read-only mount; it does
not launch the packaged app against user state.

The build seals the whole `Jones Code.app` with an ad hoc signature
(electron-builder's `identity: "-"`), without hardened runtime or a secure
timestamp. The run fails, and uploads no DMG, unless
`codesign --verify --deep --strict` passes on the mounted app and its signature
is ad hoc, with no team identifier or certificate. The DMG container itself is
not signed. `ARTIFACT.json` records `signing: "ad-hoc"`, `signed: false` and
`notarized: false`: `signed` means publisher-authenticated signing, which ad hoc
signing does not provide. Earlier builds can carry only Electron's linker
signature on the main executable and fail strict verification.

The workflow requests ad hoc signing with `T3CODE_DESKTOP_MAC_ADHOC_SIGN=true`
on a runner with no signing identities. electron-builder searches the keychain
for an identity whose name contains `-` before it falls back to ad hoc, so set
the variable only on a Mac whose keychain holds no Developer ID or Mac Developer
identity. The build refuses it for signed or non-Mac builds.

The DMG has no Developer ID signing or notarization. A valid ad hoc signature,
container and checksum do not establish Gatekeeper acceptance or successful
application launch. Download and verification alone install nothing.

To update a Mac where Jones Code is already installed and adopted, use
**Install status** in the app, as described in
[Updating Jones Code](../user/updating.md#install-status). It downloads the
newest green main build, verifies it, keeps recovery material and activates it.
Do not drag a newer DMG over an adopted install: the startup fence described
below refuses it. A first install on a Mac without Jones Code, Gatekeeper
changes, launching against a real T3 home outside the updater, and replacing an
installation by hand each require a separate approved plan. This page does not
define a verified first-install procedure.

After an approved manual install, [clear any old Install status plan](../user/updating.md#clear-an-old-plan-after-a-manual-install)
from the Laptop. The closure review shows the running build on each reachable
machine selected in the old plan.

### Installed Mac desktop facts

These facts hold for the DMG above and affect any install or update plan:

- The DMG is named `T3-Code-VERSION-arm64.dmg`, but it contains `Jones Code.app`
  with bundle identifier `com.t3tools.t3code`. Upstream T3 Code builds, such as
  `T3 Code (Nightly).app` from the upstream installers or Homebrew cask, use the
  same identifier. Launch Services can then route `t3code://` links and app
  lookups to either app. If both are installed, verify which app Launch
  Services selects before using those links or lookups.
- In one observed laptop trial, Gatekeeper rejected an earlier build. First
  launch there required a deliberate local override. Gatekeeper behavior for
  a quarantined copy of the sealed preview is unverified.
- There is no Electron or Squirrel update feed. Packaged preview builds use the
  Jones updater instead (`apps/desktop/src/updates/DesktopUpdates.ts`). It
  checks 15 seconds after launch and then every 4 minutes, on the fixed
  `jones-main` channel. It offers successful main-branch runs of this workflow
  with green CI, read through the GitHub CLI. The updater only downloads and
  installs when you choose to, and it does not install on quit.
- The Jones updater needs several things on the laptop. `gh` must be installed
  and authenticated in the login-shell `PATH`. A missing CLI reports
  `gh-missing`; an authentication failure reports `authentication-required`.
  `/usr/bin/python3` runs the activation helper. The
  app must run from a stable, writable Applications folder: updates are refused
  from a mounted DMG, an App Translocation path, or a temporary directory.
- On a packaged install that already has `userdata/statev2.sqlite` and
  `userdata/environment-id`, the Jones updater adopts the install. It records
  the admitted generation in `$T3CODE_HOME/runtime/jones-active-install.json`
  (default `~/.t3`). For builds containing the startup fence, ordinary startup
  is refused when the version or source differs from that record or an
  activation transaction requires reconciliation. A qualified activation trial
  can start with its matching trial descriptor in an allowed transaction phase.
  On a refusal, the startup fence
  (`packages/shared/src/jones/nativeWriterFence.ts`) shows a **Jones Code could
  not start safely** dialog with `Startup refused (<code>)` and a link to
  [If an update fails](../user/updating.md#if-an-update-fails), whose
  [If Jones Code refuses to start](../user/updating.md#if-jones-code-refuses-to-start)
  section explains each code.
  It also prints the reason to stderr, prefixed `Jones Code refused native
  startup:`, and exits with status 1. For example, a `writer-mismatch` refusal
  prints `The native writer does not match the admitted source generation.`
  Copying a newer build containing this fence over an adopted install does not
  update its admission record, so that build refuses to start. Use the Jones updater or the
  [native helper's manual-install route](../../apps/desktop/src/jones/updates/jonesNativeHelperSource.ts)
  (`--inspect-manual-install` and `--manual-install`) with an approved,
  hash-bound plan; [the fleet update runbook](./fleet-update.md#laptop-manual-install)
  stages that plan from a verified artifact. To see a startup refusal while no Jones Code process is
  running, use this terminal command:

  ```bash
  "/Applications/Jones Code.app/Contents/MacOS/Jones Code"
  ```

  Never edit the admission record or transaction files to get past the fence.

  Manual installs default to clone-required recovery when the state and the
  application are on the same APFS volume: the
  [staging script](./fleet-update.md#laptop-manual-install) writes
  `"stateRecovery": "clone-required"` into the hash-bound plan and prints
  inspect and apply commands with `--require-clone`, before any `--` or
  remainder arguments. Inspect must report `stateRecovery: clone-required`;
  older helpers reject the flag. Use `clone-or-copy`, which budgets a full
  state copy because `cp -c` can fall back to copying, only when they are on
  different volumes. Automatic updates budget the same full copy. Clone-required
  recovery uses `clonefile(2)` for the database, WAL/SHM and
  required settings, and holds installation before app replacement if a clone
  fails. Its budget is the candidate app's full size on the application volume
  plus 256 MiB per distinct volume involved. The reserve is physically allocated
  before shutdown and released after a recorded launch; a held installation
  retains recovery capacity. Launch does not establish application health. A
  retained clone can grow toward a full copy as the live files change.

- An Install whose native preparation never reached the backend leaves only a
  preparation claim. A held claim blocks Install, Discard and manual install.
  The updater now shows the cause and releases the claim when evidence proves
  that no request is still pending. That evidence is a recorded backend
  refusal, or a recorded requester that has exited. If the hold message asks
  for recovery, quit Jones Code first. Then run the native helper's
  `--inspect-preparation TRANSACTION --quiescent` route. If it reports `ready`,
  run `--retire-preparation TRANSACTION --plan-sha256 PLAN --quiescent` with
  the reported plan hash. Both routes refuse while a writer is active, or once
  any dispatch record exists. Retirement deletes nothing. It moves the
  transaction to `runtime/jones-updates/retired-preparations/` and writes a
  receipt there.

- A native helper can stop the old writers and then refuse before taking a
  recovery snapshot. A `blocked` journal still holds normal startup; its error
  message alone does not prove recovery is safe. The explicit
  `--reconcile-running REQUEST --plan-sha256 REQUEST_SHA256` operator route
  accepts `preSwapPreparationRecovery` in its request, containing the exact
  `transactionId`, `journalSha256`, and `intentSha256`, alongside the usual
  `manifestSha256` and independently verified `observed` binding. It requires
  unchanged old app bytes, the matching incoming candidate, stopped writers,
  writer exclusion, and no snapshot, swap or candidate-startup evidence. A
  successful result marks only that transaction `rolled-back` and preserves
  its artifacts. It does not launch or install an app. Changed or ambiguous
  evidence remains held; never edit journal phases to clear the fence.

- A successful activation keeps the replaced bundle at
  `runtime/jones-rollbacks/GENERATION/Jones Code.app` under the Jones Code home.
  The rollback store has a `.metadata_never_index` marker to keep its bundles
  out of Spotlight results. Bundle swaps use atomic renames, so the runtime
  and stable app must be on the same volume. Recovery and retention still
  recognize the legacy `Jones Code.app.jones-previous-GENERATION` sibling.
  Staging uses a `Jones Code.app.jones-incoming-TRANSACTION` sibling so the swap
  stays atomic. Once an update records `rolled-back`, the helper removes that
  transaction's own copy before reopening the app. A blocked or interrupted
  update, a failed removal, or a rollback by an older helper can still leave one
  as recovery material.
  Use the recovery and retention commands to check references before removing it.

- To permanently retire selected backup SQLite files while preserving the live
  database, settings copies, `pair.json` bytes, receipts, journals and apps, use
  the source helper's explicit database retirement route. Select each finished
  backup as `--snapshot manual:ID` or `--snapshot warm:ID`; unresolved recovery,
  cold maintenance, unknown payloads and a busy activation lock hold the action.
  Both actions require an existing activation lock; inspect creates nothing.
  Use a reviewed source commit with green required CI. Materialize it on an
  Apple Silicon Mac with Node 24 and Python 3.9 or newer, without installing or
  restarting the app:

  ```sh
  WT=/absolute/path/to/reviewed/worktree
  S=$(mktemp -d "${TMPDIR:-/tmp}/jones-db-retire.XXXXXX")
  node --input-type=module -e '
  const [src, dir] = process.argv.slice(1);
  const { pathToFileURL } = await import("node:url");
  const fs = await import("node:fs");
  const { jonesNativeHelperSource: source } = await import(pathToFileURL(src).href);
  fs.writeFileSync(dir + "/helper.py", source, { flag: "wx", mode: 0o700 });
  ' "$WT/apps/desktop/src/jones/updates/jonesNativeHelperSource.ts" "$S"
  /usr/bin/python3 -I -B "$S/helper.py" --manifest "$HOME/.t3/runtime/jones-active-install.json" \
    --inspect-database-retirement --snapshot manual:ID --snapshot warm:ID
  /usr/bin/python3 -I -B "$S/helper.py" --manifest "$HOME/.t3/runtime/jones-active-install.json" \
    --retire-database-snapshots --snapshot manual:ID --snapshot warm:ID --plan-sha256 PLAN
  ```

  Substitute the exact IDs and the plan hash returned by inspect. The execute
  command deletes only the approved `state.sqlite`, `state.sqlite-wal` and
  `state.sqlite-shm` files in those backups. This is irreversible: those
  generations can no longer restore their database. After `uncertain`, inspect
  again; resume with the same selection and hash only when inspect reports
  `ready` with `reconciliation: true`. A repeated completed action returns
  `retired`. Restore refuses on a marker or publication scratch file; current
  retention readers hold until the marker is bound and retired. Older restore
  and warm-payload inventory guards also reject these extra files. Retain the
  JSON results, then remove the exact
  scratch helper and directory (`rm "$S/helper.py"; rmdir "$S"`). Report
  observed free space separately from logical bytes: shared clone blocks and
  local snapshots can make physical reclaim much smaller.

## Public Connect configuration and provenance

All three trial workflows copy the tracked `.env.example` before compiling. It contains
public production Clerk and relay identifiers documented in
[T3 Connect](../internals/t3-connect.md); no credential
or signing material is supplied. Process variables still override those public
inputs. The web client and bundled server embed them; the desktop main process
also embeds the publishable key. An existing bundle reused with `--skip-build`
requires separately recorded public-configuration provenance.

Each workflow uploads `ARTIFACT.json` with repository, built source commit,
version, platform, architecture, artifact filename, SHA-256, run/attempt and
public configuration source. CLI jobs upload `SHA256SUMS` and `SOURCE_COMMIT`;
Mac desktop jobs upload the DMG checksum and `SOURCE_COMMIT`. Compare all three identities
before using an artifact. The source stamp records the committed Git tree even
when build-only package versions have changed the workspace; it refuses a checkout
whose HEAD differs from `GITHUB_SHA`. Public build configuration, archive/container
verification, publisher-authenticated signing, binary login and peer connection are separate checks;
these workflows leave login and peer connection explicitly untested. Select the artifact for the target host's architecture.

A future Jones release needs an approved exact source/tag, distinct version,
per-platform archives, `SHA256SUMS`, source descriptors and desktop update assets
(including ZIP/update metadata where required). Trial artifacts expire and do not
constitute a release feed. Installing or updating each host separately requires
an approved binary/state/service envelope, a consistent state snapshot and a
retained compatible prior binary plus prior state. Preserve the desktop profile
and saved connection data separately from server state. Repointing a launcher
alone does not prove a compatible state rollback.
