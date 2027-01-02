# Production macOS signing

Production desktop signing is a separate, fail-closed build mode. Development
and unsigned preview builds retain `com.t3tools.t3code`. The owner-approved
production identity is `com.jonessystems.jonescode`, Developer ID team `2CUPSQS986`.
Identity approval settles the source mapping. Workflow activation, signing,
installation and the identity bootstrap remain separate owner actions; this
source does not enable them or enroll credentials.

The `macos-signing` GitHub environment must restrict deployment to `main` in
`Jones-Systems/Jones-Code`. Review that environment before enabling the workflow.
Set its `JONES_MACOS_PRODUCTION_ID` variable to the approved identity only during
a separately authorized signing setup. Both manual runs and main push builds
require `JONES_MACOS_SIGNING_ENABLED=true` at repository scope. Keep it unset
through partial credential enrollment; missing credentials are not the activation
control. A manual run signs the exact canonical main event commit and accepts
no input ref. Production artifacts retain the existing preview-version convention
for source/run provenance; the production artifact name and workflow are distinct.
An admitted installed production bundle selects only that production workflow.
Legacy callers retain preview discovery; unknown IDs fail closed. Main push runs and
manual runs on main are both updater candidates, and either needs exact main CI to pass.
Pull requests and fork/branch dispatches cannot enter the signing job.

Required environment secrets:

- `MACOS_SIGNING_CERTIFICATE_P12_BASE64`
- `MACOS_SIGNING_CERTIFICATE_PASSWORD`
- `APPLE_NOTARY_API_KEY_P8_BASE64`
- `APPLE_NOTARY_KEY_ID`
- `APPLE_NOTARY_ISSUER_ID`

The importer takes P12 bytes and their password through stdin into
Security.framework. It never passes a real password to `security -P`, `-p` or
`-k`. The exclusively created job keychain uses an intentionally empty password;
its directory is private and its search-list preimage is restored in cleanup.
The private notary key is a temporary 0600 file. Public key/issuer identifiers
and that file's path are arguments to `notarytool`; private bytes are not.
Only the DMG or CLI tarball, checksum and public provenance are uploaded.
Interrupted hosted jobs rely on runner disposal as the final cleanup boundary;
do not reuse a runner with an interrupted credential operation.

Signing uses hardened runtime, secure timestamps and distinct stable component
identifiers. The app is notarized and stapled before packaging. Missing signing
or notary prerequisites fail production without an ad-hoc fallback. Developer ID
renewal within the same Team preserves the identifier/team requirement; a Team
change needs an explicit migration and fresh consent.

### Entitlements

The hardened runtime denies an unclaimed capability without asking. Production
builds therefore claim the set in
`scripts/jones/signing/hardened-runtime.entitlements.plist`: JIT, unsigned
executable memory, disabled library validation, Apple Events, camera and audio
input. The app and its nested helpers all claim it, because macOS checks each
process against its own signature. A passkey build uses its own file for the app
and keeps this one for the helpers. Ad-hoc builds claim nothing new.

## Production CLI archives

The same protected job has fixed `desktop` and `cli` targets. Its CLI artifact is
`jones-code-cli-mac-production-arm64-<run>-<attempt>--<version>`. The desktop
artifact name and updater mapping remain unchanged; the credential-free
`artifact-cli-mac.yml` workflow retains its existing development behavior.

The CLI executable uses `com.jonessystems.jonescode.cli`. Every shipped Mach-O
file is inventoried from its header, including helpers without familiar suffixes.
Nested files get distinct stable identifiers beneath the CLI namespace and are
signed before `t3`. The existing CLI entitlement file is retained, and nested
code preserves its entitlements. OpenAI-owned native binaries and symlinked
payloads are refused rather than brought into Jones signing scope.

Production requires the expected Developer ID identity and team, job keychain,
and complete notary configuration. Each component's requirement, identifier,
team, hardened runtime and timestamp are checked. A ZIP of the complete staged
distribution, including native dependencies and web assets, is submitted and must
receive `Accepted`. The shipped archive remains `tar.gz`; payload hashes reject
changes between submission and packaging. ZIPs and bare CLI executables are not
stapled. Their notarization ticket is available through Apple's online lookup.

The temporary ZIP is removed on success or command failure. The fixed target
shares the job keychain/private-file cleanup described above; runner disposal
remains the final boundary after abrupt job cancellation. Hosted source checks
exercise a credential-free CLI archive and smoke test, while synthetic tests
exercise production commands and failure cleanup. These checks do not prove a
real Developer ID signature or notarization. Production CLI updater selection,
Mac Mini/launchd installation, and consent continuity require their own
qualification and are outside this source slice.

## Optional native browser passkeys

