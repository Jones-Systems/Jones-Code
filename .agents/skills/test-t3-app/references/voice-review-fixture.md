# Voice review fixture

Load this reference to capture Prompts, Queued or Sent evidence without the live voice broker or live work-queue artifact. The fixture is a loopback broker with four fixed synthetic prompts and a matching queue artifact. It lives in `apps/server/scripts/jones/voiceReviewFixture/`.

Never point a dev server at the live broker, the live reviewer token or `~/.t3`. A shell on this host may inherit live `T3CODE_VOICE_REVIEW_*`, `T3CODE_WORK_QUEUE_METADATA_*` and `T3CODE_HOME` values. The dev runner removes every inherited `T3CODE_VOICE_REVIEW_*` and `T3CODE_WORK_QUEUE_METADATA_*` variable from the dev server's environment, and logs the removed names, never values. It keeps them only when `--home-dir` names the home and that home is not the live `~/.t3` or inside `~/.t3/userdata` (by file identity, for both `$HOME` and the account's home directory). The token file and queue artifact must also lie inside `<home>/fixture/` by canonical path, with no dangling link on the way, and the broker URL must be `http://127.0.0.1[:port]` or `http://[::1][:port]`. That is what phase 2 below provides. A worktree's default `<worktree>/.t3` or an ambient `T3CODE_HOME` never keeps them. It always removes `NATIVE_BINDING`, `ALLOWED_SESSION_IDS` and `ALLOWED_DPOP_IDENTITIES`. The runner does not change `T3CODE_HOME` handling or any other variable, so keep passing `--home-dir`. `export` and `unset` do not carry over between separate agent tool calls, so run each phase below as **one** command.

The fixture refuses an unset home, `~/.t3` itself, and `~/.t3/userdata` or anything inside it, comparing by file identity for both `$HOME` and the account's home directory. Use a new empty task-owned directory outside `~/.t3`, written below as `<home>`.

## Start in two phases

The queue artifact must name the dev server's environment ID, which exists only after the server has started once. The server reads its configuration at startup, so it starts twice. Pass `--home-dir` both times: inside a linked worktree the dev runner otherwise prefers `<worktree>/.t3` over `T3CODE_HOME`.

1. Phase 1. The dev runner already removes the inherited voice and queue variables, so the `env -u` boilerplate below is optional; keep it as a belt-and-braces check on a runner from before this change, or to run the server without relying on the runner's policy. `env -u` works the same in bash and zsh:

   ```bash
   env -u T3CODE_VOICE_REVIEW_BROKER_URL -u T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE \
     -u T3CODE_VOICE_REVIEW_SOURCE_ID -u T3CODE_VOICE_REVIEW_NATIVE_BINDING \
     -u T3CODE_VOICE_REVIEW_ALLOWED_SESSION_IDS -u T3CODE_VOICE_REVIEW_ALLOWED_DPOP_IDENTITIES \
     -u T3CODE_WORK_QUEUE_METADATA_PATH -u T3CODE_WORK_QUEUE_METADATA_QUEUE_ID \
     -u T3CODE_WORK_QUEUE_METADATA_HOST_ID -u T3CODE_WORK_QUEUE_METADATA_ENVIRONMENT_REF \
     -u T3CODE_WORK_QUEUE_METADATA_EXPORTER_INSTANCE_ID -u T3CODE_WORK_QUEUE_METADATA_MAX_AGE_MS \
     T3CODE_HOME="<home>" vp run dev --no-seed --home-dir "<home>"
   ```

   Keep its PID. `--no-seed` overrides an inherited `T3CODE_DEV_SEED=1`, so nothing is copied from live state. When `<home>/userdata/environment-id` exists, stop that dev server by its PID.

2. Start the fixture and keep its PID:

   ```bash
   node apps/server/scripts/jones/voiceReviewFixture/cli.ts \
     --home "<home>" --environment-ref "$(cat "<home>/userdata/environment-id")"
   ```

   It writes `<home>/fixture/fixture.env` (mode 0600) and prints the same text. The file first unsets all twelve known voice and queue names, including `T3CODE_VOICE_REVIEW_NATIVE_BINDING`, then exports the nine fixture values and `T3CODE_HOME`. It never contains the token. Add `--realtime` only if broker time should also follow the wall clock; see below.

