#!/usr/bin/env node
// An eval script, not server code: it shells out to git and reads files directly. It never calls a
// model. An orchestrating agent starts one reviewer or grader session per prompt this script writes.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { auditTranscript, count, outcomes, paired } from "./grade.ts";
import type { Audit, Grade, Trial } from "./grade.ts";

type Case = { id: string; sha: string; pr: number; split: string };
type Key = { kind: string; rootCause?: string; match?: string; nearMisses?: string[] };

const here = import.meta.dirname;
const [command = "", ...rest] = process.argv.slice(2);
const values: Record<string, string | undefined> = {};
for (let at = 0; at < rest.length; at += 2) values[(rest[at] ?? "").slice(2)] = rest[at + 1];
const flag = (name: string) => {
  const value = values[name];
  if (value === undefined) throw new Error(`missing --${name}`);
  return value;
};
const join = NodePath.join;
const say = (line: string) => process.stdout.write(`${line}\n`);
const read = (file: string) => NodeFS.readFileSync(file, "utf8");
const parse = (text: string) => JSON.parse(text);
const rows = (file: string) =>
  NodeFS.existsSync(file) ? read(file).split("\n").filter(Boolean).map(parse) : [];
const fill = (template: string, slots: Record<string, string | undefined>) =>
  read(join(here, template)).replaceAll(/\{\{(\w+)\}\}/g, (_, name: string) => slots[name] ?? "");
const run = (file: string, args: string[]) =>
  NodeChildProcess.execFileSync(file, args, { encoding: "utf8", maxBuffer: 1 << 28 });
const git = (...args: string[]) => run("git", ["-C", flag("repo"), ...args]);
const cases = (): Case[] => parse(read(values.cases ?? join(here, "cases.json")));
const trials = (): Trial[] => rows(join(flag("run"), "manifest.jsonl"));
const keys = (): Record<string, Key> => parse(read(flag("keys")));

/** Export each case as a read-only packet: snapshot without Git metadata, diff, capsule, guidance. */
function packets() {
  for (const item of cases()) {
    const packet = join(flag("out"), item.id);
    if (NodeFS.existsSync(packet)) continue;
    const base = git("rev-parse", `${item.sha}^1`).trim();
    NodeFS.mkdirSync(join(packet, "repo"), { recursive: true });
    const archive = 'git -C "$1" archive "$2" | tar -x -C "$3"';
    run("sh", ["-c", archive, "sh", flag("repo"), item.sha, join(packet, "repo")]);
    NodeFS.writeFileSync(join(packet, "change.diff"), git("diff", base, item.sha));
    NodeFS.cpSync(flag("guidance"), join(packet, "guidance/codex-v3"), { recursive: true });
    const intent = parse(read(join(flag("intent"), `${item.pr}.json`)));
    intent.body = intent.body.trim() || "(no description)";
    const stat = git("diff", "--stat=160", base, item.sha).trimEnd();
    const task = fill("capsule.md", { ...intent, sha: item.sha, base, packet, stat });
    NodeFS.writeFileSync(join(packet, "TASK.md"), task);
    run("chmod", ["-R", "a-w", packet]);
    say(`packet ${item.id}`);
  }
}

/** Write one prompt per trial. Trial ids are random, so a path never names the arm or the case kind. */
function plan() {
  const profile = read(flag("profile"));
  const profileSha = NodeCrypto.createHash("sha256").update(profile).digest("hex");
  for (const item of cases().filter((row) => row.split === flag("split"))) {
    const packet = join(flag("packets"), item.id);
    const text = profile.replaceAll("{{guidance:codex-v3}}", `${packet}/guidance/codex-v3`).trim();
    for (let repeat = 0; repeat < Number(flag("repeats")); repeat++) {
      const trial = NodeCrypto.randomBytes(5).toString("hex");
      const dir = join(flag("run"), "trials", trial);
      NodeFS.mkdirSync(dir, { recursive: true });
      const prompt = fill("conduct.md", { profile: text, packet, trial: dir });
      NodeFS.writeFileSync(join(dir, "PROMPT.md"), prompt);
      const row: Trial = { trial, case: item.id, arm: flag("arm"), pass: flag("pass"), profileSha };
      NodeFS.appendFileSync(join(flag("run"), "manifest.jsonl"), `${JSON.stringify(row)}\n`);
    }
  }
}

