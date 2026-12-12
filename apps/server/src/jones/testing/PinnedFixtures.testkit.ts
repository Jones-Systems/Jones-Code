// oxlint-disable effecttsgo/node-builtin-import -- Pinned fixture digests are SHA-256.
import * as NodeCrypto from "node:crypto";

/**
 * Shared by Jones golden fixtures: canonical JSON bytes and a `sha256sum`-format manifest that
 * pins every fixture in a directory. Golden directories never update themselves in CI.
 */
export const SUMS_FILE = "SHA256SUMS";

/** Every object's keys sorted, recursively; arrays keep their order. */
export const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.keys(value)
      .toSorted()
      .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
  );
};

/** Compact JSON with every object's keys sorted, so equal values have equal bytes. */
export const canonicalJson = (value: unknown): string => JSON.stringify(sortKeys(value));

export const sha256Hex = (bytes: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

/** A copy of `bytes` with one bit flipped near the end, as a tampered fixture. */
export const flipLastByte = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const copy = new Uint8Array(bytes);
  const index = copy.length - 2;
  copy[index] = (copy[index] ?? 0) ^ 1;
  return copy;
};

/** `sha256sum` text format: `<64 hex>  <name>`, one per line, sorted by name. */
export const renderSums = (files: ReadonlyMap<string, string | Uint8Array>): string =>
  [...files.keys()]
    .toSorted()
    .map((name) => `${sha256Hex(files.get(name)!)}  ${name}\n`)
    .join("");

/**
 * Every problem with a pinned directory: a listed file missing or changed, an unlisted fixture,
 * or a malformed manifest. Empty means intact. `files` holds every file in the directory.
 */
export const verifySums = (
  files: ReadonlyMap<string, string | Uint8Array>,
  pinned: (name: string) => boolean,
): ReadonlyArray<string> => {
  const manifest = files.get(SUMS_FILE);
  if (manifest === undefined) return [`${SUMS_FILE} is missing`];
  const text = typeof manifest === "string" ? manifest : new TextDecoder().decode(manifest);
  const problems: Array<string> = [];
  const listed = new Map<string, string>();
  const lines = text.split("\n");
  if (lines.pop() !== "") problems.push(`${SUMS_FILE} must end with one newline`);
  for (const line of lines) {
    const match = /^([0-9a-f]{64}) {2}([A-Za-z0-9._-]+)$/.exec(line);
    if (match === null) {
      problems.push(`${SUMS_FILE} has a malformed line: ${JSON.stringify(line)}`);
      continue;
    }
    if (listed.has(match[2]!)) problems.push(`${SUMS_FILE} lists ${match[2]} twice`);
    listed.set(match[2]!, match[1]!);
  }
  const names = [...listed.keys()];
  if (names.join("\n") !== names.toSorted().join("\n"))
    problems.push(`${SUMS_FILE} is not sorted by name`);
  for (const [name, digest] of listed) {
    const bytes = files.get(name);
    if (bytes === undefined) problems.push(`${name} is listed but missing`);
    else if (sha256Hex(bytes) !== digest) problems.push(`${name} does not match its pinned digest`);
  }
  for (const name of files.keys())
    if (pinned(name) && !listed.has(name)) problems.push(`${name} is not listed in ${SUMS_FILE}`);
  return problems;
};
