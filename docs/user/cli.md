# CLI reference (`t3`)

The `t3` command runs and manages T3 Code servers, background services, remote access, threads, workflows, and diagnostics. Run `t3 --help` or `t3 <command> --help` for full flags.

See [Install T3 Code](./install.md#command-line) for installation (`curl -fsSL https://t3.codes/install.sh | sh`, `irm https://t3.codes/install.ps1 | iex`, or `npx t3@latest`).

## Running and connecting

| Command                  | Description                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `t3 [path]` / `t3 start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `t3 serve`               | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `t3 app [path]`          | Open a directory as a project/thread in the running desktop app.                                                                 |
| `t3 up`                  | Interactive setup for remote access (T3 Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `t3 connect`             | Manage T3 Connect (`t3 connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                     |
| `t3 status`              | Show how other devices can reach this host (`--json`).                                                                           |
| `t3 pair`                | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |

## Background service and updates

| Command               | Description                                                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3 service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `t3 update [version]` | Update `t3` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                    |
| `t3 install`          | Install this version as the `t3` command. To install the background service, run `t3 service install`.                                              |
| `t3 uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.t3/userdata` and `service.env`).                                        |

## Threads, projects, and workflows

| Command       | Description                                                                                                                                                                                                                                                 |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3 thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--local`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t3-thread). |
| `t3 profile`  | Manage [sidebar profiles](./sidebar-profiles.md#manage-profiles-from-the-cli-or-an-agent) with `list`, `create`, `rename`, `recolor`, `reorder`, `delete`, `assign` and `unassign`. Supports `--json` and `--environment-id`.                               |
| `t3 project`  | Manage projects on the host (e.g. `t3 project add <path> --track <folder>`).                                                                                                                                                                                |
| `t3 workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                                      |

## Environments, auth, themes, and policy

| Command          | Description                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3 environment` | Name this environment on every device (`t3 environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `t3 auth`        | Manage pairing codes, sessions, and T3 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                |
| `t3 theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                   |
| `t3 settings`    | Read and change server settings (`list`, `get <key>`, `set <key> <value>`, `reset <key>`). See [Change settings](#change-settings).                                                   |
| `t3 errors`      | See errors that happened on a running server, or report one. See [Recorded errors](#recorded-errors).                                                                                 |
| `t3 policy`      | Validate, inspect, sign, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`).                               |

### Change settings

`t3 settings` changes the settings saved on a running server. Open apps follow
the change without a restart. Agents can do the same with their settings tools.

```sh
t3 settings list --writable-only
t3 settings get sidebarButtons
t3 settings set sidebarButtons '{"bar":["pullRequests","usage","prompts"],"more":["requests","wrapped"],"hidden":["uiVariations"]}'
t3 settings reset sidebarButtons
t3 settings set unattendedUpdates '{"enabled":true,"timeZone":"America/Detroit"}'
```

Add `--environment-id <id>` to change a linked computer, or `--project <id>` for
a project's own value. A key and value set one setting; `--patch` takes a JSON
object and sets several.

`sidebarButtons` is the bar at the bottom of the sidebar, in order: `bar` shows
in the bar, `more` in its More menu, and `hidden` nowhere. Include all three. The
buttons are `pullRequests`, `usage`, `uiVariations`, `requests`, `prompts` and
`wrapped`. A button you leave out returns to its usual place. The app reads this
from the computer it runs on or signs in to, so change it there.

