# Remote access

On the host, [install and sign in to an agent](./install.md#providers) and keep the computer awake. Install the [mobile app](./install.md#mobile-app), use [app.t3.codes](https://app.t3.codes) or open T3 Code on another desktop.

## T3 Connect

1. On the host, sign in under **Settings → Sharing & access** and enable **T3 Connect**. On a server run `t3 up` as your normal user, choose T3 Connect and follow the printed sign-in link on any device. Verify with `t3 status`.
2. Sign in to the same account on the other device. Check **Settings → Environments** for the host. If it fails, open [Details](./t3-connect-troubleshooting.md).
3. Keep the desktop app open or install the [background service](./background-service.md) for unattended use. On Windows and Linux with a system tray, **Settings → Labs → Keep running in tray** lets you close the last window.

To leave a host out on one device, switch it off or remove it under **Settings → Environments**.
A removed host stays removed there until you add it again or sign out.

### Add a machine without signing in on it

Run `t3 connect --for you@example.com` on the new host. **Verify the address first. Its owner can take control of this machine.** In your signed-in account menu → **T3 Connect**, compare the code with the terminal before choosing **Add machine**. Use `t3 connect request status` or `t3 connect request cancel`. Repeat if expired.

Rename a host in **Settings → Environments** or run `t3 environment name "Big Box"`.

### Approve new devices

By default any device signed into your account can connect. Enable **Require approval for new devices** in **Settings → Sharing & access**. Approve the code within ten minutes from an existing device or run `t3 auth connect-device approve <code>` on the host.

### More machines with T3 Chat

Free T3 Connect accounts can link up to **3 host machines** (phones and browsers don't count). Link a paid T3 Chat account from your account menu → **T3 Chat → Link T3 Chat** to raise the limit to **10** (Pro) or **100** (Premier).

## Pair over a LAN or private network

No account required. Only use plain HTTP on a trusted network. **Keep pairing links and codes private.**

1. On desktop enable **Settings → Sharing & access → Network access**, restart and create a one-time pairing link. On a CLI host use `t3 up --lan` or `t3 serve --lan` in the foreground, then `t3 pair`.
2. On the phone add an environment and choose **Scan QR code** or paste the link, then connect. On a computer open the pairing URL. For plain HTTP use the direct URL since [app.t3.codes](https://app.t3.codes) needs HTTPS.
3. After 30 days of inactivity, pair again. For a lost link, [revoke it and any unknown sessions](#manage-or-revoke-access) before making another.

### Reach one machine several ways

A host can have several routes, including SSH and T3 Connect. On a Jones host you can opt in to
direct Connect routes by setting `T3CODE_CONNECT_DIRECT=true`. The app tries the last working
route first unless you reorder routes, and can move to a better route once it connects.

Desktop and mobile prefer direct LAN or Tailscale routes when reachable. **Even with T3 Connect, an automatic LAN route can use unencrypted HTTP.** On untrusted networks, disable direct Connect routes, turn off desktop **Network access** or [bind the background service to loopback](./background-service.md#local-network-access).

On a trusted network, allow T3 Code through Windows Firewall if prompted. In **Settings → Environments**, use **Add route** or reorder routes. A route discovered through Connect still depends on that login. Choose **Pair directly** while connected for independent authentication. Signing out or switching accounts removes Connect routes from this device.

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
- **CLI**: Run `t3 serve --tailscale-serve` or `t3 pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

## Desktop-managed SSH

Choose **Settings → Environments → Add environment → SSH** and enter a host or SSH alias. For Duo or 2FA on macOS/Linux enable SSH `ControlMaster` and connect from a terminal first.

- On Linux x64/arm64 or Apple silicon macOS, the host downloads its runtime using `curl` or `wget` and `tar`. Without internet, preinstall the exact `t3` version requested on the host's `PATH` or use a previously cached matching release. Check `ssh user@host 'sh -lc "t3 --version; command -v claude codex"'`.
- Opening desktop on the host can replace the SSH server using the same T3 home and interrupt work. Revoke sessions under **Sharing & access**.

## Browser on a remote environment

On desktop use **Servers** or **Forwarded ports** in the command palette to forward a remote port to localhost. On mobile long-press a localhost link or choose **Open on this device**. Turning off **Settings → Sharing & access → Preview tunnel** on the host disables both. Streamed tabs still work.

### Browser host setup

The first streamed tab downloads about 120 MB of Chromium. On minimal Linux or Ubuntu 23.10+, run `sudo t3 browser setup` once to install libraries, fonts and the sandbox profile. Run T3 Code itself as a regular user.

## Link another environment

To let agents work across machines, open **Settings → Environments → Linked environments → Link** on the source. Select the target and access level. Links are one-way unless you choose **Also link … back**. They don't chain and expire after 30 idle days.

The link and thread permissions both limit access. Below Full access, agents can modify only threads they start and skip project setup scripts. Prefer HTTPS or Tailscale. For a private LAN IP over plain HTTP, put the exact IP in `NO_PROXY` to keep credentials out of proxies. An encrypted link won't fall back to plain HTTP.

### Read a linked machine's threads

Open a remote thread link to follow it read-only. Choose **Connect to interact** for files or actions.

Choose **Read only** when linking to let agents retrieve thread history without starting work.
You grant access separately in each direction. A receiving machine can revoke a link in
**Settings → Sharing & access**. **Forget** removes it locally.

An agent can also hand a task to a linked machine with `delegate_task`: it runs
there as an ordinary thread, in the project with the same repository (or the
one `target.projectId` names), and this thread wakes with its result when it
ends, as for any delegated task. It keeps following the task across restarts
and after you renew the link. Stopping such a task here no longer reaches a
machine whose link was renewed since it started; stop its thread there instead.
If the other machine revokes the link, or the link is removed here, the task
fails with that reason.

If a link expires while a thread here is waiting for an answer from a thread
there, it keeps waiting and gets the answer after you link again. Forgetting the
link here, or revoking it there before it expires, ends the wait without an
answer.

### Share thread worktrees with a linked machine

On the machine that holds the worktrees, open **Settings → Environments →
Linked environments → Inbound worktree access**. Find the paired machine.
Choose **Excluded projects** to keep particular projects private, then turn on
**Allow reading thread worktrees (read-only)**. An existing pairing appears
after it next connects.

The peer can then ask for a thread's Git status, changes, or files, including
checkouts used by its subagents. For example, ask your VPS agent to show the
uncommitted changes for a specific thread on your laptop. The laptop applies its
Git ignore rules and withholds protected file paths. Turn the switch off to
revoke access. A new pairing starts with worktree reading off.

From the destination, an agent with local full access in Default mode can use
`t3_work_fetch` to copy a linked thread's snapshot into a new local Git
worktree. The destination project must have the same origin repository and
already contain the shared base commit. Pick a descendant checkout with its
`checkoutId` from `t3_work_status`. The copy keeps the original commits and
restores staged and unstaged changes separately. Set `includeWorkingTree` to
`false` for a committed-only copy. The source thread and checkout stay live.

The transfer reports exclusions and supports bundles up to 50 MiB. Protected
names are redacted. Excluded files already tracked at the shared base can
appear as staged removals in the copy. If an unpushed commit contains an
excluded or unsupported file, the snapshot is refused so the original
history remains intact.

### Jones Code: evaluate and review incoming requests

When linked computers can send work to each other, the receiving computer can
have a model screen each incoming request before it starts. Screening is off
until you turn it on, separately for each computer.

On the receiving machine, open **Settings → Connections → Background remote
evaluation**. Choose the provider account, model and options, then enable
evaluation. Each environment has its own selection; it runs independently of
the model used by a conversation.

Passing requests run as ordinary Jones Code tasks with the receiving
workspace's normal tools, permissions and provider settings. A request that
needs review waits for your decision. Open **More → Requests** in the sidebar or a
request notification, expand the request, then **Approve** or
**Deny**. An approval releases that exact request. For an ordinary message or
new task you can also approve that thread's later messages for a period of time.
Requests that screening finds risky, or cannot finish screening, always ask
again, even during that period, and can only be approved one at a time. When the
period ends, the next message asks you again. If you revoke access instead, later
messages wait under **Requests → Blocked** without a notification. Linked agents and MCP
question-response tools cannot approve these holds. New remote instructions
are evaluated separately; cancellation remains available while a request waits.

The evaluator runs without task tools. Qualified Claude instances and managed
Codex instances with ChatGPT authorization support evaluation. CLI-backed Codex
instances are excluded because their public integration cannot disable all task
tools. An existing CLI login does not automatically authorize managed Codex.
Settings lists configured instances that cannot be selected, with the reason each one reports.

If evaluation fails or is interrupted, the request remains held as an evaluator
service failure. New failures include a reason such as a timeout, account-access
problem or invalid response. Older holds may contain only a generic reason;
changing the evaluator does not retry or release them.
This warning does not establish that the machine has no evaluator providers.

Changing screening and reviewing requests require an owner session on the
receiving environment: that machine's own Jones Code app or signed-in browser. A
working linked connection does not grant that permission. From another computer,
Settings shows whether each one screens requests, without controls to change it.
If it can't tell, it says why instead of guessing. A computer running an older
version doesn't report its status until it is updated.

Agents can use `t3_requests_list` and `t3_requests_read` for request status on
their own environment. On a linked receiver, the tools show records associated
with that authenticated link. These reads omit prompts, paths, credentials,
and owner labels.

Use `t3 requests list --view all` in the receiving machine's local CLI. Use
`t3 requests inspect <request-id>` to get the current revision and receiving
environment ID, then supply both values to `label`, `dismiss`, or `restore`
with `--revision` and `--environment`. Dismiss hides eligible completed entries
from the inbox and preserves their history. Use `--view dismissed` to find them
again. Decide held requests in the app and use Requests to investigate uncertain
launches.

Screening is a heuristic, and does not change normal
execution after a pass or the link's underlying access grant. Revoke the link
in Connections to remove its access.

### Continue a thread on another machine

Update both machines. Finish or stop subagents. On an idle thread choose **Continue on another machine** from the menu (long-press on mobile), select the destination and confirm. Choose **Add project and move** to clone a missing project.

The original becomes read-only. Recent messages travel with the thread. Recreate scheduled tasks on the destination.

- **Git** needs a commit. A new worktree receives unpushed commits, edits and new files. Ignored files stay behind. Push first for transfers over 50 MB. An already checked-out branch gives you a detached checkout. A divergent destination branch can block the move.
- Commit and push submodule edits and changed Git LFS content first. Commit parent gitlink changes or avoid **Skip** on the destination. Stage LFS renames, copies and deletions. LFS files arrive as pointers and need Git LFS and a trusted endpoint. LFS inside submodules can't move.
- **No project** allows 10,000 entries and 50 MiB. Ignored files, `.env` variants and `node_modules` stay behind. Links, nested repositories, special files and incompatible names can block transfer.
- Subagent threads stay behind. Check the report for leftover work and `t3code/moved/…` branches. If limited by the link, open the destination and choose **Make it a normal thread** to lift those restrictions.

## Manage or revoke access

In **Settings → Sharing & access** filter to the intended host first. Changes can affect every displayed environment. Revoke unused links and each session for a lost device. **Sign out all other clients** also ends unused pairing links and incoming machine links.

Use `t3 pair --scope orchestration:read` to limit access. Repeat `--scope` for additional permissions. Re-pair to change them. **Account → T3 Connect → Deregister** or `t3 connect unlink` removes the host from Connect. Separately paired devices retain access.

For remote-only desktop use, disable **Settings → Environments → Local environment**.

## Guest links

Enable **Settings → Labs → Guest links** and T3 Connect on the online host. Choose **Share with guest** in the thread menu. The link works in one browser for 24 hours without sign-in.

**Guests see messages, files, reasoning and command output.** They can't browse the workspace or answer approvals. Review each proposed message and attachment before choosing **Send** (runs with the thread's permissions) or **Dismiss**. Choose **Stop sharing** in the thread or **Settings → Sharing & access → Shared threads** to revoke.

## Mobile notifications

Sign in to Connect on the phone and each host. Direct pairing alone doesn't deliver push alerts. Enable **Settings → Sharing & access → Publish agent activity** on each host (shares titles, models and status with the relay) and **Settings → Notifications → Device Notifications** on the phone.

Ordinary alerts are muted in the foreground. Android needs Google Play services. Reopen after a force-stop and check system **Agent alerts**. Enable **Live Activity Updates** on iOS, **Agent Live Updates** on Android 16+ or **Ongoing Agent Activity** on older Android.
