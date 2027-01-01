// oxlint-disable effecttsgo/node-builtin-import -- Read-only Git/filesystem qualification adapter; exclusion and removal belong to J3.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { deletionInventory, ignoredRoots } from "./CheckoutInventory.ts";
import {
  canonical,
  dependsOnCheckout,
  exists,
  fdPath,
  git,
  inside,
  openAbsolute,
  physicalPath,
  readBounded,
  sha256,
  snapshot,
} from "./Filesystem.ts";
import { binding, incarnation, type Binding } from "./OutputAttestation.ts";
import {
  classifyIgnored,
  verifyPreservation,
  type Coverage,
  type IgnoredResult,
  type Preservation,
} from "./IgnoredClassifier.ts";
import { consumerDecision, type ConsumerEvidence } from "./ConsumerProbe.ts";
import { outputObligations } from "./ProducerFinalizer.ts";
import { completionLineage } from "./CompletionObservation.ts";
import { observeReftable } from "./ReftableObservation.ts";
import {
  classifyRecoverability,
  planPreservation,
  preservable,
  preserveSelection,
  type PreservePlan,
  type Recoverability,
} from "./Recoverability.ts";

export interface QualificationInput {
  worktree: string;
  /** A thread proposal cannot authorize a different branch or standing disposal exceptions. */
  exactBranch?: string;
  expected: Binding;
  projectRoots: readonly string[];
  durableRepositories: readonly string[];
  temporaryRoots: readonly string[];
  nativeRecreation: "supported" | "unsupported" | "unknown";
  consumers: ConsumerEvidence;
  coverage?: Coverage;
  attestations?: Readonly<Record<string, string>>;
  preservations?: readonly Preservation[];
  registeredStores?: readonly { path: string; common: string }[];
  lineage?: Readonly<Record<string, string>>;
  dutyDetails?: readonly ReasonDetail[];
}
export interface ReasonDetail {
  reason: string;
  target: string;
  root: string;
  category:
    | "active_use"
    | "unique_work"
    | "missing_proof"
    | "unavailable_observation"
    | "protection";
  fact: string;
  missingFact: string | null;
  lineage: readonly Readonly<Record<string, string>>[];
  nextAction: string;
}
type ObservationStage =
  | "identity"
  | "registration"
  | "head"
  | "tracked_status"
  | "index_flags"
  | "operation_state"
  | "ref_containment"
  | "candidate_reflog"
  | "reflog_containment"
  | "object_dependencies"
  | "submodules"
  | "worktree_config"
  | "ignored_content"
  | "preservation"
  | "preserve_plan"
  | "consumers"
  | "identity_recheck";
type ObservationErrorClass =
  | "timeout"
  | "bounds"
  | "malformed"
  | "permission_denied"
  | "not_found"
  | "native_read"
  | "native_command"
  | "unexpected";
// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
class ObservationError extends Error {
  readonly errorClass: ObservationErrorClass;
  constructor(errorClass: ObservationErrorClass) {
    super(errorClass);
    this.errorClass = errorClass;
  }
}
function errorClass(cause: unknown): ObservationErrorClass {
  if (cause instanceof ObservationError) return cause.errorClass;
  const error = cause as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
  if (error?.code === "ETIMEDOUT" || (error?.killed && error.signal === "SIGTERM"))
    return "timeout";
  if (
    error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
    (cause instanceof Error && cause.message === "bound_exceeded")
  )
    return "bounds";
  if (["EACCES", "EPERM"].includes(error?.code ?? "")) return "permission_denied";
  if (error?.code === "ENOENT") return "not_found";
  if (typeof error?.code === "number") return "native_command";
  if (typeof error?.code === "string" && /^E[A-Z]+$/.test(error.code)) return "native_read";
  return "unexpected";
}

/**
 * The checkout's object store outlives it: a durable repository, outside the checkout and every
 * temporary root. Only then can a local ref there restore anything after removal.
 */
export const storeAnchored = (
  input: Pick<QualificationInput, "durableRepositories" | "temporaryRoots">,
  current: Pick<Binding, "path" | "git_common_dir">,
) =>
  input.durableRepositories.includes(current.git_common_dir) &&
  !inside(current.git_common_dir, current.path) &&
  !input.temporaryRoots.some((root) => inside(current.git_common_dir, root));

