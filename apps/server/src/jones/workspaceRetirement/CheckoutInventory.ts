// oxlint-disable effecttsgo/node-builtin-import -- Reuse the output walker's bounded, no-follow observations of the server checkout.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { administrativeDigest } from "./AdministrativeInventory.ts";
import { canonical, git, inside, openAbsolute, sensitive, sha256, snapshot } from "./Filesystem.ts";
import type { IgnoredResult } from "./IgnoredClassifier.ts";
import { contentManifest, LIMITS, metadata, type Binding } from "./OutputAttestation.ts";
import type { QualificationResult } from "./Qualification.ts";

function accounted(valid: boolean): asserts valid {
  if (!valid) throw new Error("unaccounted_checkout_entry");
}

// Git omits paths such as src/.git even when src contains tracked files.
// Account for every physical entry, including directories, independently of status.
function checkEntries(
  bound: Binding,
  index: readonly string[],
  ignored: readonly IgnoredResult[],
  inventory: Awaited<ReturnType<typeof metadata>>,
) {
  const expected = new Map<string, string>([[".git", "file"]]);
  const add = (path: string, type: string) => {
    accounted(
      path.length > 0 &&
        !NodePath.isAbsolute(path) &&
        NodePath.normalize(path) === path &&
        !path.startsWith("../") &&
        !path.includes("\ufffd") &&
        !expected.has(path),
    );
    expected.set(path, type);
    for (let parent = NodePath.dirname(path); parent !== "."; parent = NodePath.dirname(parent)) {
      if (expected.has(parent)) {
        accounted(expected.get(parent) === "directory");
        break;
      }
      expected.set(parent, "directory");
    }
  };
  for (const line of index) {
    const tab = line.indexOf("\t");
    const mode = /^(100644|100755|120000|160000) [a-f0-9]+ 0$/u.exec(line.slice(0, tab))?.[1];
    accounted(tab > 0 && !!mode);
    add(
      line.slice(tab + 1),
      mode === "120000" ? "symlink" : mode === "160000" ? "directory" : "file",
    );
  }
  const outputs = new Set<string>();
  for (const item of ignored) {
    accounted(
      item.basis === "attested_content" &&
        !!item.manifestSha256 &&
        inside(item.path, bound.path) &&
        item.path !== bound.path,
    );
    const path = NodePath.relative(bound.path, item.path);
    add(path, "directory");
    accounted(inventory.snapshots.has(path));
    outputs.add(path);
  }
  // The only Git marker allowed is the reciprocal gitfile at the root.
  accounted(inventory.nested.length === 1 && inventory.nested[0] === ".git");
  const markers = new Map<string, Set<string>>();
  for (const { relpath, type } of inventory.entries) {
    const name = NodePath.basename(relpath);
    const lower = name.toLowerCase();
    const parent = NodePath.dirname(relpath);
    accounted(type !== "special" && (lower !== ".git" || relpath === ".git"));
    // Match the storage scanner even on case-sensitive hosts and even
    // inside a generated output with a valid content manifest.
    if (lower === "head" || lower === "refs" || lower === "objects") {
      const names = markers.get(parent) ?? new Set<string>();
      names.add(lower);
      accounted(names.size < 3);
      markers.set(parent, names);
    }
    // The descriptor walker deliberately stops at sensitive directories.
    accounted(type !== "directory" || !sensitive(name));
    if (outputs.has(parent)) {
      if (type === "directory") outputs.add(relpath);
    } else accounted(expected.get(relpath) === type);
  }
}

export async function deletionInventory(
  bound: Binding,
  facts: QualificationResult,
  attestations: Readonly<Record<string, string>> | undefined,
  index: readonly string[],
  deadline: number,
) {
  const root = await openAbsolute(bound.path, true);
  try {
    const before = await root.stat({ bigint: true });
    accounted(before.dev === BigInt(bound.dev) && before.ino === BigInt(bound.ino));
    const first = await metadata(root, deadline, LIMITS);
    checkEntries(bound, index, facts.ignored ?? [], first);
    const adminDigest = await administrativeDigest(bound, facts, attestations);
    const second = await metadata(root, deadline, LIMITS);
    accounted(
      first.snapshots.size === second.snapshots.size &&
        first.entries.length === first.snapshots.size &&
        second.entries.length === second.snapshots.size &&
        first.entries.every(
          ({ relpath }) => first.snapshots.get(relpath) === second.snapshots.get(relpath),
        ) &&
        snapshot(before) === snapshot(await root.stat({ bigint: true })) &&
        snapshot(before) === snapshot(await NodeFSP.lstat(bound.path, { bigint: true })),
    );
    const checkoutDigest = sha256(
      canonical([
        snapshot(before),
        first.entries.map(({ relpath }) => [relpath, first.snapshots.get(relpath)]),
      ]),
    );
    if (performance.now() > deadline) throw new Error("bound_exceeded");
    return { checkoutDigest, adminDigest };
  } finally {
    await root.close();
  }
}

export async function ignoredRoots(worktree: string, run: (args: string[]) => Promise<Buffer>) {
  return (
    await run(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"])
  )
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((path) => NodePath.join(worktree, path.replace(/\/$/, "")));
}

// Run after the last blocking admission checks. The sidecars alone cannot
// prove the generated files still contain what the owner approved.
export async function approvedInventoryMatches(
  bound: Binding,
  approved: QualificationResult,
  attestations: Readonly<Record<string, string>> | undefined,
) {
  const deadline = performance.now() + 60000;
  const run = (args: string[]) =>
    git(bound.path, args, Math.min(10000, deadline - performance.now()));
  const ignored = approved.ignored;
  if (
    !ignored ||
    !approved.adminDigest ||
    !approved.checkoutDigest ||
    canonical(await ignoredRoots(bound.path, run)) !== canonical(ignored.map((root) => root.path))
  )
    return false;
  for (const item of ignored) {
    const { observation } = await contentManifest(item.path, {
      seconds: (deadline - performance.now()) / 1000,
    });
    if (
      observation.verification !== "content" ||
      observation.content_manifest_sha256 !== item.manifestSha256
    )
      return false;
  }
  const index = (await run(["ls-files", "--stage", "-z"])).toString().split("\0").filter(Boolean);
  const current = await deletionInventory(bound, approved, attestations, index, deadline);
  return (
    current.adminDigest === approved.adminDigest &&
    current.checkoutDigest === approved.checkoutDigest
  );
}