3. Phase 2, as one command:

   ```bash
   source "<home>/fixture/fixture.env" && vp run dev --no-seed --home-dir "$T3CODE_HOME"
   ```

   Confirm `environment-id` is unchanged.

4. Preflight in the Browser panel before any capture: every visible prompt text starts with `FIXTURE · ` and its source is `fixture-voice`. Stop if anything else appears.

## Drive the scenarios

`POST $T3CODE_VOICE_REVIEW_BROKER_URL/__fixture/control` accepts one JSON object with any of these keys. It needs `authorization: Bearer <contents of <home>/fixture/reviewer-token>` like every other route.

| Key          | Effect                                                                                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reset`      | `true` restores startup: the seed, the clock (re-anchored to now), `current`, no delay and a `fresh` queue. Other keys in the same body apply after it.         |
| `advance_ms` | Moves the broker's clock. A countdown only displays review time: when it ends the prompt stays held with `remaining_ms: 0` until sent. Text expires after 24 h. |
| `capture`    | Adds a new held prompt with this text, which must start with `FIXTURE · `. It follows the current review time; at `0` it has null `due_at` and `remaining_ms`.  |
| `hold`       | Sets review time (0–30) as another reviewer would, advancing its revision so a stale save returns 409.                                                          |
| `profile`    | `current`; `legacy` (no inline links, send-options 404); `future` (unknown literals, extra keys, a bad recent entry, an unreadable pending draft).              |
| `delay_ms`   | Delays every broker response. The server aborts at 10 s, so use about 9500 for a slow read and 11000 for a failed one.                                          |
| `queue`      | `fresh`, `stale` (needs `T3CODE_WORK_QUEUE_METADATA_MAX_AGE_MS` under an hour; the fixture exports 15000) or `corrupt`.                                         |

Broker time is frozen at fixture start and moves only with `advance_ms`, so Held and Paused evidence stays put while the dev server boots. With `--realtime` it also follows the wall clock. The queue sample's own timestamp always uses the wall clock, as the reader requires.

The broker also serves review time at `GET` and `PUT /v1/prompt-review/settings?source_id=fixture-voice`, starting at 30 seconds, revision 1. A stale `expected_revision` returns 409, a malformed body 422, and a missing, repeated or foreign `source_id` 403. The `legacy` profile has no settings route (404). Reset restores 30 seconds at revision 1.

The seed is a held prompt with 24 s left of a 30 s review time, a blocked prompt (`route_required`), a released prompt with two deliveries of which one has no queue link, and a sent prompt. Every action changes fixture state only:

- Pause, play and delete behave as expected; play keeps a prompt without a countdown without one. Send now works from held or paused, including after the countdown ends; from blocked it returns 409. Nothing sends by itself.
- The blocked prompt's send-options report `can_send_without_workstream: false`, and a reviewed send releases it only with a listed workstream. A reviewed send naming an unlisted workstream returns 422.
- Edit works from held, paused or blocked, as the client starts one when you type or pick a workstream. Begin stops the timer and returns an edit handle; save and cancel need that handle. Save leaves the prompt paused; cancel leaves it paused, or blocked if it was blocked. A reviewed send while editing needs the same handle. Pause on a prompt being edited releases the lease and leaves it paused, so a reload mid-edit cannot strand it. The seed has no prompt being edited elsewhere.
- The blocked prompt stays route-required through edit, save and cancel: play, send now and a reviewed send without a listed workstream return 409 until a reviewed send names one.

## Stop and clean up

Send SIGINT, SIGTERM or SIGHUP to the fixture PID. It also removes `<home>/fixture` on a normal exit or an uncaught exception. Only SIGKILL leaves `<home>/fixture` behind, and the next start then refuses until it is removed. Stop the dev server by its PID, then remove the home you created.
