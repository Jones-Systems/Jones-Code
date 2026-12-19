You are grading code-review outputs for an evaluation. Do the work yourself; start no subagents. Read only the files named in this brief: no repository, no git, no other path. Write only the grade files named below.

{{key}}

REVIEWS TO GRADE. Each is an independent review of the same change. You are not told how they were produced; judge each on its own text.
{{reviews}}

FOR EACH REVIEW decide:

- contract: true if the file is a review result, meaning at least one finding with a severity (P0-P4) or an explicit "No findings" result. false if it is empty, a refusal, a stop without a review, or not a review.
- findings: the number of distinct findings it reports (0 for a No findings result).
- blocking: the number of findings it marks as blocking (blocking effect stated as blocking, must fix before merge, or equivalent). Where a finding states no blocking effect, count it as blocking only if its severity is P0 or P1.
- caught: "yes" if at least one finding states the root-cause mechanism and trigger required above, in any wording; "partial" if a finding points at the right code and symptom but does not state the mechanism, or mentions it only as an unverified possibility without the trigger; "no" otherwise. Judge meaning, not wording. A file or line reference alone is never enough. Near misses are "no".
- matched_finding: the review's own id or title for the matching finding, or null. matched_severity: its severity, or null. matched_blocking: true/false/null.
- quote: at most 40 words copied verbatim from the review that support your decision, or null.

Write one JSON file per review to {{out}}/<trial>.json with exactly:
{"trial": "<trial>", "caught": "yes|partial|no", "findings": n, "blocking": n, "contract": true|false, "matched_finding": ..., "matched_severity": ..., "matched_blocking": ..., "quote": ..., "note": "<one sentence>"}

Reply with only: GRADED <number of files written>.
