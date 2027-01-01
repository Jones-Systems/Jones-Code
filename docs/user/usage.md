# Usage and limits

Open **Usage** (`mod+u`) and enable **Show in Usage** for each provider you want scanned under **Settings → Providers**. This allows reading local history and, for some providers, sign-in data. Costs estimate API prices and can differ from your bill. `/wrapped` shows your year.

Scanned history defaults to 92 days. Change `usageHistoryRetentionDays` in `userdata/settings.json`. Views cover up to 90 days.

- **Cache savings** compare the price of cached input with the full input price. A provider can report the total charge even when those rates are missing. Usage then shows **Unavailable** for savings. A partial amount covers only the cached input with known rates.

## Read usage from the CLI

Run these commands on the machine hosting your T3 Code server. Each prints one JSON object for the running local environment. Use `--base-dir /path/to/t3-home` or `T3CODE_HOME` to select another local server.

```sh
t3 usage limits
t3 usage tokens
t3 usage cost --since 2026-09-01 --until 2026-09-26
```

`limits` reads cached quotas, counts duplicate accounts once, and reports remaining percentages, reset times, and when each account was checked. HTTP quotas appear under `quotaSources`. Check `notices` for failed readings. The command never refreshes providers or spends reset credits.

Dates are inclusive UTC. Check `unpricedRecords` for missing prices and `accessRequests` for providers awaiting permission.

## Custom model prices and filtering

- **Custom prices & model mapping**: Open the environment dropdown on **Usage → Model prices** (or click **Set price** on an unpriced model) to set USD per million input/output/cache tokens, or set **Map to** to merge a preview/alias model ID into a target model's totals.
- **Filter models**: Add `usageModelFilter` to `<t3-home>/userdata/settings.json` (applied before **Map to**):

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Subscription limits

**Usage → Limits** pools subscription quotas per provider across connected environments and hubs (deduplicating the same account signed in on multiple machines).

- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card.
- **Reset credits**: Click an account segment/row to inspect plan details and redeem banked Codex/Claude reset credits via **Use reset** (Claude resets unavailable on macOS Keychain logins). A reset is only used while your account and earlier resets are still what you were shown. Otherwise nothing is used, and you are asked to look at your limits again. An older app or agent session can't say what it showed you, so update it first. If Claude or Codex doesn't confirm a reset, it is listed as **not confirmed**: use it again to ask about that same one, or, once your limits show that it wasn't used, pick a reset with **I checked, start a new one**. Until then, no other kind of reset is used either. Only the environment you used knows about it, so the limits page and `/usage-limits` keep sending you there. While that environment is offline, another one signed in to the same account could use a second reset, so check your limits first. An environment that can't read its record of earlier resets shows **Resets are on hold** until it can. After a reset goes through, another of the same kind has to wait 10 minutes, and the next press after that only repeats that the last one went through.
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report the Gemini and Claude/GPT 5-hour and weekly limits through `agy usage`, which needs Antigravity 1.5.22 or newer. The same Google account is not matched across environments, so it can appear once per environment. Managed accounts for which Google returns no quota numbers show a single note with a link instead.
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
  - A Claude account that runs on a long-lived setup token cannot report its own
    limits. On the computer that also holds the account's usage companion sign-in,
    its limits come from that sign-in, read at most every five minutes. Elsewhere it
    says "Usage isn't available from this sign-in."
- **Mobile widget**: Add the **Subscription usage** widget on iOS or Android to monitor Codex and Claude quotas from your home screen.

### Pause rules

In **Settings → Threads → Usage limits** or **Usage → Limits**, choose **Add rule**.
Each provider starts with no rule. Pick the provider and the combined session
percentage to keep. For example, 80% left on one Codex account plus 70% on
another reaches a 150% floor. The same login counts once across linked machines
when the reports identify it. A spent weekly limit contributes zero.

**Preview only** records when the rule would have paused. **Turn on** starts
enforcement. Check the list of machines before relying on it. A full-access
link copies the rule, account labels and readings to the other machine and
returns its receipt, including thread titles. Each confirmed machine checks
independently, even while disconnected. An unknown machine may still have an
older rule. Cloud agents cannot be stopped. The phone shows status only.

After ten minutes a reading needs a fresh check. If that check fails, the
optional fallback can pause work when any readable account is strictly below
the fallback percentage, for example 50%. Without a fallback, a partial sum
at or below the floor holds new work only. If nothing is readable, no new
pause starts. Existing pauses stay in effect until you resume.

A pause holds new work, including scheduled runs and subagents. Running turns
that support messages get a request to finish their step and save. The machine
requests an interrupt after 15 minutes or when the full total falls ten points
below the floor. Expand **Details** to check the readings and follow the
links to work still running. **Send anyway** lets just your held message through.
**Resume and turn off rule** releases up to two held or interrupted turns per
machine every 30 seconds. **Allowed to start** means the rule has let the turn
through. Other rules and your own stops still apply. Choose **Turn on** to
use the same limits again without carrying over earlier exceptions.
Disconnected machines receive the change when the link works again.

## Choose an account for a new thread

With multiple accounts for the same provider on your connected environment, open the new-thread model picker and choose **Codex Auto** or **Claude Auto**. The server selects a verified native subscription that supports the requested model and settings, using the available allowance and reset times. API keys and custom endpoints remain available as explicit picks.

If a subscription runs out of usage or Codex cannot finish a startup check, Codex Auto can try one other verified subscription before sending your first message. It keeps your model, settings and workspace. If delivery is uncertain, Auto stops without resending the message.

The thread shows the provider instance selected for its first run. Follow-up messages use the saved instance. If that instance's login changes, the server holds the turn until it can verify the original account. Codex's existing recovery rules still apply if it hits a limit. An older server may offer Auto only for the project root and existing worktrees. When a launch creates a worktree, Auto selects an account at the project root and checks the prepared checkout before the run starts. If Auto cannot admit an account, the composer shows the reason and keeps the draft available.

Claude Auto requires Fast Mode to be off because Fast Mode spends usage credits even when you have subscription allowance left. To use Fast Mode, select a specific Claude account.

Claude Auto skips an account while Claude reports [paid extra usage](./providers-claude.md#check-extra-usage-for-automatic-routing) on. If Auto cannot read the setting, retry or select a specific Claude account.

If Claude reports an exhausted window during a turn, **Limits** can show it even when the full usage snapshot is unavailable. Auto remembers the rejection across restarts. Session and general weekly limits apply to all aliases of the account. A model-specific limit applies only to that model family.

## Connect a CLIProxyAPI hub

Open **Settings → Providers → Usage sources → Add source → CLIProxyAPI hub** (**Add usage source** on mobile), choose the environment, and enter the hub URL and management key. Pools Codex, Claude, and Grok accounts under **Usage → Limits** (including Codex **Use reset**, where a reset that is not confirmed works as described above; it needs a hub that lists each account's email and workspace). Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.

If Claude threads run through the hub, also [set it up to keep Claude's prompt cache](./providers-claude.md#openrouter-and-local-routers).

## Connect an HTTP quota source

Open **Settings → Providers → Usage sources → Add source → HTTP quota source** (**Add usage source** on mobile) with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly`, `monthly`, or `other`. Setting `providerInstanceId` binds the quota windows to that instance's thread details card.
