// oxlint-disable effecttsgo/node-builtin-import -- Bounded metadata/proof adapter; no removal or owner authentication.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  canonical,
  exists,
  git,
  inside,
  openAbsolute,
  outputSecretName,
  readBounded,
  sensitive,
} from "./Filesystem.ts";
import { contentManifest, LIMITS, metadata, verify } from "./OutputAttestation.ts";

/**
 * `regenerable_output` roots: dependency-install roots skip name checks; build,
 * output and cache roots hold a `.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx` or
 * `.netrc` path. A nested repository holds all; the broader names never apply.
 */
const DEPENDENCY_ROOT_NAMES = ["node_modules", ".venv", "venv"];
const OUTPUT_ROOT_NAMES = [
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".turbo",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".parcel-cache",
  ".cache",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  ".gradle",
  "DerivedData",
];
export const REGENERABLE_ROOT_NAMES: ReadonlySet<string> = new Set([
  ...DEPENDENCY_ROOT_NAMES,
  ...OUTPUT_ROOT_NAMES,
]);
/** Classes the classifier applies for a cleanup rule set; regenerable output is its own switch. */
export const coveredClasses = (rules: {
  worktreeCoveredDiscard: readonly string[];
  worktreeRegenerableDiscard: boolean;
}) =>
  rules.worktreeRegenerableDiscard
    ? [...rules.worktreeCoveredDiscard, "regenerable_output"]
    : rules.worktreeCoveredDiscard;
type RegenerableKind = "dependency" | "output";
const regenerableKind = (name: string, parent: string | undefined): RegenerableKind | null =>
  DEPENDENCY_ROOT_NAMES.includes(name) || (name === "mod" && parent === "pkg")
    ? "dependency"
    : OUTPUT_ROOT_NAMES.includes(name)
      ? "output"
      : null;
/**
 * Name-and-type walk; it opens no file. Git reports the topmost ignored
 * directory, so a Go module cache can arrive as its container. A root is
 * eligible when named for a regenerable class or all its files lie beneath one.
 * Sensitive containers outside those classes still require the general protection scan.
 */
async function regenerableWalk(worktree: string, root: string, deadline: number) {
  const own = NodePath.relative(worktree, root).split(NodePath.sep);
  if (own.some(sensitive)) return { eligible: false, sensitivePaths: [] };
  const device = (await NodeFSP.lstat(root)).dev;
  const sensitivePaths: string[] = [];
  const stack: { path: string; kind: RegenerableKind | null; name: string }[] = [
    { path: root, kind: regenerableKind(own.at(-1)!, own.at(-2)), name: own.at(-1)! },
  ];
  const named = stack[0]!.kind !== null;
  let files = 0,
    entries = 0,
    loose = false;
  while (stack.length) {
    const frame = stack.pop()!;
    const children = new Map<string, boolean>();
    for await (const child of await NodeFSP.opendir(frame.path)) {
      if (performance.now() > deadline || ++entries > LIMITS.entries)
        throw new Error("bound_exceeded");
      if (child.name.includes("\ufffd")) throw new Error("observation_failed");
      if (child.name === ".git" || (frame.kind === null && sensitive(child.name)))
        return { eligible: false, sensitivePaths: [] };
      const path = NodePath.join(frame.path, child.name);
      if (frame.kind === "output" && outputSecretName(child.name)) sensitivePaths.push(path);
      children.set(child.name, child.isDirectory());
      if (child.isDirectory()) {
        if ((await NodeFSP.lstat(path)).dev !== device) throw new Error("mount_boundary");
        stack.push({
          path,
          kind: frame.kind ?? regenerableKind(child.name, frame.name),
          name: child.name,
        });
      } else {
        if (!child.isFile() && !child.isSymbolicLink())
          return { eligible: false, sensitivePaths: [] };
        files++;
        loose ||= frame.kind === null;
      }
    }
    // A bare repository has no `.git` entry; HEAD beside objects and refs identifies it.
    if (children.get("HEAD") === false && children.get("objects") && children.get("refs"))
      return { eligible: false, sensitivePaths: [] };
  }
  return { eligible: (named || files > 0) && !loose, sensitivePaths };
}