`unattendedUpdates` is the [overnight install](./updating.md#install-updates-overnight)
switch and window: `enabled`, `windowStart`, `windowEnd` (24-hour `HH:MM`) and `timeZone`.
Fields you leave out keep their value. Nothing installs until a time zone is set.

### Recorded errors

A running server keeps a list of errors that really happened: threads that could
not start, and switches of provider, model or account that failed. Stopped runs,
usage limits, and failures that work again within 10 minutes are left out, so an
error shows about 10 minutes after it happened. Nothing starts an agent until
you ask for a fixer.

To see the list in the app, open **Settings → Jones Code → Error Desk**, or
choose **Open Error Desk** in the command palette. **Report this error**, in the
palette and on a failed thread's notice, shows the exact text before it is saved.

On a Mac it also records Superwhisper recordings whose words never reached a
thread, and a recordings folder that is missing or that macOS keeps closed. It
keeps the reason and the thread, never the words, title or folder. A lost
recording waits at least 10 minutes, in case attaching it again brings its
words, and shows when you next return to the app or end a recording. Recordings
you cancel in Jones Code are left out. Cancelling in Superwhisper itself looks
the same as a deleted recording, so that one is kept
with the verdict `unknown`.

```sh
t3 errors list
t3 errors show <incident-id>
t3 errors report "The sidebar froze after I renamed a project" --code sidebar_freezes
t3 errors start <incident-id>
t3 errors link-pr <incident-id> https://github.com/<owner>/<repo>/pull/<number>
t3 errors link-pr <incident-id> <pull-request-url> --merged <full-commit-id>
t3 errors dismiss <incident-id>
t3 errors status
```

`start`, like **Start fixer** in the app, opens one new thread in the Error Desk
workstream. It tries one fix. It is told to merge a standard fix, to ask you
first when the fix changes how Jones Code works, touches settings, stored data,
sign-in or safety checks, or is large, and not to install anything.
It uses the model your saved model mode picks for repairs, or the server's
default model when the computer has no saved mode, and an account with usage
left. It refuses, and says why, when a fixer is already working, a pull request
is open, a fix has merged, the error was dismissed or needs a person, or no account has usage left.
To try again after a fixer stops, settle or archive its thread first.

Repeats of one error add to its count. Reports group by `--code`, or by their
wording without one. Paths, links, addresses and IDs are removed from a report,
but leave other private details out. To stop recording, run
`t3 settings set errorDesk '{"mode":"off"}'`; `record` turns it back on.

Name the commit on `main` once a fix has merged, and the list shows whether the
fix works:

| State                    | Meaning                                                                      |
| ------------------------ | ---------------------------------------------------------------------------- |
| `merged_waiting_install` | The running version is not known to contain the fix. Repeats only count.     |
| `installed_watching`     | The running version contains it, and real use is being counted.              |
| `verified_installed`     | The same path worked 10 times. One success in 3 days is enough for a switch. |
| `unproven`               | 14 days passed without enough real use to tell.                              |
| `regressed`              | The error returned with the fix installed. A new incident needs you.         |

The server asks GitHub through `gh` whether a version contains the fix, once for
each version. A development build has no known commit, so it proves nothing.

## Diagnostics and maintenance

| Command                 | Description                                                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `t3 doctor`             | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read.              |
| `t3 browser setup`      | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.                |
| `t3 browser open <url>` | Open an HTTP or HTTPS URL with optional `--profile <id-or-name>`, `--thread <id>`, `--strict`, `--system` and `--json`. |
| `t3 browser status`     | Show browser state for the current thread or `--thread <id>`. Supports `--json`.                                        |
| `t3 browser tabs`       | List tab IDs, profiles, engines and control state for the current thread or `--thread <id>`. Supports `--json`.         |
| `t3 browser profiles`   | List profile IDs and names, including the default. Supports `--json`.                                                   |
| `t3 app profile`        | Record what keeps the running desktop app's main window busy (`--seconds 10`, `--json`).                                |
| `t3 trace summary`      | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                                          |
| `t3 triage`             | Launch Claude Code, Codex, or Antigravity in your terminal with the T3 triage playbook.                                 |
| `t3 feedback`           | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`).              |

In a thread terminal (`T3CODE_THREAD_ID` set), or with `--thread` or `--strict`,
`t3 browser open` requires the thread browser. A failed open exits nonzero.
If the outcome is `unknown`, check `t3 browser tabs` for that thread before
retrying. Use `--system` to open directly on the host. Outside a thread,
opening a URL without a profile or `--strict` uses the host browser.