// Git makes every pseudoref and these three ref namespaces worktree-local.
const localRefNamespaces = ["refs/bisect/", "refs/worktree/", "refs/rewritten/"];
const localRef = (ref: string) => localRefNamespaces.some((prefix) => ref.startsWith(prefix));
// The server writes these around a turn, fetch or handoff and deletes or moves them later, and
// `git stash drop` deletes a stash. None of them keeps a commit for the owner.
const transientNamespaces = ["refs/t3/", "refs/t3code/"];
const transientRef = (ref: string) =>
  ref === "refs/stash" || transientNamespaces.some((prefix) => ref.startsWith(prefix));
const reflogByteLimit = 1024 * 1024;

async function candidateReflog(
  current: Binding,
  g: (args: string[]) => Promise<Buffer>,
  remaining: () => number,
  exact: boolean,
): Promise<string[]> {
  let bytesRead = 0;
  const read = async (path: string) => {
    if (remaining() <= 0) throw new ObservationError("timeout");
    const bytes = await readBounded(path, reflogByteLimit - bytesRead);
    bytesRead += bytes.length;
    return bytes;
  };
  const tips = new Set<string>();
  const add = (tip: string) => {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tip)) throw new ObservationError("malformed");
    if (!/^0+$/.test(tip)) tips.add(tip);
    if (tips.size > 1000) throw new ObservationError("bounds");
  };
  const format = (await g(["rev-parse", "--show-ref-format"])).toString().trim();
  // Older Git echoes unknown rev-parse flags. Its files backend remains observable.
  const backend =
    format === "--show-ref-format"
      ? (
          await g(["config", "--get", "extensions.refStorage"]).catch((cause: unknown) => {
            if ((cause as { code?: number }).code === 1) return Buffer.from("files");
            throw cause;
          })
        )
          .toString()
          .trim()
      : format;
  if (!["files", "reftable"].includes(backend)) throw new ObservationError("malformed");
  // Root refs can carry a unique current tip even without a reflog. Git's native
  // enumeration supports both backends, including symbolic root refs.
  let roots: string[];
  try {
    roots = (await g(["for-each-ref", "--include-root-refs", "--format=%(objectname)", "[A-Z]*"]))
      .toString()
      .split("\n")
      .filter(Boolean);
  } catch (cause) {
    if (backend !== "files" || (cause as { code?: number }).code !== 129) throw cause;
    // Files-only Git predating --include-root-refs: discover root-ref names,
    // then let Git resolve their contents. Other admin files are not refs.
    const directory = await openAbsolute(current.git_dir, true);
    roots = [];
    try {
      const listing = await NodeFSP.opendir(fdPath(directory.fd));
      let entries = 0;
      for await (const entry of listing) {
        if (++entries > 1000) throw new ObservationError("bounds");
        if (
          /^[A-Z_-]+$/.test(entry.name) &&
          (entry.name.endsWith("_HEAD") ||
            [
              "HEAD",
              "AUTO_MERGE",
              "BISECT_EXPECTED_REV",
              "NOTES_MERGE_PARTIAL",
              "NOTES_MERGE_REF",
              "MERGE_AUTOSTASH",
            ].includes(entry.name))
        )
          roots.push((await g(["rev-parse", "--verify", entry.name])).toString().trim());
      }
    } finally {
      await directory.close();
    }
  }
  for (const tip of roots) add(tip);
  if (backend === "files") {
    const original = NodePath.join(current.git_dir, "ORIG_HEAD");
    if (exact && (await exists(original))) add((await read(original)).toString().trim());
    const logs = NodePath.join(current.git_dir, "logs");
    if (!(await exists(logs))) return [...tips].sort();
    let entries = 0;
    const scan = async (path: string, depth: number): Promise<void> => {
      if (depth > 32 || remaining() <= 0)
        throw new ObservationError(depth > 32 ? "bounds" : "timeout");
      const directory = await openAbsolute(path, true);
      try {
        const before = snapshot(await directory.stat({ bigint: true }));
        const listing = await NodeFSP.opendir(fdPath(directory.fd));
        for await (const entry of listing) {
          if (++entries > 1000) throw new ObservationError("bounds");
          const child = NodePath.join(path, entry.name);
          if (entry.isDirectory()) await scan(child, depth + 1);
          else if (entry.isFile()) {
            // Keep both ends, including disconnected old-only records and logs
            // whose current ref has disappeared. Git's log walk can omit these.
            for (const line of (await read(child)).toString().split("\n")) {
              if (!line) continue;
              const record =
                /^(?<old>[a-f0-9]{40}|[a-f0-9]{64}) (?<next>[a-f0-9]{40}|[a-f0-9]{64}) [^\0\n\t]+ -?\d+ [+-]\d{4}(?:\t[^\0\n]*)?$/.exec(
                  line,
                )?.groups;
              if (!record || record.old!.length !== record.next!.length)
                throw new ObservationError("malformed");
              add(record.old!);
              add(record.next!);
            }
          } else throw new ObservationError("malformed");
        }
        if (before !== snapshot(await directory.stat({ bigint: true })))
          throw new ObservationError("native_read");
      } finally {
        await directory.close();
      }
    };
    await scan(logs, 0);
  } else if (backend === "reftable") {
    const objectFormat = (await g(["rev-parse", "--show-object-format"])).toString().trim();
    if (!["sha1", "sha256"].includes(objectFormat)) throw new ObservationError("malformed");
    const observation = await observeReftable(
      NodePath.join(current.git_dir, "reftable"),
      objectFormat as "sha1" | "sha256",
      { remaining },
    );
    if (observation.outcome !== "complete") throw new ObservationError(observation.errorClass);
    for (const tip of observation.endpoints) {
      // A decoded endpoint must exist and peel to a commit before containment.
      // Missing/non-commit objects cannot become an empty successful history.
      await g(["cat-file", "-e", `${tip}^{commit}`]);
      add(tip);
    }
  } else throw new ObservationError("malformed");
  return [...tips].sort();
}

