// External actions and reusable workflows in .github run at an exact commit: pin as
// `owner/repo[/path]@<sha> # <tag>`, using the commit an annotated tag peels to, not the tag
// object. Local `./` actions are exempt; a docker:// image must name its sha256 digest.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const ROOT = NodePath.resolve(import.meta.dirname, "../../..");
const USES_LINE = /^\s*(?:-\s+)?uses:\s*(.*)$/;
const PINNED_ACTION = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^@\s]+)?@[0-9a-f]{40}$/;
const PINNED_IMAGE = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/;

const yamlFiles = (directory) => {
  const absolute = NodePath.join(ROOT, directory);
  if (!NodeFS.existsSync(absolute)) return [];
  return NodeFS.readdirSync(absolute, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
    .map((entry) => NodePath.relative(ROOT, NodePath.join(entry.parentPath, entry.name)))
    .toSorted();
};

const referenceOf = (value) => {
  const unquoted = value.trim().match(/^(["'])(.*?)\1|^([^\s#]+)/);
  return unquoted ? (unquoted[2] ?? unquoted[3]) : "";
};

const unpinnedReferences = (file, text) =>
  text.split("\n").flatMap((line, index) => {
    const match = line.match(USES_LINE);
    if (!match) return [];
    const reference = referenceOf(match[1]);
    if (reference.startsWith("./")) return [];
    if (PINNED_ACTION.test(reference) || PINNED_IMAGE.test(reference)) return [];
    return [`${file}:${index + 1}: ${reference || "(empty)"}`];
  });

NodeTest.test(
  "the scanner accepts commit pins and local actions, and reports everything else",
  () => {
    const sha = "250f29ce396baf5e8f24498e17c0dfdebabc26eb";
    const digest = "a".repeat(64);
    const text = [
      `      - uses: voidzero-dev/setup-vp@${sha} # v1`,
      `        uses: actions/cache/restore@${sha}`,
      `        uses: "octo/repo/.github/workflows/build.yml@${sha}"`,
      "        uses: ./.github/actions/setup-ci-deps",
      `        uses: docker://alpine@sha256:${digest}`,
      "        uses: actions/cache@v6",
      "      - uses: 'dtolnay/rust-toolchain@stable'",
      `        uses: actions/cache@${sha.slice(0, 7)}`,
      "        uses: docker://alpine:3",
      "        # uses: actions/checkout@v4 is a comment",
    ].join("\n");
    NodeAssert.deepEqual(unpinnedReferences("x.yml", text), [
      "x.yml:6: actions/cache@v6",
      "x.yml:7: dtolnay/rust-toolchain@stable",
      `x.yml:8: actions/cache@${sha.slice(0, 7)}`,
      "x.yml:9: docker://alpine:3",
    ]);
  },
);

NodeTest.test("every external uses: reference in .github is pinned to a commit SHA", () => {
  const files = [...yamlFiles(".github/workflows"), ...yamlFiles(".github/actions")];
  NodeAssert.ok(files.length > 0, "found no workflow or action files");
  const unpinned = files.flatMap((file) =>
    unpinnedReferences(file, NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8")),
  );
  NodeAssert.deepEqual(unpinned, [], `unpinned action references:\n${unpinned.join("\n")}`);
});
