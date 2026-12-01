# Voice review fixture

Load this reference to capture Prompts, Queued or Sent evidence without the live voice broker or live work-queue artifact. The fixture is a loopback broker with four fixed synthetic prompts and a matching queue artifact. It lives in `apps/server/scripts/jones/voiceReviewFixture/`.

Never point a dev server at the live broker, the live reviewer token or `~/.t3`. A shell on this host may inherit live `T3CODE_VOICE_REVIEW_*`, `T3CODE_WORK_QUEUE_METADATA_*` and `T3CODE_HOME` values, and `vp run dev` does not remove them. Every step below replaces them.

## Start in two phases

The queue artifact must name the dev server's environment ID, which exists only after the server has started once. The server reads its configuration at startup, so it starts twice.

1. In a clean shell, unset the inherited variables and choose a new empty home outside `~/.t3/userdata`:

   ```bash
   for name in $(compgen -e | grep -E '^T3CODE_(VOICE_REVIEW|WORK_QUEUE_METADATA)_'); do unset "$name"; done
   export T3CODE_HOME="<new empty task-owned directory>"
   ```

2. Phase 1: run `vp run dev --no-seed` and keep its PID. `--no-seed` overrides an inherited `T3CODE_DEV_SEED=1`, so nothing is copied from live state. When `$T3CODE_HOME/userdata/environment-id` exists, read it, then stop that dev server by its PID.
3. Start the fixture and keep its PID. It prints nine `export` lines on stdout and refuses an unset home or `~/.t3`:

   ```bash
   node apps/server/scripts/jones/voiceReviewFixture/cli.ts \
     --home "$T3CODE_HOME" --environment-ref "$(cat "$T3CODE_HOME/userdata/environment-id")" > <scratch>/fixture.env
   ```

4. Phase 2: `source <scratch>/fixture.env`, run `vp run dev --no-seed` again on the same home, and confirm `environment-id` is unchanged.
5. Preflight in the Browser panel before any capture: every visible prompt text starts with `FIXTURE · ` and its source is `fixture-voice`. Stop if anything else appears.

## Drive the scenarios

`POST $T3CODE_VOICE_REVIEW_BROKER_URL/__fixture/control` accepts one JSON object with any of these keys. It needs `authorization: Bearer <contents of $T3CODE_HOME/fixture/reviewer-token>` like every other route.

| Key          | Effect                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `advance_ms` | Moves the broker's clock: the held prompt auto-releases at 150 s and reads Sent 30 s later; text expires after 24 h.     |
| `profile`    | `current`; `legacy` (no inline links, send-options 404); `future` (an unknown literal, an extra links key, a bad entry). |
| `delay_ms`   | Delays every broker response. The server aborts at 10 s, so use about 9500 for a slow read and 11000 for a failed one.   |
| `queue`      | `fresh`, `stale` (needs `T3CODE_WORK_QUEUE_METADATA_MAX_AGE_MS` under an hour; the fixture exports 15000) or `corrupt`.  |

The seed is a held prompt, a blocked prompt (`route_required`), a released prompt with two deliveries of which one has no queue link, and a sent prompt. Pause, play, send now, delete and reviewed send change fixture state only.

## Stop and clean up

Send SIGINT to the fixture PID; it removes `$T3CODE_HOME/fixture`. Stop the dev server by its PID, then remove the home you created. A killed fixture leaves `<home>/fixture` behind and the next start refuses until it is removed.
