type WorktreePorcelainFormat = "nul" | "line";

interface WorktreeRecord {
  readonly path: string;
  readonly head: string | null;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly bare: boolean;
  // null means the attribute is absent. An empty string means it has no reason.
  readonly locked: string | null;
  readonly prunable: string | null;
}

const escapes = new Map<string, string>([
  ["a", "\x07"],
  ["b", "\b"],
  ["t", "\t"],
  ["n", "\n"],
  ["v", "\v"],
  ["f", "\f"],
  ["r", "\r"],
  ['"', '"'],
  ["\\", "\\"],
]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeValue(value: string, format: WorktreePorcelainFormat): string | null {
  if (format === "nul" || !value.startsWith('"')) return value;
  if (value.length < 2 || !value.endsWith('"')) return null;

  // Git's octal escapes represent bytes, so decode them together as UTF-8.
  const body = value.slice(1, -1);
  const parts: Buffer[] = [];
  let end = 0;
  for (const match of body.matchAll(/([^"\\]+)|\\(?:([abtnvfr"\\])|([0-3][0-7]{2}))/gu)) {
    const [token, literal, escape, octal] = match;
    if (match.index !== end) return null;
    end += token.length;
    if (octal !== undefined) {
      const byte = Number.parseInt(octal, 8);
      if (byte === 0) return null;
      parts.push(Buffer.from([byte]));
    } else {
      parts.push(Buffer.from(literal ?? escapes.get(escape ?? "") ?? ""));
    }
  }
  if (end !== body.length) return null;
  try {
    return utf8.decode(Buffer.concat(parts));
  } catch {
    return null;
  }
}

/** A snapshot is usable only when every record has its terminating empty field. */
export function decodeWorktreePorcelain(
  stdout: string,
  format: WorktreePorcelainFormat,
): readonly WorktreeRecord[] | null {
  if (stdout === "") return [];
  const separator = format === "nul" ? "\0" : "\n";
  const recordSeparator = separator.repeat(2);
  if (!stdout.endsWith(recordSeparator) || (format === "line" && stdout.includes("\0"))) {
    return null;
  }

  const records: WorktreeRecord[] = [];
  for (const record of stdout.slice(0, -recordSeparator.length).split(recordSeparator)) {
    const [header, ...attributes] = record.split(separator);
    if (!header?.startsWith("worktree ")) return null;
    const path = decodeValue(header.slice("worktree ".length), format);
    if (!path) return null;

    let head: string | null = null;
    let branch: string | null = null;
    let bare = false;
    let detached = false;
    let locked: string | null = null;
    let prunable: string | null = null;
    for (const attribute of attributes) {
      const space = attribute.indexOf(" ");
      const label = space === -1 ? attribute : attribute.slice(0, space);
      const value = space === -1 ? "" : attribute.slice(space + 1);
      switch (label) {
        case "worktree":
          return null;
        case "HEAD":
          if (head !== null || !value) return null;
          head = value;
          break;
        case "branch":
          if (branch !== null || !value) return null;
          branch = value;
          break;
        case "bare":
          if (bare || space !== -1) return null;
          bare = true;
          break;
        case "detached":
          if (detached || space !== -1) return null;
          detached = true;
          break;
        case "locked":
          if (locked !== null) return null;
          locked = decodeValue(value, format);
          if (locked === null) return null;
          break;
        case "prunable":
          if (prunable !== null) return null;
          prunable = decodeValue(value, format);
          if (prunable === null) return null;
          break;
      }
    }
    if ((bare && (head !== null || branch !== null || detached)) || (detached && branch !== null)) {
      return null;
    }
    records.push({ path, head, branch, bare, detached, locked, prunable });
  }
  return records;
}