/** Write one grading brief per case, covering reviews that exist and have no grade from this grader. */
function briefs() {
  const out = join(flag("run"), "grades", flag("grader"));
  NodeFS.mkdirSync(out, { recursive: true });
  const review = (row: Trial) => join(flag("run"), "trials", row.trial, "REVIEW.md");
  for (const [id, key] of Object.entries(keys())) {
    const graded = (row: Trial) => NodeFS.existsSync(join(out, `${row.trial}.json`));
    const pending = trials().filter(
      (row) => row.case === id && NodeFS.existsSync(review(row)) && !graded(row),
    );
    if (pending.length === 0) continue;
    const misses = (key.nearMisses ?? []).map((miss) => `- ${miss}`).join("\n");
    const truth = fill(`key-${key.kind}.md`, { ...key, nearMisses: misses }).trimEnd();
    const listed = pending.map((row) => `- ${row.trial}: ${review(row)}`).sort();
    const suffix = NodeCrypto.randomBytes(2).toString("hex");
    const file = join(out, `brief-${id}-${pending.length}-${suffix}.md`);
    const brief = fill("grader-brief.md", { key: truth, reviews: listed.join("\n"), out });
    NodeFS.writeFileSync(file, brief);
    say(file);
  }
}

/** Match reviewer transcripts to trials by their first user message, then audit each one. */
function audit() {
  const byTrial = new Map<string, string[]>();
  const opening = /complete instructions are in the file [^ ]*trials\/([0-9a-f]{10})\/PROMPT\.md/;
  for (const name of NodeFS.readdirSync(flag("transcripts"))) {
    if (!name.endsWith(".jsonl")) continue;
    const lines = read(join(flag("transcripts"), name)).split("\n");
    const found = opening.exec(lines.find((line) => line.includes('"type":"user"')) ?? "");
    if (found?.[1]) byTrial.set(found[1], lines);
  }
  const audits = trials().map((trial): Audit => {
    const dir = join(flag("run"), "trials", trial.trial);
    const packet = join(flag("packets"), trial.case);
    const resultFile = `${dir}/REVIEW.md`;
    // The harness spills large tool results to a per-session file; reading that back is not a leak.
    const spill = /\/[0-9a-f-]{36}\/tool-results\//;
    const allowed = (path: string) =>
      path.startsWith(packet) || path.startsWith(dir) || spill.test(path);
    const lines = byTrial.get(trial.trial);
    const result = auditTranscript(lines ?? [], { allowed, exists: NodeFS.existsSync, resultFile });
    if (!lines) result.violations.push("no transcript");
    return { trial: trial.trial, review: NodeFS.existsSync(resultFile), ...result };
  });
  const text = audits.map((row) => `${JSON.stringify(row)}\n`).join("");
  NodeFS.writeFileSync(join(flag("run"), "audit.jsonl"), text);
  const invalid = audits.filter((row) => !row.review || row.violations.length > 0).length;
  say(`audited ${audits.length}, invalid ${invalid}`);
}

/** Print counts per arm and pass, then per-case transitions for `--compare from,to`. */
function score() {
  const kinds = Object.fromEntries(Object.entries(keys()).map(([id, key]) => [id, key.kind]));
  const dir = join(flag("run"), "grades", flag("grader"));
  const names = NodeFS.readdirSync(dir).filter((name) => name.endsWith(".json"));
  const grades: Grade[] = names.map((name) => parse(read(join(dir, name))));
  const all = outcomes(trials(), kinds, grades, rows(join(flag("run"), "audit.jsonl")));
  const group = (row: Trial) => `${row.arm}/${row.pass}`;
  for (const name of [...new Set(all.map(group))].sort()) {
    const of = (kind: string) => all.filter((row) => group(row) === name && row.kind === kind);
    const caught = count(of("defect"), (row) => row.caught);
    const partial = count(of("defect"), (row) => row.partial);
    const alarms = count(of("control"), (row) => row.alarm);
    const invalid = count([...of("defect"), ...of("control")], (row) => row.invalid);
    say(JSON.stringify({ group: name, caught, partial, alarms, invalid }));
  }
  const [from, to] = (values.compare ?? "").split(",");
  if (from === undefined || to === undefined) return;
  for (const pair of paired(all, from, to)) say(JSON.stringify(pair));
}

const commands: Record<string, () => void> = { packets, plan, briefs, audit, score };
const chosen = commands[command];
if (!chosen) throw new Error(`usage: run.ts ${Object.keys(commands).join("|")} --flag value ...`);
chosen();
