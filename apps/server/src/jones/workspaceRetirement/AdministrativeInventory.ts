// oxlint-disable effecttsgo/node-builtin-import -- Descriptor-bound observation of the linked Git directory that Git removes with the checkout.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import {
  canonical,
  fdPath,
  git,
  openAbsolute,
  readBounded,
  sha256,
  snapshot,
} from "./Filesystem.ts";
import type { Binding } from "./OutputAttestation.ts";
import type { QualificationResult } from "./Qualification.ts";

const directories = new Set([
  "refs",
  "logs",
  "workspace-outputs",
  "workspace-completions",
  "workspace-output-obligations",
]);
const required = ["HEAD", "gitdir", "commondir", "index"];
const productionName = /^[a-z0-9][a-z0-9._-]{0,23}-[a-f0-9]{32}\.json$/u;

function requireKnown(valid: boolean): asserts valid {
  if (!valid) throw new Error("unaccounted_admin_entry");
}

const strings = (values: unknown) =>
  Array.isArray(values) && values.every((value) => typeof value === "string");
const knownFields = (record: object, fields: readonly string[]) =>
  Object.keys(record).every((field) => fields.includes(field));

// Git removes the entire admin tree, even files it never consults for status.
// This deliberately supports only the ordinary files backend and known Jones
// records. Keep the digest, never file contents or arbitrary names, in receipts.
export async function administrativeDigest(
  bound: Binding,
  facts: QualificationResult,
  attestations: Readonly<Record<string, string>> = {},
) {
  const { head, branch } = facts;
  if (!head || !branch || ![40, 64].includes(head.length)) throw new Error("identity_mismatch");
  const files = new Map<string, string>();
  const stamps = new Map<string, string>();
  const outputs = new Map<string, string>();
  for (const root of facts.ignored ?? []) {
    const sidecar = attestations[root.path];
    if (!sidecar || !root.manifestSha256 || root.basis !== "attested_content") continue;
    const name = NodePath.basename(sidecar);
    requireKnown(
      productionName.test(name) &&
        NodePath.dirname(sidecar) === NodePath.join(bound.git_dir, "workspace-outputs"),
    );
    outputs.set(name, root.manifestSha256);
  }
  let budget = 32 * 1024 * 1024;
  const deadline = performance.now() + 5000;
  const checkBudget = () => {
    if (stamps.size > 1000 || performance.now() > deadline) throw new Error("bound_exceeded");
  };
  const scan = async (relative: string) => {
    const path = NodePath.join(bound.git_dir, relative);
    const directory = await openAbsolute(path, true);
    try {
      const opened = await directory.stat({ bigint: true });
      requireKnown(
        opened.dev === BigInt(bound.git_dir_dev) &&
          (relative !== "" || opened.ino === BigInt(bound.git_dir_ino)),
      );
      stamps.set(relative, snapshot(opened));
      for await (const child of await NodeFSP.opendir(fdPath(directory.fd))) {
        checkBudget();
        const name = child.name;
        const key = relative ? relative + "/" + name : name;
        requireKnown(!name.includes("\ufffd") && !stamps.has(key));
        if (child.isDirectory()) {
          requireKnown(!relative && directories.has(name));
          await scan(key);
          continue;
        }
        requireKnown(child.isFile());
        const file = NodePath.join(path, name);
        const stat = await NodeFSP.lstat(file, { bigint: true });
        requireKnown(stat.isFile() && stat.dev === opened.dev && stat.nlink === 1n);
        stamps.set(key, snapshot(stat));
        const read = async (limit = 65536) => {
          const bytes = await readBounded(file, Math.min(limit, budget));
          budget -= bytes.length;
          files.set(key, sha256(bytes));
          return bytes;
        };
        if (key === "HEAD")
          requireKnown((await read()).equals(Buffer.from("ref: " + branch + "\n")));
        else if (key === "gitdir")
          requireKnown(
            (await read()).equals(Buffer.from(NodePath.join(bound.path, ".git") + "\n")),
          );
        else if (key === "commondir") requireKnown((await read()).equals(Buffer.from("../..\n")));
        else if (key === "index") {
          const bytes = await read(budget);
          const hashSize = head.length / 2;
          requireKnown(
            bytes.length >= 12 + hashSize &&
              bytes.subarray(0, 4).equals(Buffer.from("DIRC")) &&
              NodeCrypto.createHash(hashSize === 20 ? "sha1" : "sha256")
                .update(bytes.subarray(0, -hashSize))
                .digest()
                .equals(bytes.subarray(-hashSize)),
          );
        } else if (key === "ORIG_HEAD") {
          // candidateReflog includes this root ref in the containment proof.
          const bytes = await read();
          requireKnown(bytes.length === head.length + 1 && /^[a-f0-9]+\n$/u.test(bytes.toString()));
        } else if (key === "logs/HEAD") {
          // candidateReflog validates every record and accounts for both endpoints.
          await read(1024 * 1024);
        } else if (key === "COMMIT_EDITMSG") {
          const message = await read();
          const commit = await git(bound.path, ["cat-file", "commit", head], 5000);
          const start = commit.indexOf("\n\n");
          requireKnown(start !== -1 && message.equals(commit.subarray(start + 2)));
        } else if (key === "workspace-provenance.json") {
          const { Provenance } = await import("../workspaceLifecycle/Protocol.ts");
          const decodeProvenance = Schema.decodePromise(Schema.fromJsonString(Provenance), {
            onExcessProperty: "error",
          });
          const record = await decodeProvenance((await read()).toString());
          requireKnown(
            record.target.gitDirectory === bound.git_dir &&
              record.target.cwd === bound.path &&
              record.target.gitCommonDirectory === bound.git_common_dir,
          );
        } else if (relative === "workspace-completions" && /^[a-f0-9]{32}\.json$/u.test(name)) {
          const text = (await read()).toString();
          const record = JSON.parse(text);
          requireKnown(
            text === JSON.stringify(record) + "\n" &&
              record.schema === "workspace-output-observation/v1" &&
              record.proofStatus === "deferred" &&
              typeof record.producer === "string" &&
              typeof record.owner === "string" &&
              ["succeeded", "failed", "cancelled"].includes(record.status) &&
              strings(record.roots) &&
              strings(record.omittedEnrichment) &&
              record.worktree === bound.path &&
              record.lineage?.gitDirectory === bound.git_dir &&
              record.lineage.gitCommonDirectory === bound.git_common_dir &&
              strings(Object.values(record.lineage)) &&
              record.lineage.rootDevice === String(bound.dev) &&
              record.lineage.rootInode === String(bound.ino) &&
              knownFields(record, [
                "schema",
                "proofStatus",
                "worktree",
                "lineage",
                "producer",
                "owner",
                "roots",
                "status",
                "omittedEnrichment",
              ]),
          );
        } else if (relative === "workspace-output-obligations" && productionName.test(name)) {
          // outputObligations validates the record, its binding and its resolution.
          const text = (await read()).toString();
          const record = JSON.parse(text);
          requireKnown(
            text === canonical(record) + "\n" &&
              knownFields(record, [
                "schema",
                "id",
                "producer",
                "owner",
                "worktree",
                "binding",
                "started_at",
                "status",
                "outcome",
                "proofStatus",
                "roots",
                "sidecars",
                "reasons",
                "finished_at",
                "rev",
                "holders",
                "resolution",
                "supersedes",
              ]),
          );
        } else if (key === "workspace-output-obligations-cursor.json") {
          const text = (await read(4096)).toString();
          const { after } = JSON.parse(text);
          requireKnown(
            typeof after === "string" &&
              (!after || productionName.test(after)) &&
              text === canonical({ after }),
          );
        } else if (relative === "workspace-outputs" && outputs.has(name)) {
          // Only the pair already verified for a selected output is disposable.
          const text = (await read()).toString();
          const record = JSON.parse(text);
          requireKnown(
            text === canonical(record) + "\n" &&
              knownFields(record, [
                "schema",
                "id",
                "producer",
                "producer_version",
                "incarnation",
                "roots",
                "status",
                "started_at",
                "finished_at",
                "manifest",
              ]) &&
              knownFields(record.roots[0], [
                "path",
                "entries",
                "logical_bytes",
                "allocated_bytes",
                "listing_digest",
                "verification",
                "content_manifest_sha256",
                "reasons",
              ]) &&
              record.schema === "output-attestation/v1" &&
              record.id + ".json" === name &&
              record.manifest === record.id + ".manifest.jsonl" &&
              record.roots?.[0]?.content_manifest_sha256 === outputs.get(name),
          );
        } else if (relative === "workspace-outputs" && name.endsWith(".manifest.jsonl")) {
          const expected = outputs.get(name.slice(0, -".manifest.jsonl".length) + ".json");
          requireKnown(!!expected && sha256(await read(budget)) === expected);
        } else throw new Error("unaccounted_admin_entry");
      }
    } finally {
      await directory.close();
    }
  };
  await scan("");
  requireKnown(required.every((file) => files.has(file)));
  for (const name of outputs.keys())
    requireKnown(
      files.has("workspace-outputs/" + name) &&
        files.has("workspace-outputs/" + name.slice(0, -5) + ".manifest.jsonl"),
    );
  // Check parents last to catch a new sibling or a path swap during the scan.
  for (const [key, stamp] of [...stamps].reverse()) {
    checkBudget();
    requireKnown(
      snapshot(await NodeFSP.lstat(NodePath.join(bound.git_dir, key), { bigint: true })) === stamp,
    );
  }
  return sha256(
    canonical({ entries: Object.fromEntries(stamps), files: Object.fromEntries(files) }),
  );
}
