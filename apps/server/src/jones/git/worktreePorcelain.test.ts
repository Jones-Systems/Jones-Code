import { describe, expect, it } from "vite-plus/test";

import { decodeWorktreePorcelain } from "./worktreePorcelain.ts";

const head = "a".repeat(40);
const branch = "refs/heads/topic";

describe("decodeWorktreePorcelain", () => {
  it("preserves NUL-delimited paths, record order, and optional annotations", () => {
    const path = '/repo/with spaces\t"quotes"\\and\nrépertoire ';
    const output = [
      "worktree /repo/bare",
      "bare",
      "",
      'worktree "literal quotes in NUL mode"',
      "HEAD " + head,
      "detached",
      "locked",
      "",
      "worktree " + path,
      "HEAD " + head,
      "branch " + branch,
      'locked "raw\nlock reason"',
      "future-attribute something",
      "",
      "worktree /repo/prunable",
      "HEAD " + head,
      "detached",
      "prunable gitdir file points to a missing checkout",
      "",
      "",
    ].join("\0");

    expect(decodeWorktreePorcelain(output, "nul")).toEqual([
      {
        path: "/repo/bare",
        head: null,
        branch: null,
        bare: true,
        detached: false,
        locked: null,
        prunable: null,
      },
      {
        path: '"literal quotes in NUL mode"',
        head,
        branch: null,
        bare: false,
        detached: true,
        locked: "",
        prunable: null,
      },
      {
        path,
        head,
        branch,
        bare: false,
        detached: false,
        locked: '"raw\nlock reason"',
        prunable: null,
      },
      {
        path: "/repo/prunable",
        head,
        branch: null,
        bare: false,
        detached: true,
        locked: null,
        prunable: "gitdir file points to a missing checkout",
      },
    ]);
  });

  it("decodes Git C quoting and octal UTF-8 bytes in the line fallback", () => {
    const output = [
      "worktree /repo/plain path ",
      "HEAD " + head,
      "branch " + branch,
      "",
      String.raw`worktree "/repo/r\303\251pertoire/\t\"a\"\\b\nnext\rline"`,
      "HEAD " + head,
      "detached",
      String.raw`locked "saved\nfor later"`,
      "",
      "worktree /repo/prunable",
      "HEAD " + head,
      "prunable",
      "",
      "",
    ].join("\n");

    expect(decodeWorktreePorcelain(output, "line")).toEqual([
      {
        path: "/repo/plain path ",
        head,
        branch,
        bare: false,
        detached: false,
        locked: null,
        prunable: null,
      },
      {
        path: '/repo/répertoire/\t"a"\\b\nnext\rline',
        head,
        branch: null,
        bare: false,
        detached: true,
        locked: "saved\nfor later",
        prunable: null,
      },
      {
        path: "/repo/prunable",
        head,
        branch: null,
        bare: false,
        detached: false,
        locked: null,
        prunable: "",
      },
    ]);
  });

  it.each(["line", "nul"] as const)("rejects incomplete %s snapshots", (format) => {
    const separator = format === "line" ? "\n" : "\0";
    const complete = ["worktree /repo", "HEAD " + head, "branch " + branch, "", ""].join(separator);
    expect(decodeWorktreePorcelain("", format)).toEqual([]);
    expect(decodeWorktreePorcelain(complete.slice(0, -1), format)).toBeNull();
    expect(decodeWorktreePorcelain(complete + "worktree /repo/part", format)).toBeNull();
    expect(
      decodeWorktreePorcelain(
        complete + ["worktree /next", "worktree /other", "", ""].join(separator),
        format,
      ),
    ).toBeNull();
  });

  it.each([
    '"/repo/unclosed',
    '"/repo/extra"suffix',
    '"/repo/bad\\q"',
    '"/repo/short\\30"',
    '"/repo/nul\\000"',
    '"/repo/invalid-utf8\\377"',
  ])("rejects malformed quoted paths (%s)", (path) => {
    expect(decodeWorktreePorcelain("worktree " + path + "\nbare\n\n", "line")).toBeNull();
  });
});
