# Review history

Checks whether a code-review agent profile finds defects that Jones Code's own pull requests introduced, and stays quiet on pull requests that needed no later fix. Use it to compare one change to the profile text against the unchanged profile on the same cases, models and effort.

A defect case is a merged Jones-Systems pull request whose diff introduced a logic defect that a later pull request fixed. A control is a pull request of similar area and size from which no later fix removed a line. A control is "no known later fix", not proven correct. `cases.json` names each case by its merge commit and says which split it belongs to. It does not say which cases are defects.

The reviewer gets a snapshot of the repository at the merge (no Git metadata, so no later history), the diff against the first parent, and the pull request's own title and description. It writes its review to a file. A second model grades each review against the answer key without knowing which profile produced it.

This eval does not call a model. `run.ts` prepares inputs and scores outputs, and an agent or a person starts one fresh session per prompt in between. That keeps the reviewer on the same harness, account and tools as a real review.

| Role          | Model              | Effort |
| ------------- | ------------------ | ------ |
| Reviewer      | `claude-opus-5-5`  | high   |
| Grader        | `claude-fable-5-2` | high   |
| Second grader | `claude-opus-5-5`  | high   |

## Run

```sh
cd evals
pnpm review-history packets --repo .. --guidance <guidance dir> --intent <intent dir> --out <packets>
pnpm review-history plan --run <run> --packets <packets> --profile <AGENT.md> --arm baseline --pass A --split dev --repeats 2
# Start one fresh reviewer session per <run>/trials/<id>/PROMPT.md, then:
pnpm review-history audit --run <run> --packets <packets> --transcripts <session transcript dir>
pnpm review-history briefs --run <run> --keys <keys.json> --grader <name>
# Start one fresh grader session per brief printed, then:
pnpm review-history score --run <run> --keys <keys.json> --grader <name> --compare baseline,<variant>
```

- Keep `<packets>`, `<run>` and `<keys.json>` outside the repository. A reviewer must not find the key or another reviewer's output.
- Start each reviewer session in an empty directory. `audit` judges tool names, absolute paths and shell writes. It cannot see a relative path read from the directory the session starts in, and a checkout of this repository there holds every later fix.
- `--guidance` is a directory holding only the guidance files the profile points to. It is copied into each packet, and `{{guidance:codex-v3}}` in the profile resolves to the copy.
- `--intent` holds one `<pr>.json` per case with `title` and `body`, as `gh pr view <pr> --json title,body` prints them. First remove sentences that report an earlier review's findings. One description quoted its own defect.
- Open every session with this one line and nothing else: `Your complete instructions are in the file <path>. Read that file in full first, then do exactly what it says.` `audit` matches a transcript to its trial by that line.
- `plan` appends to `<run>/manifest.jsonl`. Run it once per arm and pass. Trial ids are random, so a path never names the arm or says whether the case is a defect. Start the arms interleaved, on the same model and effort.
- `audit` reads Claude Code session transcripts (`.jsonl`). It marks a trial invalid when the session read outside its packet, used Git, the network or another tool, or wrote anything but its result.
- Read every `audit` flag and rule on it before you read a grade. `audit` also flags three harmless patterns: a redirect to `/dev/stdout`, an edit of the trial's own result file, and `cd` followed by relative paths inside the packet.
- `briefs` lists every ungraded review of a case in one brief, so one grader session judges all arms of that case together. Run it when all reviews of the case exist.
- `<keys.json>` maps each case id to `{ "kind": "defect" | "control", "rootCause", "match", "nearMisses" }`. Never commit it.
- `score` prints, per arm and pass, defects caught, partial matches, control alarms and invalid trials, each over every trial launched. `--compare from,to` adds per-case counts and whether each case's majority outcome moved.

## Read the result

- A catch needs the key's mechanism and trigger. A finding that names the right code without them is a partial match and counts as a miss.
- An alarm is a blocking finding on a control. `score` counts it without checking it, and it is often a real defect. In two runs, two readers checked all 19 blocking findings on controls against the code at the case's revision, and all 19 held, on 6 of 15 controls. Have two readers check each alarm before you count it against a profile.
- A trial with no review, a broken result or an audit violation is invalid. It stays in the denominator and counts as a miss.
- Run the unchanged profile twice. The difference between those two passes is the noise floor, and a variant that does not beat it has shown nothing.
- Tune on `dev` only. Open a holdout split once, for the unchanged profile and one frozen variant, and do not read its keys before that. Both `holdout` and `holdout2` have been opened, so new tuning needs new holdout cases.
- Read the severity of each catch as well as the count. The share marked blocking varies with the cases: the reviewer marked 1 of its 12 catches as blocking in the first run and 6 of 9 on `holdout2`.

## Add a case

1. Find a fix pull request and the pull request whose lines it replaced (`git blame` on the removed lines at the fix's first parent). Both must be Jones-Systems pull requests, not upstream imports.
2. Check at the introducing revision that the defect is in that diff, that a reviewer could have seen it there, and that it is a logic defect, not a rename or a formatting change. Have a second reader confirm.
3. Add the introducing merge to `cases.json` with a new id and a split, and add a control of similar area and size. Put the key in your private `<keys.json>`.
4. Decide the split before anyone tunes on the case.

## Cost

Subscription quota only. No API key is used, so a run reports tokens and no price. In the first run a review took a median of 4 to 5 minutes and 25,000 to 30,000 output tokens, and a grader session for one case took under a minute. All 14 cases, with 96 reviews and both graders, took about 450 session-minutes and 2.9 million output tokens. The 16 `holdout2` cases, with 96 reviews, both graders and two readers for the alarms, took about 410 session-minutes and 2.6 million output tokens.
