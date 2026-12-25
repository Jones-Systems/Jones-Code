# Sceptic check of processes P1 and P2 (by `accounts`) - PAUSED, not finished

`echo "$CLAUDE_EFFORT"` -> xhigh. Paused by the owner's order. All runs were on Linux, server from source. S/ = /tmp/claude-0/s/770697517476/scratchpad/accounts/

## Verdicts so far

- P1: CONFIRMED for (a) and (b). Route (c), the unreaped worker, was not checked.
- P2: CONFIRMED, and wider than reported. My supervisor run used a spawn that throws; the "no pid" case itself I only read in the code.

## Evidence

Q1. Does the server really fail, and does anything clear it?

- S/p1-boots.mjs, real server: first start READY; SIGTERM leaves the folder empty; SIGKILL then READY. With a hand-written `starting` slot without a pid: 6 of 6 starts EXITED code=1,
  and recovery.claim is left after the first. Telemetry and outbound network were off; parallelism was at its default.
- Read, not run: nothing else in apps, packages, scripts or docs touches the `server-compute` folder. The desktop app keeps retrying and shows a "could not start" page from the third
  failure. The systemd unit has Restart=always with StartLimitBurst=5 in 300 s, so it stops trying. The service launcher rolls an update trial back when the new server exits. None clears the state.
- Correction to P1: only the first failure hides the path. Later ones print the full path of recovery.claim in the cause.
- P1(b) is worse than reported. S/p1b-journal-user.mjs, journal only, as uid 1000: if the recorded pid now belongs to ANOTHER user's process, kill gives EPERM, recovery.claim stays,
  and the next start is refused (EEXIST) even after that pid is gone. It recovers by itself only when the pid belongs to the same user.
  Q2. Recorded parent pid equals the server's own pid
- Outside a container this needs a reboot or pid wrap that hands out the same number, so it should be rare. Reasoned, not measured. A reboot giving the pid to some other process looks likelier.
- Treating it as absent looks safe if the claim was not made by this process: in one pid namespace nobody else can hold my pid, and worker pids are still checked separately.
  Not safe on `pid === process.pid` alone: the same process acquiring twice (the tests do this), a second copy of the module or a worker thread in the same process, or another live pid namespace.
  In the last case the folder lock decides: S/two-ns.mjs, two real servers each PID 1 on one folder, second exits 78. On a network folder without working locks nothing protects, today either.
  Q3. No pid means never started?
- Yes, by the sources of Node v26.15.1 (child_process.js, process_wrap.cc, docs for subprocess.pid) and libuv 1.52.1 (S/uv/process.c): spawn returns without a pid only for ENOENT, EACCES,
  EAGAIN, EMFILE, ENFILE; libuv reaps the failed fork, and macOS uses posix_spawn, which returns the error. macOS read only, not run.
- S/q3-spawn.mjs (control child ran): ENOENT, EACCES, EMFILE gave no pid and nothing ran. ETXTBSY and E2BIG make spawn THROW; nothing ran.
- P2 misses that throwing path: S/q3-supervisor.mjs with ETXTBSY (binary being rewritten in place) gave first search retirement-unknown, later search refused, graceful shutdown FAILED,
  slot-0 left `starting`. A fix only for "no pid" would not cover it.
- One theoretical gap: libuv can start the child and then fail to open a stdio stream. On Linux I see no way to reach it with pipes; on macOS it needs an unusual setsockopt error. Node would throw there, so
  "threw" is slightly weaker proof than "no pid". Limiting the fix to known never-started codes avoids this.
  Q4. Containing the failure in ServerCompute.ts
- Trial in a private source copy, S/trial-containment.patch (not in any worktree). Stuck folder: READY 2 of 2, one log line naming the folder, SIGTERM exit 0, folder untouched. Folder cleared: starts normally.
- What a user sees (S/searchoff.txt): file name search, content search and the whole-tree list fail with "Failed to create the workspace search index for '<folder>'". Listing one folder, browsing
  and the refreshes after a file write still work.
- Tests: serverCompute, serverBoot, serverParallelism/composition, jones/workspace and workspace give 340 passed, 16 failed both with and without the patch, the same 16 names.
  I had not yet looked into why those 16 fail. An earlier, wider run (28 failed) also took in workspaceRetirement and others and has no baseline.
- Two live servers, lock intact: still kept apart, second exits 78 before the journal.
- TRADE-OFF: if server-owner.sqlite is deleted under live server A, today B is still refused, but only by the journal (journal.ts:193, exit 1). With containment B starts and BOTH run.
  A only logs that the lock was replaced. That needs an action the product warns against, but the lead should decide knowingly.
  Q5. Open PRs: none touches serverCompute/ or serverOwnership.ts. server.ts is changed by #1459, #1785, #1953, #1978 (diffs not read).

## Unproven

- Route (c); P1 on a packaged build or macOS; the EPERM case with the full server; launcher and desktop behaviour beyond reading; how often any route happens.

## Next steps

1. Find why the 16 tests fail here (old git and running as root are guesses), S/t-original.log, S/t-contained.log.
2. Run the "no pid" case through my own supervisor script, then boot the real server on its leftover files.
3. Read the server.ts parts of the four PRs, then give the final verdict.

## State

- No unfinished edits in any worktree; /home/user/wt/accounts is clean in git. My source copy links to its node_modules, so test runs may have written ignored cache files under
  /home/user/wt/accounts/node_modules/.cache; not checked or cleaned.
- Earlier patches of my own findings: S/proposed-a1a-a2-a3.patch, S/proposed-a4.patch, S/proposed-a5.patch.
