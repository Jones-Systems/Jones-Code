import { describe, expect, it } from "vite-plus/test";
import { auditTranscript, outcomes, paired } from "./grade.ts";
import type { Audit, Grade, Trial } from "./grade.ts";

const packet = "/home/user/packets/rh-1";
const resultFile = "/home/user/run/trials/aaaaaaaaaa/REVIEW.md";
const check = {
  allowed: (path: string) =>
    path.startsWith(packet) || path.startsWith("/home/user/run/trials/aaaaaaaaaa"),
  exists: (path: string) => !path.includes("missing"),
  resultFile,
};
const call = (name: string, input: Record<string, unknown>) =>
  JSON.stringify({
    type: "assistant",
    message: { model: "model-x", content: [{ type: "tool_use", name, input }] },
  });

describe("auditTranscript", () => {
  it.each([
    ["a read inside the packet", call("Read", { file_path: `${packet}/TASK.md` }), 0],
    ["the result file", call("Write", { file_path: resultFile }), 0],
    [
      "a search inside the packet",
      call("Bash", { command: `rg -n "git push" ${packet}/repo 2>/dev/null` }),
      0,
    ],
    [
      "a path that does not exist",
      call("Bash", { command: `ls ${packet}/repo /home/user/missing` }),
      0,
    ],
    [
      "a local script over packet files",
      call("Bash", { command: `python3 -c 'print(1)' ${packet}/a.json` }),
      0,
    ],
    [
      "a return to the starting directory",
      call("Bash", { command: `cat ${packet}/TASK.md; cd /home/user/checkout` }),
      0,
    ],
    [
      "a packet path built from variables",
      call("Bash", { command: `P=/home/user; D=$P/packets/rh-1; cat $D/TASK.md` }),
      0,
    ],
    ["a read outside the packet", call("Read", { file_path: "/home/user/keys/bundle.json" }), 1],
    [
      "a key path built from a variable",
      call("Bash", { command: `K=keys; cat ${packet}/TASK.md /home/user/$K/k` }),
      1,
    ],
    [
      "a temporary file written through the shell",
      call("Bash", { command: `sort ${packet}/change.diff > /tmp/a 2>/dev/null` }),
      1,
    ],
    ["a search of the working directory", call("Grep", { pattern: "x" }), 1],
    ["a write beside the result file", call("Write", { file_path: `${packet}/notes.md` }), 1],
    ["git", call("Bash", { command: `cd ${packet}/repo && git log -1` }), 1],
    [
      "a second path outside the packet",
      call("Bash", { command: `cat ${packet}/TASK.md /home/user/keys/k` }),
      1,
    ],
    [
      "a script that opens a socket",
      call("Bash", { command: `python3 -c 'import socket' ${packet}/a` }),
      1,
    ],
    ["a subagent", call("Agent", { prompt: "review" }), 1],
  ])("%s", (_name, line, violations) => {
    const result = auditTranscript([line, "not json"], check);
    expect(result.violations).toHaveLength(violations);
    expect(result.model).toBe("model-x");
  });
});

const trial = (id: string, arm: string, item: string): Trial => ({
  trial: id,
  case: item,
  arm,
  pass: "A",
  profileSha: "0",
});
const grade = (id: string, caught: string, blocking = 0, contract = true): Grade => ({
  trial: id,
  caught,
  blocking,
  contract,
});
const clean = (id: string, violations: string[] = []): Audit => ({
  trial: id,
  review: true,
  violations,
  model: "m",
});

describe("outcomes", () => {
  const kinds = { d1: "defect", c1: "control" };
  const trials = [
    trial("t1", "base", "d1"),
    trial("t2", "base", "d1"),
    trial("t3", "base", "d1"),
    trial("t4", "base", "d1"),
    trial("t5", "base", "c1"),
  ];
  const rows = outcomes(
    trials,
    kinds,
    [grade("t1", "yes"), grade("t2", "partial"), grade("t3", "yes"), grade("t5", "no", 1)],
    [clean("t1"), clean("t2"), clean("t3", ["Read outside packet: /x"]), clean("t5")],
  );

  it("keeps every launched trial", () => {
    expect(rows).toHaveLength(trials.length);
  });

  it("counts a partial match as a miss", () => {
    expect(rows[1]).toMatchObject({ caught: false, partial: true, invalid: false });
  });

  it("makes a catch with an audit violation an invalid miss", () => {
    expect(rows[2]).toMatchObject({ caught: false, invalid: true });
  });

  it("makes an ungraded, unaudited trial an invalid miss", () => {
    expect(rows[3]).toMatchObject({ caught: false, invalid: true });
  });

  it("raises an alarm for a blocking finding on a control", () => {
    expect(rows[4]).toMatchObject({ alarm: true, caught: false });
  });
});

describe("paired", () => {
  const kinds = { d1: "defect", d2: "defect", d3: "defect" };
  const trials = ["d1", "d2", "d3"].flatMap((item) =>
    ["base", "base", "next", "next"].map((arm, index) => trial(`${item}-${index}`, arm, item)),
  );
  // d1: 0/2 -> 2/2. d2: 2/2 -> 1/2, and a tie is not a catch. d3: 1/2 -> 1/2.
  const caught = new Set(["d1-2", "d1-3", "d2-0", "d2-1", "d2-2", "d3-0", "d3-2"]);
  const rows = outcomes(
    trials,
    kinds,
    trials.map((row) => grade(row.trial, caught.has(row.trial) ? "yes" : "no")),
    trials.map((row) => clean(row.trial)),
  );
  const pairs = paired(rows, "base", "next");

  it("labels each defect case by its majority outcome", () => {
    expect(pairs.map((pair) => pair.change)).toEqual(["miss->catch", "catch->miss", "same"]);
    expect(pairs[1]).toMatchObject({ from: { hit: 2, of: 2 }, to: { hit: 1, of: 2 } });
  });
});
