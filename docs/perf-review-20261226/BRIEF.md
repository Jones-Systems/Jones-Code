# Independent performance review, 26 December 2026

M Jones wants a second, independent opinion on a batch of performance work done on
25 December by other agents. Your launch prompt names this repository's pull requests
(PRs) and any extra leads. Answer three questions:

1. Does each change make sense, and is it really faster in the flow a person notices?
2. Should we stick with it, change it, or take it out? Would something simpler do better?
3. What did the earlier agents miss?

The goal is a faster system with **no loss** of safety checks, stability, correctness or
error handling. A small speedup that weakens any of those is a bad trade. Do not assume the
earlier agents were right, and do not assume they were wrong. Their PR text is a claim to test.

## Team

- You are the lead. Start 3 or 4 `perf-reviewer` helpers with separate lanes, each with
  its own folder under `docs/perf-review-20261226/lanes/<lane>/`. Only you use Git.
- Suggested split: one or two lanes judge the listed PRs, the others hunt for missed gains.
- Helpers that build or edit code work in their own `git worktree` under `/tmp`, so they do
  not disturb each other.
- One round of challenge: a helper who did not write a finding tries to disprove it.
  Then one correction pass. Then stop.

## For each listed PR

Read the full diff, its tests and the code around it at current `main`. Then record:

- **Verdict:** keep, keep with a change, revert, merge (held PRs), do not merge, or unsure.
- **Real benefit:** which flow, how often it runs, and before/after numbers you measured
  yourself where the cloud machine can do it. Compare the commit before and after with the
  same workload and repeats, alternating order. Give the median and the spread.
- **Risks:** races, stale caches, lost checks, changed error behaviour, wrong results on odd
  input, unbounded memory. For each, an input or sequence that shows it, or say it is unproved.
- **Tests:** would the PR's tests fail if the change broke? Run the affected ones.

## Hunting for what was missed

Start from the main flows: what runs on every message, thread start, tool call, dispatch,
command or hook. Look for repeated process launches, repeated file or database reads, work
done one at a time that could safely overlap, waits with no limit, locks held during slow
work, needless polling, and scans that grow with history. Measure or trace before proposing.
Check open PRs first (`gh pr list`, or fetched branches if `gh` is not signed in) so you do
not repeat work already under way. Rank by time saved for a person multiplied by how often,
then by risk. Five proven finds are better than thirty guesses.

For the best one to three, you may write a small prototype and save it as a patch file in the
report folder, with its measurement. Do not leave product code changed on the pushed branch.

## Output, in `docs/perf-review-20261226/`

- `STATUS.md`: done, in progress, next. Another session must be able to continue from it.
- `REPORT.md`: plain English, answer first. A table with one row per listed PR (verdict, real
  benefit, main risk, confidence), then the ranked list of missed improvements, then what you
  could not check. Mark every statement as measured, read in code, or a guess.
- `lanes/`: evidence, benchmark scripts and raw numbers. No secrets or private data.

## Timing and limits

- Push a rough `REPORT.md` and `STATUS.md` within 25 minutes, then every 10 to 15 minutes.
  This work may be told to pause at 3:01 AM Eastern (08:01 UTC). If so, push and stop.
- Finish within about two hours.
- Do not open, comment on, merge or close any PR or issue. Do not deploy, release or change
  any live service. Write only to your own pushed branch.
- Run the smallest useful tests, not whole suites repeatedly.
- This is a Linux machine. Anything needing a Mac, the installed app, audio, Tailscale or
  M Jones's own data cannot be checked here: say so, and say exactly what to run instead.
- If you are told "too many requests", wait and use fewer helpers. Do not work around it.
- Begin `STATUS.md` with the model name and the value of `$CLAUDE_EFFORT` you see.
