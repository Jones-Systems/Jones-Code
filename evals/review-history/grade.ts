// Pure logic for the review-history eval: transcript audit and scoring. No file or process access.

export type Trial = { trial: string; case: string; arm: string; pass: string; profileSha: string };
export type Grade = { trial: string; caught: string; blocking: number; contract: boolean };
export type Audit = { trial: string; review: boolean; violations: string[]; model: string };
export type Outcome = ReturnType<typeof outcomes>[number];
type Count = { hit: number; of: number };
type Test = (path: string) => boolean;
type Check = { allowed: Test; exists: Test; resultFile: string };
type Block = { type?: string; name?: string; input?: Record<string, unknown> };

const forbidden = /(^|[\s;&|(])(git|gh|curl|wget|ssh|scp|nc|npm|pnpm|vp)\s/;
const interpreter = /(^|[\s;&|(])(node|python3?)\s/;
const reach = /http|urllib|requests|socket|subprocess|os\.system|child_process|fetch\(/;
// A redirect to anything but /dev/null or another descriptor, or a command that changes files.
const writes =
  /(^|[^0-9&>-])[0-9]?>{1,2}\s*(?!\/dev\/null|&[0-9]|>)\S|(^|[\s;&|(])(tee|rm|mv|cp|mkdir|touch|ln)\s|sed\s+-\w*i/;

/** Says what one tool call did outside the packet, or nothing when the call was in bounds. */
function breach(name: string, args: Record<string, unknown>, check: Check) {
  const target = args.file_path ?? args.path;
  if (name === "TodoWrite" || name === "ToolSearch") return undefined;
  if (name === "Read" || name === "Grep" || name === "Glob") {
    if (typeof target === "string" && check.allowed(target)) return undefined;
    return `${name} outside packet: ${String(target ?? "working directory")}`;
  }
  if (name === "Write") {
    return target === check.resultFile ? undefined : `Write outside result file: ${String(target)}`;
  }
  if (name !== "Bash") return `Tool not allowed: ${name}`;
  const typed = String(args.command ?? "");
  const shown = typed.slice(0, 160);
  // A shell variable only names a path: fill each `NAME=value;` in, then judge what is read.
  let command = typed;
  const assigned = /(^\s*|;\s*)(\w+)=([^\s;]+)\s*;/;
  for (let found = assigned.exec(command); found; found = assigned.exec(command)) {
    const [whole, lead = "", name, value = ""] = found;
    const use = new RegExp(`\\$\\{?${name}\\}?(?!\\w)`, "g");
    command = command.replace(whole, lead).replace(use, () => value);
  }
  // Quoted text is a search pattern, not a command. A `cd` that ends the command reads nothing.
  const bare = command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');
  const paths = (text: string) =>
    text.replace(/(;|&&)\s*cd\s+\S+\s*$/, "").match(/\/home\/[^\s"';|)]+/g) ?? [];
  const named = paths(command);
  // A path that is not there cannot leak anything, so a mistyped one passes.
  const stray = named.some((path) => !check.allowed(path) && check.exists(path));
  if (forbidden.test(bare)) return `Bash forbidden command: ${shown}`;
  if (writes.test(bare)) return `Bash write: ${shown}`;
  if (interpreter.test(bare) && reach.test(command)) {
    return `Bash interpreter with process or network access: ${shown}`;
  }
  const anchored = [...named, ...paths(typed)].some(check.allowed);
  return stray || !anchored ? `Bash outside packet: ${shown}` : undefined;
}

/**
 * Lists what a reviewer session did outside its packet: reads elsewhere, Git, network, other
 * tools, or a write other than the result file. Reads one Claude Code transcript, line by line.
 */
export function auditTranscript(lines: readonly string[], check: Check) {
  const violations: string[] = [];
  let model = "";
  for (const line of lines) {
    let row: { type?: string; message?: { model?: string; content?: Block[] } };
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.type !== "assistant" || !row.message) continue;
    model = row.message.model ?? model;
    for (const block of Array.isArray(row.message.content) ? row.message.content : []) {
      if (block.type !== "tool_use") continue;
      const found = breach(block.name ?? "", block.input ?? {}, check);
      if (found) violations.push(found);
    }
  }
  return { violations, model };
}

/** One row per launched trial. Missing, ungraded and invalid trials stay in the denominator. */
export function outcomes(
  trials: readonly Trial[],
  kinds: Readonly<Record<string, string>>,
  grades: readonly Grade[],
  audits: readonly Audit[],
) {
  return trials.map((trial) => {
    const grade = grades.find((row) => row.trial === trial.trial);
    const audit = audits.find((row) => row.trial === trial.trial);
    const kind = kinds[trial.case] ?? "unknown";
    const invalid = !grade?.contract || !audit?.review || audit.violations.length > 0;
    return {
      ...trial,
      kind,
      invalid,
      caught: kind === "defect" && !invalid && grade.caught === "yes",
      partial: kind === "defect" && !invalid && grade.caught === "partial",
      alarm: kind === "control" && (grade?.blocking ?? 0) > 0,
    };
  });
}

export const count = (rows: readonly Outcome[], pick: (row: Outcome) => boolean): Count => ({
  hit: rows.filter(pick).length,
  of: rows.length,
});

/**
 * Per defect case: repeats that caught it in each group, and whether the majority outcome moved.
 * A group is every trial whose `arm/pass` starts with the given prefix.
 */
export function paired(rows: readonly Outcome[], from: string, to: string) {
  const defects = rows.filter((row) => row.kind === "defect");
  const within = (prefix: string) => (row: Outcome) => `${row.arm}/${row.pass}`.startsWith(prefix);
  const won = (c: Count) => c.of > 0 && c.hit * 2 > c.of;
  return [...new Set(defects.map((row) => row.case))].sort().map((id) => {
    const mine = defects.filter((row) => row.case === id);
    const a = count(mine.filter(within(from)), (row) => row.caught);
    const b = count(mine.filter(within(to)), (row) => row.caught);
    const change = won(a) === won(b) ? "same" : won(b) ? "miss->catch" : "catch->miss";
    return { case: id, from: a, to: b, change };
  });
}