export interface QualificationResult {
  schema: "workspace-qualification/v1";
  authority_effect: "none";
  outcome: "retirable" | "hold" | "unknown";
  level: "contained" | "branch-retained" | null;
  reasons: string[];
  decision: "propose" | "hold" | "unknown";
  binding?: Binding;
  head?: string;
  branch?: string | null;
  containingRefs?: string[];
  preservationTips?: string[];
  untrackedPaths?: string[];
  ignored?: IgnoredResult[];
  /**
   * Classifies each reason by what removal would lose. It never changes
   * `outcome` or `decision`; `recoverability.verdict` is
   * `retirable_after_preserve` when every hold is preservable.
   */
  recoverability?: Recoverability;
  /** What a preserve commit would carry and exclude. Present only when a preservable hold exists. */
  preservePlan?: PreservePlan;
  consumers?: ReturnType<typeof consumerDecision>;
  capturedConfig?: Record<string, string>;
  sparsePatterns?: string;
  adminDigest?: string;
  checkoutDigest?: string;
  fingerprint?: string;
  observationMs: number;
  observationFailure?: { stage: ObservationStage; errorClass: ObservationErrorClass };
  details?: ReasonDetail[];
  lineageObservation?: Awaited<ReturnType<typeof completionLineage>>;
}
function parseRegistrations(bytes: Buffer) {
  return bytes
    .toString()
    .split("\0\0")
    .filter(Boolean)
    .map((block) =>
      Object.fromEntries(
        block
          .split("\0")
          .filter(Boolean)
          .map((field) => {
            const index = field.indexOf(" ");
            return index < 0 ? [field, true] : [field.slice(0, index), field.slice(index + 1)];
          }),
      ),
    );
}

// A porcelain path alone does not establish which admin entry Git will remove.
// Refuse alternative spellings and relative links when exact reciprocity is unproved.
async function exactRegistration(
  bound: Binding,
  branch: string,
  head: string,
  registrations: ReturnType<typeof parseRegistrations>,
) {
  const matching = [];
  for (const row of registrations) {
    if (typeof row.worktree !== "string") return false;
    if (row.branch === branch || (await physicalPath(row.worktree)) === bound.path)
      matching.push(row);
  }
  const [own] = matching;
  if (
    matching.length !== 1 ||
    own?.worktree !== bound.path ||
    own.branch !== branch ||
    own.HEAD !== head ||
    Object.hasOwn(own, "locked") ||
    Object.hasOwn(own, "prunable") ||
    Object.hasOwn(own, "detached") ||
    bound.git_dir !== NodePath.join(bound.git_common_dir, "worktrees", bound.admin_id)
  )
    return false;
  const link = NodePath.join(bound.path, ".git");
  return (
    (await readBounded(link, 65536)).equals(Buffer.from("gitdir: " + bound.git_dir + "\n")) &&
    (await readBounded(NodePath.join(bound.git_dir, "gitdir"), 65536)).equals(
      Buffer.from(link + "\n"),
    )
  );
}