Baseline Developer ID signing does not require Clerk RP domains, a provisioning
profile or Apple's browser-passkey capability. It retains the baseline's absence
of `t3codeWebAuthn` metadata. General Clerk authentication/passkeys are unchanged.

To opt in, set `JONES_MACOS_NATIVE_PASSKEYS=enabled`, provide environment secret
`MACOS_PROVISIONING_PROFILE_BASE64`, and public configuration
`T3CODE_CLERK_PUBLISHABLE_KEY` or `T3CODE_CLERK_PASSKEY_RP_DOMAINS`. The profile must
cover the production Team and application ID, Associated Domains, the exact
`.webauthn` keychain group and browser-passkey capability. Incomplete or mismatched
configuration fails; it never silently switches back to baseline. Apple profile
issuance and Clerk/RP readiness are separate prerequisites for that opt-in.

## Installation and recovery

No source change here grants Full Disk Access or other macOS consent. The existing
`t3code-v2` userData path and Jones state remain unchanged. An identity migration
requires the owner-run bootstrap below; the ordinary updater and ordinary manual
installs reject legacy-to-production identity changes.

For production bundles, native activation validates the Developer ID requirement,
sealed resources, Gatekeeper assessment and stapled ticket before renaming the
active bundle. Retained rollback bundles are checked again before restoration.
Ad-hoc, tampered, wrong-team and wrong-ID bundles are refused. Routine rollback
is between compatible signed generations; legacy ad-hoc recovery is exceptional
owner-directed bootstrap recovery. Existing provenance, writer exclusion and
paired-state recovery remain required.

### Switch the laptop once to the signed app

The bootstrap replaces an installed `com.t3tools.t3code` with a signed
`com.jonessystems.jonescode` build. It is a separate owner action for each
machine. It needs a production artifact from the signing workflow whose source
commit contains the bootstrap and is newer than the installed build.

1. Run steps 1 and 2 of the
   [laptop manual install](./fleet-update.md#laptop-manual-install) with the
   signing workflow's run ID, and add the flag:

   ```sh
   node scripts/jones/updates/stage-laptop-manual-install.ts \
     --run-id SIGNING_RUN_ID --expect-source SOURCE_SHA --allow-identity-bootstrap
   ```

   Staging accepts only an artifact that records this workflow on `main`, a
   signed and notarized app, and the production bundle ID and team.

2. Run the printed inspect command. It changes nothing, and reports `ready` only
   after the Developer ID requirement, Gatekeeper and the stapled ticket pass.

3. Run the printed apply command from Terminal, outside Jones Code. macOS asks
   for the login password, because the signed app is a new reader of the
   `t3code Safe Storage` item. Enter it and click **Always Allow**. The trial
   waits up to 30 minutes.

The apply command stops the app, clones the database and settings, swaps the app
and starts the signed one in a held trial. It commits only after that app proves
its identity, its backend and the existing state. Its `status` is one of:

- `launched`: the switch is committed. The previous app and database are kept as
  a recovery pair. There is no automatic way back after this point.
- `rolled-back`: the previous app and database are back, and the previous app is
  reopened if it had been stopped. Ctrl-C before commit ends here too.
- `refused`: nothing was changed.
- `held`: the outcome could not be proved, so nothing more was touched. Quit
  Jones Code, then restore with the same `helper.py`:

  ```sh
  /usr/bin/python3 -I -B HELPER --manifest ~/.t3/runtime/jones-active-install.json \
    --restore-identity-bootstrap TRANSACTION_ID
  ```

  Use the same command if the Mac restarted or lost power during apply. The
  transaction ID is the newest directory in
  `~/.t3/runtime/jones-updates/transactions`. The restore refuses a committed
  switch, a running app and a restore that already stopped partway. For a cut right
  after the commit, or a restore that stopped partway, use the
  [rescue tool](../../scripts/jones/updates/rescue-laptop-update.py), which reads the
  same record and shows its plan before it acts.

Each undone attempt moves to `~/.t3/runtime/jones-identity-bootstrap/`, because
the previous app's updater cannot read it. It can contain a full database copy,
which nothing cleans up; remove it by hand once the switch has succeeded.

After the switch:

- macOS treats the signed app as new, so it can ask again for permissions such as
  Full Disk Access, the microphone, or the default app for `t3code://` links.
- Later signed updates keep one identity, so the keychain approval should last.
  Confirm that on the first signed update.
- Automatic cleanup of older staged updates stops at this one record and keeps
  them.

ChatGPT helper policy remains outside this slice. Source tests
with stubbed signing commands do not establish cryptographic acceptance, actual
notarization, app launch, or consent continuity. Qualify those on the first
trusted signed artifact before installation.
