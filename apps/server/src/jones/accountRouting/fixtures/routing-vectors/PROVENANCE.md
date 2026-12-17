# Codex-V3 routing vectors: provenance

`v1.json` and `SHA256SUMS` are unmodified copies of Codex-V3's canonical
Claude account-routing conformance vectors. `../../policy.diff.test.ts` replays
every vector through Jones Code's `claudeAllowance` and `chooseAccount` and
documents each difference from Codex-V3's policy.

| Field             | Value                                                                      |
| ----------------- | -------------------------------------------------------------------------- |
| Source            | `Jones-Systems/Codex-V3`, `tests/fixtures/routing-vectors/`                |
| Source commit     | `1df0b58fa11dbe3b55c2666841414013eb8762f4` (`main`, merge of PR #1095)     |
| Schema            | `codex-v3.account-routing-vectors/v1`, policy `claude.account-decision/v1` |
| Vectors           | 435                                                                        |
| `v1.json` SHA-256 | `6b2150a53e579f46b57393d6b281408e30f6548792bf6552dc2e31850d9e24d7`         |

The test pins the same digest as `PINNED_VECTORS_SHA256` and fails if
`v1.json` or `SHA256SUMS` changes. The root `vite.config.ts` excludes `v1.json`
from formatting so its bytes stay pinned. Codex-V3's
[provenance](https://github.com/Jones-Systems/Codex-V3/blob/1df0b58fa11dbe3b55c2666841414013eb8762f4/tests/fixtures/routing-vectors/PROVENANCE.md)
at the source commit documents the vector fields, the policy rules they pin
and how they are generated.

## Sync rule

Update these files only by hand, on purpose. No script, workflow or CI job
fetches or rewrites them.

1. Copy `v1.json` and `SHA256SUMS` unchanged from a named Codex-V3 commit and
   check them with `sha256sum -c SHA256SUMS`.
2. Record that commit and the new digest here and in `PINNED_VECTORS_SHA256`.
3. Run the replay. A changed vector is a change to routing behavior. Decide
   whether Jones should follow it, then change Jones or update the documented
   difference, its count and its reason.