export async function registrationMatches(
  projectRoot: string,
  bound: Binding,
  qualification: QualificationResult,
  expected: "present" | "absent",
) {
  const common = await git(projectRoot, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if ((await NodeFSP.realpath(common.toString().replace(/\n$/u, ""))) !== bound.git_common_dir)
    return false;
  const registrations = parseRegistrations(
    await git(projectRoot, ["worktree", "list", "--porcelain", "-z"]),
  );
  const { branch, head } = qualification;
  if (!branch || !head) return false;
  if (expected === "absent") {
    if ((await exists(bound.git_dir)) || (await exists(bound.path))) return false;
    for (const row of registrations)
      if (
        typeof row.worktree !== "string" ||
        row.branch === branch ||
        (await physicalPath(row.worktree)) === bound.path
      )
        return false;
    return true;
  }
  return (
    canonical(await binding(bound.path)) === canonical(bound) &&
    (await exactRegistration(bound, branch, head, registrations))
  );
}

export async function qualify(input: QualificationInput): Promise<QualificationResult> {
  const started = performance.now(),
    reasons = new Set<string>(),
    unknown = new Set<string>();
  const result: QualificationResult = {
    schema: "workspace-qualification/v1",
    authority_effect: "none",
    outcome: "unknown",
    level: null,
    reasons: [],
    decision: "unknown",
    observationMs: 0,
  };
  let stage: ObservationStage = "identity";
  const g = async (args: string[]) => {
    const remaining = 60000 - (performance.now() - started);
    if (remaining <= 0) throw new ObservationError("timeout");
    return git(input.worktree, args, Math.min(10000, remaining));
  };
  const finish = () => {
    if (performance.now() - started > 60000) {
      // Elapsed time can recover on a later pass. Only actual inventory limits should
      // add bound_exceeded, which excludes a completed settlement from retries.
      unknown.add("observation_failed");
      result.observationFailure ??= { stage, errorClass: "timeout" };
    }
    result.reasons = [...new Set([...reasons, ...unknown])].sort();
    result.outcome = reasons.size ? "hold" : unknown.size ? "unknown" : "retirable";
    result.recoverability = classifyRecoverability({
      reasons: result.reasons,
      unknown,
      plan: result.preservePlan,
      ignored: result.ignored,
    });
    if (result.outcome !== "retirable") result.level = null;
    result.decision = result.outcome === "retirable" ? "propose" : result.outcome;
    const lineage = [
      ...(input.lineage ? [input.lineage] : []),
      ...(result.lineageObservation?.lineage ?? []),
    ];
    result.details = result.reasons.flatMap((reason) => {
      if (reason === "active_consumer" && input.dutyDetails?.length) return [...input.dutyDetails];
      if (reason === "consumer_evidence_unavailable") {
        return Object.entries(result.consumers?.coverage ?? {})
          .filter(([, probe]) => probe.reason !== null)
          .map(([name, probe]) => ({
            reason,
            target: input.worktree,
            root: input.worktree,
            category: "unavailable_observation" as const,
            fact: `${name}: ${probe.reason}. ${probe.limits.join("; ")}`,
            missingFact: `fresh_complete_${name}_observation`,
            lineage,
            nextAction: `Obtain only this target's ${name} readback from its named native owner; ${probe.limits.join("; ")}`,
          }));
      }
      const roots =
        result.ignored?.filter((item) => item.reason === reason).map((item) => item.path) ?? [];
      return (roots.length ? roots : [input.worktree]).map((root) => {
        const missing = [
          "unattested_ignored",
          "attestation_unverifiable",
          "repository_durability_unproven",
          "native_evidence_unavailable",
        ].includes(reason);
        const unique = [
          "dirty_tracked",
          "untracked",
          "preservation_unverified",
          "attestation_mismatch",
        ].includes(reason);
        const active = ["active_consumer", "obligation", "setup_unfinalized"].includes(reason);
        const unavailable = unknown.has(reason);
        return {
          reason,
          target: input.worktree,
          root,
          category: active
            ? "active_use"
            : unique
              ? "unique_work"
              : unavailable
                ? "unavailable_observation"
                : missing
                  ? "missing_proof"
                  : "protection",
          fact:
            reason === "observation_failed" && result.observationFailure
              ? `Qualification observation failed at ${result.observationFailure.stage} (${result.observationFailure.errorClass}).`
              : reason === "unattested_ignored"
                ? "Ignored content has no verified producer baseline or applicable coverage."
                : reason === "attestation_mismatch"
                  ? "Current content differs from the existing producer baseline."
                  : reason,
          missingFact:
            reason === "observation_failed" && result.observationFailure
              ? `fresh_complete_${result.observationFailure.stage}_observation`
              : missing
                ? reason === "unattested_ignored"
                  ? "producer_content_baseline_or_exact_coverage_or_preservation"
                  : reason
                : unavailable
                  ? "fresh_complete_target_observation"
                  : null,
          lineage,
          nextAction: active
            ? "Resolve the named live consumer or actual producer obligation, then re-observe this target."
            : unique || missing
              ? "Preserve this exact root or use independently valid owner coverage; cleanup must not manufacture a producer baseline."
              : unavailable
                ? "Repeat only the unavailable target observation with its owning adapter."
                : "Resolve this named protection before evaluating retirement.",
        } as ReasonDetail;
      });
    });
    result.observationMs = performance.now() - started;
    result.fingerprint = sha256(
      canonical({
        binding: result.binding,
        head: result.head,
        branch: result.branch,
        containingRefs: result.containingRefs,
        preservationTips: result.preservationTips,
        untrackedPaths: result.untrackedPaths,
        ignored: result.ignored,
        capturedConfig: result.capturedConfig,
        sparsePatterns: result.sparsePatterns,
        adminDigest: result.adminDigest,
        checkoutDigest: result.checkoutDigest,
        reasons: result.reasons,
        level: result.level,
        processBasis: result.consumers?.coverage.process?.processPolicy?.basisDigest,
      }),
    );
    return result;
  };
  try {
    let current: Binding;
    try {
      current = await binding(input.worktree);
    } catch {
      reasons.add("identity_mismatch");
      return finish();
    }
    result.binding = current;
    if (canonical(current) !== canonical(input.expected)) {
      reasons.add("identity_mismatch");
      return finish();
    }
    result.lineageObservation = await completionLineage(current.git_dir, current);
    if (current.git_dir === current.git_common_dir) {
      reasons.add("primary_checkout");
      return finish();
    }
    stage = "registration";
    const registrations = parseRegistrations(await g(["worktree", "list", "--porcelain", "-z"]));
    const own = registrations.find((row) => row.worktree === current.path);
    if (!own) reasons.add("identity_mismatch");
    if (own?.locked) reasons.add("locked");
    // Exact removal also consumes the linked administrative directory.
    const protectedRoots =
      input.exactBranch === undefined ? [current.path] : [current.path, current.git_dir];
    for (const root of input.projectRoots) {
      if (await dependsOnCheckout(root, protectedRoots)) {
        reasons.add("project_root");
        break;
      }
    }
    stage = "head";
    result.head = (await g(["rev-parse", "HEAD"])).toString().trim();
    result.branch =
      (
        await g(["symbolic-ref", "-q", "HEAD"]).catch((cause: unknown) => {
          if ((cause as { code?: number }).code === 1) return Buffer.alloc(0);
          throw cause;
        })
      )
        .toString()
        .replace(/\r?\n$/u, "") || null;
    if (input.exactBranch !== undefined) {
      if (
        current.path !== input.worktree ||
        result.branch !== `refs/heads/${input.exactBranch}` ||
        !(await exactRegistration(current, result.branch, result.head, registrations))
      )
        reasons.add("binding_changed");
      if (!result.branch || ["refs/heads/main", "refs/heads/master"].includes(result.branch))
        reasons.add("protected_branch");
    }
    stage = "tracked_status";
    const status = (
      await g([
        "-c",
        "status.showUntrackedFiles=all",
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ])
    )
      .toString()
      .split("\0");
    const untracked: string[] = [];
    const changed: string[] = [];
    const restaged: string[] = [];
    for (let i = 0; i < status.length; i++) {
      const item = status[i]!;
      if (!item) continue;
      const code = item.slice(0, 2),
        path = item.slice(3);
      if (code === "??") untracked.push(path);
      else {
        reasons.add("dirty_tracked");
        changed.push(path);
        // Both columns set: the index holds a version that neither HEAD nor the working file has.
        if (!code.includes(" ")) restaged.push(path);
        // A rename or copy lists its origin next; the origin path is a deletion to preserve.
        if (code.includes("R") || code.includes("C")) changed.push(status[++i]!);
      }
    }
    result.untrackedPaths = untracked;
    if (input.exactBranch !== undefined && untracked.length) reasons.add("untracked");
    if (untracked.length > 10000) reasons.add("untracked_paths_bound");
    if (
      untracked.some(
        (path) =>
          input.coverage?.keepMode !== "tracked-changes" ||
          !input.coverage?.exactRoots?.includes(NodePath.join(current.path, path)),
      )
    )
      reasons.add("untracked");
    stage = "index_flags";
    const flaggedIndex = await g(["ls-files", "-v", "-z"]);
    const listing = flaggedIndex.toString();
    const flags = listing
      .split("\0")
      .filter((line) => line && (line[0] === line[0]!.toLowerCase() || line[0] === "S"));
    let symlinksDisabled: boolean | undefined;
    if (
      flags.length > 2000 ||
      !flaggedIndex.equals(Buffer.from(listing)) ||
      (listing.length > 0 && !listing.endsWith("\0"))
    )
      reasons.add("index_flags");
    else
      for (const entry of flags) {
        const path = entry.slice(2);
        if (!/^[hSs] /u.test(entry) || !path) {
          reasons.add("index_flags");
          continue;
        }
        // "--" alone still interprets pathspec magic. Require exactly one
        // stage-zero record, including the original name and NUL terminator.
        const stageBytes = await g([
          "--literal-pathspecs",
          "ls-files",
          "--stage",
          "-z",
          "--",
          path,
        ]);
        const header = /^(100644|100755|120000) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t/u.exec(
          stageBytes.toString(),
        );
        if (!header || !stageBytes.equals(Buffer.from(header[0] + path + "\0"))) {
          reasons.add("index_flags");
          continue;
        }
        const absolute = NodePath.join(current.path, path);
        if (!(await exists(absolute))) {
          if (entry[0] !== "S") reasons.add("index_flags");
          continue;
        }
        const stat = await NodeFSP.lstat(absolute);
        const link = header[1] === "120000";
        let matches = link
          ? stat.isSymbolicLink()
          : stat.isFile() && Boolean(stat.mode & 0o100) === (header[1] === "100755");
        // Legacy cleanup also recognizes Git's plain-file checkout of link text.
        // Exact proposals require the indexed type even with core.symlinks disabled.
        if (input.exactBranch === undefined && link && stat.isFile() && !(stat.mode & 0o100)) {
          symlinksDisabled ??= (
            await g(["config", "--type=bool", "--default=true", "core.symlinks"])
          ).equals(Buffer.from("false\n"));
          matches = symlinksDisabled;
        }
        if (!matches) {
          reasons.add("index_flags");
          continue;
        }
        // A tracked symlink's blob records its link text, never the referent.
        const content = await readBounded(absolute, 16 * 1024 * 1024, stat.isSymbolicLink());
        if (!content.equals(await g(["cat-file", "blob", header[2]!]))) reasons.add("index_flags");
      }
    stage = "operation_state";
    for (const file of [
      "MERGE_HEAD",
      "MERGE_AUTOSTASH",
      "FETCH_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "REBASE_HEAD",
      "rebase-apply",
      "rebase-merge",
      "sequencer",
      "BISECT_LOG",
    ])
      if (await exists(NodePath.join(current.git_dir, file))) reasons.add("operation_in_progress");
    if ((await g(["for-each-ref", "--format=%(refname)", ...localRefNamespaces])).length)
      reasons.add("per_worktree_refs");
    const anchored = storeAnchored(input, current);
    stage = "ref_containment";
    const containing = (await g(["for-each-ref", "--contains", result.head, "--format=%(refname)"]))
      .toString()
      .split(/\r?\n/u)
      .filter(Boolean);
    // The executor creates these after final qualification. They preserve objects
    // but must not change this candidate's containment comparison during removal.
    const ownRecovery = `refs/retired-worktrees/${incarnation(current)}/`;
    const other = containing.filter(
      (ref) =>
        ref !== result.branch &&
        !ref.startsWith(ownRecovery) &&
        !localRef(ref) &&
        !transientRef(ref),
    );
    result.containingRefs = other;
    if (!anchored && !other.some((ref) => ref.startsWith("refs/remotes/"))) {
      // Unanchored object stores never establish durable restoration, even with a ref.
      reasons.add("repository_durability_unproven");
    }
    result.level = other.length ? "contained" : "branch-retained";
    stage = "candidate_reflog";
    const tips = await candidateReflog(
      current,
      g,
      () => 60000 - (performance.now() - started),
      input.exactBranch !== undefined,
    );
    stage = "reflog_containment";
    const orphan: string[] = [];
    if (tips.length === 1) {
      const tip = tips[0]!;
      const refs = (await g(["for-each-ref", "--contains", tip, "--format=%(refname)"]))
        .toString()
        .split(/\r?\n/u)
        .filter(Boolean);
      if (!refs.some((ref) => !transientRef(ref) && !localRef(ref))) orphan.push(tip);
    } else if (tips.length > 1) {
      // A missing reflog commit leaves its reachability unknown, even if name-rev skips it.
      await g(["rev-parse", ...tips.map((tip) => `${tip}^{commit}`)]);
      const excluded = [...localRefNamespaces, ...transientNamespaces].map(
        (prefix) => `--exclude=${prefix}*`,
      );
      const lines = (await g(["name-rev", "--exclude=refs/stash", ...excluded, ...tips]))
        .toString()
        .split("\n");
      const kept = new Set(
        lines.filter((line) => !line.endsWith(" undefined")).map((line) => line.split(" ", 1)[0]),
      );
      orphan.push(...tips.filter((tip) => !kept.has(tip)).slice(0, 51));
    }
    if (orphan.length > 50) reasons.add("orphan_commits_bound");
    result.preservationTips = [
      ...new Set([...orphan, ...(!result.branch && !other.length ? [result.head] : [])]),
    ];
    stage = "object_dependencies";
    const alternates = NodePath.join(current.git_common_dir, "objects/info/alternates");
    if (await exists(alternates))
      for (const alternate of (await readBounded(alternates, 65536))
        .toString()
        .split("\n")
        .filter(Boolean)) {
        const objectRoot = NodePath.resolve(current.git_common_dir, "objects", alternate);
        if (
          !input.durableRepositories.some((root) => inside(objectRoot, root)) ||
          input.temporaryRoots.some((root) => inside(objectRoot, root))
        )
          reasons.add("object_dependency");
      }
    stage = "submodules";
    const index = (await g(["ls-files", "--stage", "-z"])).toString().split("\0").filter(Boolean);
    if (index.length > 1000000) unknown.add("bound_exceeded");
    // Git's status never enters a repository whose folder also holds tracked files.
    const folders = new Set<string>();
    for (const line of index) {
      let folder = NodePath.posix.dirname(line.slice(line.indexOf("\t") + 1));
      while (folder !== "." && !folders.has(folder)) {
        folders.add(folder);
        folder = NodePath.posix.dirname(folder);
      }
    }
    for (const folder of folders) {
      if (performance.now() - started > 60000) throw new ObservationError("timeout");
      const marker = await exists(NodePath.join(current.path, folder, ".git")).catch((cause) => {
        // The working tree can replace a tracked directory with a regular file.
        if ((cause as NodeJS.ErrnoException).code === "ENOTDIR") return false;
        throw cause;
      });
      if (marker) {
        reasons.add("nested_repository");
        break;
      }
    }
    for (const line of index)
      if (line.startsWith("160000 ")) {
        const path = line.slice(line.indexOf("\t") + 1);
        if (
          (await exists(NodePath.join(current.path, path))) &&
          (await NodeFSP.readdir(NodePath.join(current.path, path))).length
        )
          reasons.add("populated_submodules");
      }
    for (const modules of [
      NodePath.join(current.git_dir, "modules"),
      NodePath.join(current.git_common_dir, "modules"),
    ])
      if ((await exists(modules)) && (await NodeFSP.readdir(modules)).length)
        reasons.add("submodule_gitdirs");
    stage = "worktree_config";
    result.capturedConfig = {};
    const config = NodePath.join(current.git_dir, "config.worktree");
    if (await exists(config)) {
      const pairs = (await g(["config", "--null", "--file", config, "--list"]))
        .toString()
        .split("\0")
        .filter(Boolean);
      for (const pair of pairs) {
        const [key, ...rest] = pair.split("\n");
        if (
          !["core.sparsecheckout", "core.sparsecheckoutcone", "index.sparse"].includes(
            key!.toLowerCase(),
          )
        )
          reasons.add("worktree_config_unpreservable");
        else result.capturedConfig[key!] = rest.join("\n");
      }
      const patterns = NodePath.join(current.git_dir, "info/sparse-checkout");
      if (await exists(patterns))
        result.sparsePatterns = (await readBounded(patterns, 1024 * 1024)).toString();
    }
    if (input.nativeRecreation === "unsupported") reasons.add("native_recreation_unsupported");
    if (input.nativeRecreation === "unknown") unknown.add("native_evidence_unavailable");
    stage = "ignored_content";
    const ignoredRaw = await ignoredRoots(current.path, g);
    if (ignoredRaw.length > 1000000) throw new Error("bound_exceeded");
    result.ignored = [];
    for (const root of ignoredRaw) {
      const preserved = input.preservations?.find((p) => p.source === root);
      const classified = await classifyIgnored({
        worktree: current.path,
        root,
        common: current.git_common_dir,
        coverage: input.coverage,
        sidecar: input.attestations?.[root],
        preservation: preserved,
        targets: [current.path],
        temporaryRoots: input.temporaryRoots,
        registered: input.registeredStores,
      });
      result.ignored.push(classified);
      if (
        input.exactBranch !== undefined &&
        (classified.basis !== "attested_content" || !classified.manifestSha256)
      )
        reasons.add("unattested_ignored");
      if (classified.reason)
        (classified.outcome === "unknown" ? unknown : reasons).add(classified.reason);
    }
    stage = "preservation";
    for (const record of input.preservations ?? [])
      if (
        !(await verifyPreservation(
          record,
          [current.path],
          current.git_common_dir,
          input.temporaryRoots,
        ))
      )
        reasons.add("preservation_unverified");
    stage = "preserve_plan";
    if (
      !reasons.has("untracked_paths_bound") &&
      ["dirty_tracked", "untracked", "repository_durability_unproven"].some((reason) =>
        reasons.has(reason),
      )
    )
      result.preservePlan = await planPreservation({
        worktree: current.path,
        tracked: changed,
        restaged,
        untracked: reasons.has("untracked") ? untracked : [],
        checkpoint: () => {
          if (performance.now() - started > 60000) throw new ObservationError("timeout");
        },
      });
    stage = "consumers";
    const running = NodePath.join(current.path, ".t3/setup-running");
    if (await exists(running)) reasons.add("setup_unfinalized");
    if (await exists(NodePath.join(current.path, ".t3/setup-unfinalized")))
      reasons.add("setup_unfinalized");
    if ((await outputObligations(current.path)).length) reasons.add("obligation");
    // Consumers are observed under the requested spelling, which may traverse a symlink
    // (macOS /var, /tmp, or a linked T3 home) to the canonical binding path.
    result.consumers = consumerDecision(
      input.worktree === current.path ? protectedRoots : [...protectedRoots, input.worktree],
      input.consumers,
    );
    result.consumers.holds.forEach((reason) => reasons.add(reason));
    result.consumers.unknown.forEach((reason) => unknown.add(reason));
    stage = "identity_recheck";
    if (input.exactBranch !== undefined && !reasons.size && !unknown.size)
      Object.assign(
        result,
        await deletionInventory(current, result, input.attestations, index, started + 60000),
      );
    if (canonical(await binding(current.path)) !== canonical(current))
      reasons.add("identity_mismatch");
    return finish();
  } catch (cause) {
    if (
      cause instanceof Error &&
      ["unaccounted_admin_entry", "unaccounted_checkout_entry"].includes(cause.message)
    ) {
      reasons.add(cause.message);
      return finish();
    }
    result.observationFailure = { stage, errorClass: errorClass(cause) };
    unknown.add("observation_failed");
    unknown.add(
      cause instanceof Error && cause.message === "bound_exceeded"
        ? "bound_exceeded"
        : "observation_failed",
    );
    return finish();
  }
}

// J3 must invoke this while holding the reservation; this helper supplies no exclusion or deletion authority.
// `preserve` accepts a target that stays preservable with the same holds and the same preserve selection.
export async function finalCheck(
  input: QualificationInput,
  previous: QualificationResult,
  accept: "retirable" | "preserve" = "retirable",
) {
  const fresh = await qualify(input);
  const fact = (r: QualificationResult) =>
    canonical({
      binding: r.binding,
      head: r.head,
      branch: r.branch,
      containingRefs: r.containingRefs,
      preservationTips: r.preservationTips,
      untrackedPaths: r.untrackedPaths,
      ignored: r.ignored,
      capturedConfig: r.capturedConfig,
      sparsePatterns: r.sparsePatterns,
      adminDigest: r.adminDigest,
      checkoutDigest: r.checkoutDigest,
      processBasis: r.consumers?.coverage.process?.processPolicy?.basisDigest,
    });
  const admissible =
    accept === "retirable"
      ? fresh.outcome === "retirable"
      : preservable(fresh) &&
        canonical(fresh.reasons) === canonical(previous.reasons) &&
        canonical(preserveSelection(fresh)) === canonical(preserveSelection(previous));
  return { result: fresh, conflict: !admissible || fact(fresh) !== fact(previous) };
}