export interface Coverage {
  exactRoots?: readonly string[];
  sensitivePaths?: readonly string[];
  classes?: readonly string[];
  keepMode?: "any-local-files" | "uncommitted-changes" | "tracked-changes";
}
export interface Preservation {
  source: string;
  destination: string;
  destinationIdentity: { dev: number; ino: number };
  manifestSha256: string;
  sourceManifestSha256?: string;
  mode: "copy" | "move";
  retainedOwner: string;
  recordPath: string;
}
export interface IgnoredResult {
  path: string;
  outcome: "disposable" | "hold" | "unknown";
  reason: string | null;
  basis?: string;
  manifestSha256?: string;
  paths?: readonly string[];
  count?: number;
}
export async function verifyPreservation(
  record: Preservation,
  targets: readonly string[],
  common: string,
  temporaryRoots: readonly string[],
) {
  try {
    const durable = JSON.parse((await readBounded(record.recordPath, 65536)).toString());
    if (
      canonical(durable) !== canonical(record) ||
      !record.retainedOwner ||
      [...targets, common, ...temporaryRoots].some(
        (root) => inside(record.destination, root) || inside(record.recordPath, root),
      )
    )
      return false;
    const dir = await openAbsolute(record.destination, true);
    try {
      const s = await dir.stat();
      if (s.dev !== record.destinationIdentity.dev || s.ino !== record.destinationIdentity.ino)
        return false;
    } finally {
      await dir.close();
    }
    const dest = await contentManifest(record.destination);
    if (
      dest.observation.verification !== "content" ||
      dest.observation.content_manifest_sha256 !== record.manifestSha256
    )
      return false;
    if (record.mode === "copy") {
      const src = await contentManifest(record.source);
      return (
        src.observation.verification === "content" &&
        src.observation.content_manifest_sha256 === record.sourceManifestSha256 &&
        record.sourceManifestSha256 === record.manifestSha256
      );
    }
    return record.mode === "move" && !(await exists(record.source));
  } catch {
    return false;
  }
}
async function sharedStore(
  root: string,
  nested: readonly string[],
  registered: readonly { path: string; common: string }[],
) {
  for (const relative of nested) {
    const path = NodePath.join(root, relative);
    if (registered.some((r) => inside(r.path, root) || inside(r.common, root))) return true;
    try {
      const stat = await NodeFSP.lstat(path);
      // Resolve only native pointer metadata. Running Git here would also parse
      // an ignored repository's config/includes before returning its store.
      if (stat.isSymbolicLink()) {
        const target = NodePath.resolve(NodePath.dirname(path), await NodeFSP.readlink(path));
        if (registered.some((r) => r.common === target)) return true;
        continue;
      }
      let admin = path;
      if (stat.isFile()) {
        const pointer = (await readBounded(path, 65536))
          .toString()
          .match(/^gitdir: ([^\r\n]+)\r?\n?$/);
        if (!pointer) continue;
        admin = NodePath.resolve(NodePath.dirname(path), pointer[1]!);
      }
      const directory = await openAbsolute(admin, true);
      await directory.close();
      const commonFile = NodePath.join(admin, "commondir");
      const common = (await exists(commonFile))
        ? NodePath.resolve(admin, (await readBounded(commonFile, 65536)).toString().trim())
        : admin;
      if (registered.some((r) => r.common === common)) return true;
      if (
        (await exists(NodePath.join(common, "worktrees"))) &&
        (await NodeFSP.readdir(NodePath.join(common, "worktrees"))).length > 0
      )
        return true;
      if (await exists(NodePath.join(common, "objects/info/alternates"))) return true;
    } catch {
      /* An unresolvable nested store remains protected as a nested repository. */
    }
  }
  return false;
}
export async function classifyIgnored(input: {
  worktree: string;
  root: string;
  coverage?: Coverage | undefined;
  sidecar?: string | undefined;
  preservation?: Preservation | undefined;
  targets?: readonly string[];
  common: string;
  temporaryRoots?: readonly string[];
  registered?: readonly { path: string; common: string }[] | undefined;
}): Promise<IgnoredResult> {
  const { root, worktree } = input,
    coverage = input.coverage ?? {};
  const hold = (reason: string, extra: Partial<IgnoredResult> = {}): IgnoredResult => ({
    path: root,
    outcome: "hold",
    reason,
    ...extra,
  });
  const allow = (basis: string, manifestSha256?: string): IgnoredResult => ({
    path: root,
    outcome: "disposable",
    reason: null,
    basis,
    ...(manifestSha256 ? { manifestSha256 } : {}),
  });
  try {
    if (root.includes("\ufffd")) throw new Error("observation_failed");
    const info = await NodeFSP.lstat(root);
    const classes = coverage.classes ?? [];
    const regenerable =
      classes.includes("regenerable_output") && info.isDirectory()
        ? await regenerableWalk(worktree, root, performance.now() + 60000)
        : null;
    let nested: string[] = [],
      sensitivePaths: string[] = [],
      entries: string[] = [],
      unobservedSensitiveDirectory =
        !regenerable?.eligible && info.isDirectory() && sensitive(NodePath.basename(root));
    if (regenerable?.eligible) sensitivePaths.push(...regenerable.sensitivePaths);
    else {
      if (NodePath.relative(worktree, root).split(NodePath.sep).some(sensitive))
        sensitivePaths.push(root);
      if (info.isDirectory()) {
        const dir = await openAbsolute(root, true);
        try {
          const m = await metadata(dir, performance.now() + 60000, {
            entries: LIMITS.entries,
            bytes: LIMITS.bytes,
          });
          nested = m.nested;
          sensitivePaths.push(...m.sensitivePaths.map((p) => NodePath.join(root, p)));
          entries = m.entries.map((e) => e.relpath);
          unobservedSensitiveDirectory ||= m.entries.some(
            (e) => e.type === "directory" && sensitive(NodePath.basename(e.relpath)),
          );
          if (m.reasons.some((r) => r !== "nested_repository" && r !== "sensitive_ignored"))
            return hold("attestation_unverifiable");
        } finally {
          await dir.close();
        }
      } else if (!info.isFile() && !info.isSymbolicLink()) return hold("attestation_unverifiable");
    }
    if (NodePath.basename(root) === ".git") nested.push("");
    if (input.registered?.some((r) => inside(r.path, root) || inside(r.common, root)))
      return hold("shared_common_store");
    if (nested.length)
      return hold(
        (await sharedStore(root, nested, input.registered ?? []))
          ? "shared_common_store"
          : "nested_repository",
      );
    if (
      unobservedSensitiveDirectory ||
      sensitivePaths.some((path) => !coverage.sensitivePaths?.includes(path))
    )
      return hold("sensitive_ignored", {
        paths: sensitivePaths.slice(0, 20),
        count: sensitivePaths.length,
      });
    if (coverage.keepMode === "any-local-files") return hold("ignored");
    const exact = coverage.exactRoots?.includes(root) === true;
    if (input.sidecar) {
      const result = await verify(input.sidecar, worktree);
      if (result.verification === "content" && result.root === root)
        return allow("attested_content", result.content_manifest_sha256);
      return exact
        ? allow("covered, including additions")
        : hold(result.reason ?? "attestation_unverifiable");
    }
    if (input.preservation) {
      if (
        input.preservation.source === root &&
        (await verifyPreservation(
          input.preservation,
          input.targets ?? [worktree],
          input.common,
          input.temporaryRoots ?? [],
        ))
      )
        return allow("preserved", input.preservation.manifestSha256);
      return exact ? allow("covered, including additions") : hold("preservation_unverified");
    }
    if (exact) return allow("covered, including additions");
    if (regenerable?.eligible) return allow("regenerable_output");
    if (NodePath.basename(root) === "__pycache__" || root.endsWith(".pyc"))
      return hold("unattested_ignored");
    if (
      classes.includes("declared_cache") &&
      info.isDirectory() &&
      !["node_modules", "vendor", ".venv"].includes(NodePath.basename(root)) &&
      !entries.some((p) => NodePath.basename(p) === "pyvenv.cfg") &&
      (await exists(NodePath.join(root, "CACHEDIR.TAG")))
    ) {
      if (
        (await readBounded(NodePath.join(root, "CACHEDIR.TAG"), 4096))
          .toString()
          .startsWith("Signature: 8a477f597d28d172789f06886806bc55")
      )
        return allow("covered, including additions");
    }
    if (
      classes.includes("format_recognized") &&
      NodePath.basename(root) === ".DS_Store" &&
      info.isFile()
    ) {
      const file = await openAbsolute(root);
      try {
        const bytes = Buffer.alloc(8);
        await file.read(bytes, 0, 8, 0);
        if (bytes.subarray(4, 8).toString() === "Bud1")
          return allow("covered, including additions");
      } finally {
        await file.close();
      }
    }
    if (
      classes.includes("dependency_reproduction") &&
      ["node_modules", "vendor", ".venv"].includes(NodePath.basename(root))
    ) {
      const parent = NodePath.relative(worktree, NodePath.dirname(root));
      const tracked = new Set(
        (await git(worktree, ["ls-tree", "-r", "--name-only", "HEAD"])).toString().split("\n"),
      );
      const pairs = [
        ["package.json", "pnpm-lock.yaml"],
        ["package.json", "bun.lock"],
        ["package.json", "package-lock.json"],
        ["package.json", "yarn.lock"],
        ["pyproject.toml", "uv.lock"],
        ["composer.json", "composer.lock"],
        ["Gemfile", "Gemfile.lock"],
      ];
      if (pairs.some((pair) => pair.every((p) => tracked.has(parent ? parent + "/" + p : p))))
        return allow("covered, including additions");
    }
    return hold("unattested_ignored", {
      paths: [root, ...entries.slice(0, 19).map((path) => NodePath.join(root, path))],
      count: 1 + entries.length,
    });
  } catch (cause) {
    return {
      path: root,
      outcome: "unknown",
      reason:
        cause instanceof Error && cause.message === "bound_exceeded"
          ? "bound_exceeded"
          : "observation_failed",
    };
  }
}
