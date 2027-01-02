// oxlint-disable effecttsgo/node-builtin-import -- Task-owned synthetic filesystem/SQLite fixtures; every fixture has exact finally cleanup.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeChildProcess from "node:child_process";
import * as NodeTimersPromises from "node:timers/promises";
import { fixture, command, completeConsumers } from "./Conformance.testkit.ts";
import { canonical, openAbsolute, openRelative } from "./Filesystem.ts";
import {
  attest,
  binding,
  type Binding,
  contentManifest,
  manifestBytes,
  verify,
} from "./OutputAttestation.ts";
import { classifyIgnored, coveredClasses, REGENERABLE_ROOT_NAMES } from "./IgnoredClassifier.ts";
import {
  participantGuard,
  reservationQueueSizeForTesting,
  reservationTransaction,
} from "./ParticipantGuard.ts";
import { beginProduction, finishProduction, outputObligations } from "./ProducerFinalizer.ts";
import { qualify, finalCheck } from "./Qualification.ts";
import { policyProbe } from "./LinuxInfrastructureEvidence.testkit.ts";
import { consumerDecision, processProbe, serviceProbe } from "./ConsumerProbe.ts";

function withSharedReader(run: (bound: Binding, reader: NodeSqlite.DatabaseSync) => Promise<void>) {
  return fixture(async ({ input }) => {
    const bound = input.expected;
    await reservationTransaction(bound, async () => {});
    const reader = new NodeSqlite.DatabaseSync(
      NodePath.join(bound.git_common_dir, "workspace-lifecycle/reservations.sqlite3"),
      { readOnly: true },
    );
    try {
      // A shared lock allows BEGIN IMMEDIATE but blocks the writer's COMMIT.
      reader.exec("BEGIN; SELECT * FROM reservations");
      await run(bound, reader);
    } finally {
      reader.close();
    }
  });
}

export const behaviorCases: Record<string, () => Promise<void>> = {
  "fresh valid exclusion qualifies while changed valid basis invalidates proposal and final check":
    async () =>
      fixture(async ({ input }) => {
        input.consumers.process = await policyProbe();
        const first = await qualify(input);
        NodeAssert.equal(first.outcome, "retirable");
        input.consumers.process = await policyProbe();
        input.consumers.process.observedAt -= 1;
        NodeAssert.equal((await finalCheck(input, first)).conflict, false);
        input.consumers.process = await policyProbe("b".repeat(64));
        const changed = await finalCheck(input, first);
        NodeAssert.equal(changed.result.outcome, "retirable");
        NodeAssert.equal(changed.conflict, true);
        NodeAssert.notEqual(changed.result.fingerprint, first.fingerprint);
      }),
  "descriptor-relative root duplication retains the directory and rejects symlink entries":
    async () =>
      fixture(async ({ base, worktree }) => {
        const root = NodePath.join(worktree, "build");
        await NodeFSP.mkdir(root);
        const directory = await openAbsolute(root, true);
        try {
          const copy = await openRelative(directory, "", true);
          try {
            NodeAssert.equal((await copy.stat()).ino, (await directory.stat()).ino);
            NodeAssert.notEqual(copy.fd, directory.fd);
          } finally {
            await copy.close();
          }
          await NodeFSP.symlink(base, NodePath.join(root, "escape"));
          await NodeAssert.rejects(openRelative(directory, "escape", true));
        } finally {
          await directory.close();
        }
      }),
  "wire ordering matches Unicode scalar order and invalid symlink bytes never become proof":
    async () =>
      fixture(async ({ worktree }) => {
        const entries = ["😀", "\ue000"].map((relpath) => ({
          relpath,
          type: "file",
          size: 0,
          mode: 420,
          sha256: "0".repeat(64),
        }));
        NodeAssert.deepEqual(
          manifestBytes(entries)
            .toString()
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line).relpath),
          ["\ue000", "😀"],
        );
        const root = NodePath.join(worktree, "build");
        await NodeFSP.mkdir(root);
        await NodeFSP.symlink(Buffer.from([255]), NodePath.join(root, "invalid-target"));
        NodeAssert.equal((await contentManifest(root)).observation.verification, "unverifiable");
      }),
  "two-pass proof binds additions, modes, targets, immutable baselines and incarnation": async () =>
    fixture(async ({ base, worktree, input }) => {
      const root = NodePath.join(worktree, "build");
      await NodeFSP.mkdir(root);
      await NodeFSP.writeFile(NodePath.join(root, "a"), "abc");
      // This scenario changes an authenticated 0644 baseline to 0600 even under a private umask.
      await NodeFSP.chmod(NodePath.join(root, "a"), 0o644);
      NodeAssert.equal((await NodeFSP.lstat(NodePath.join(root, "a"))).mode & 0o777, 0o644);
      await NodeFSP.symlink(NodePath.join(base, "never-read"), NodePath.join(root, "link"));
      const record = await attest({
        worktree,
        root,
        producer: "fixture",
        status: "succeeded",
        participantGuard,
      });
      NodeAssert.equal((await verify(record.sidecar, worktree)).verification, "content");
      const second = await attest({
        worktree,
        root,
        producer: "fixture",
        status: "failed",
        participantGuard,
      });
      NodeAssert.notEqual(record.sidecar, second.sidecar);
      NodeAssert.equal(second.status, "failed");
      await NodeFSP.chmod(NodePath.join(root, "a"), 0o600);
      NodeAssert.equal((await verify(record.sidecar, worktree)).verification, "mismatch");
      await NodeFSP.chmod(NodePath.join(root, "a"), 0o644);
      await NodeFSP.unlink(NodePath.join(root, "link"));
      await NodeFSP.symlink("changed-target", NodePath.join(root, "link"));
      NodeAssert.equal((await verify(record.sidecar, worktree)).verification, "mismatch");
      await NodeFSP.writeFile(
        NodePath.join(input.expected.git_dir, "workspace-provenance.json"),
        canonical({ incarnation_id: "new-incarnation" }),
      );
      NodeAssert.equal((await verify(record.sidecar, worktree)).reason, "identity_mismatch");
    }),
  "protection scan refuses unreadable sensitive files before hashing and cannot follow directory symlinks":
    async () =>
      fixture(async ({ base, worktree, input }) => {
        const root = NodePath.join(worktree, "build");
        await NodeFSP.mkdir(root);
        await NodeFSP.writeFile(NodePath.join(root, "a"), "output");
        await NodeFSP.writeFile(NodePath.join(root, ".env"), "synthetic protected fixture", {
          mode: 0,
        });
        const proof = await contentManifest(root);
        NodeAssert.deepEqual(proof.observation.reasons, ["sensitive_ignored"]);
        NodeAssert.equal(proof.payload.length, 0);
        const result = await classifyIgnored({
          worktree,
          root,
          common: input.expected.git_common_dir,
          coverage: { exactRoots: [root], classes: ["declared_cache"] },
        });
        NodeAssert.equal(result.reason, "sensitive_ignored");
        await NodeFSP.mkdir(NodePath.join(root, "nested"));
        await NodeFSP.symlink(NodePath.join(base, "outside"), NodePath.join(root, "nested/.git"));
        NodeAssert.equal(
          (
            await classifyIgnored({
              worktree,
              root,
              common: input.expected.git_common_dir,
              coverage: { exactRoots: [root] },
            })
          ).reason,
          "nested_repository",
        );
        const linked = NodePath.join(worktree, "symlink-output");
        await NodeFSP.symlink(root, linked);
        NodeAssert.equal((await contentManifest(linked)).observation.verification, "unverifiable");
      }),
  "recognized roots still protect registered and bare common stores": async () =>
    fixture(async ({ base, worktree, input }) => {
      const root = NodePath.join(worktree, "cache"),
        bare = NodePath.join(root, "store.git");
      await NodeFSP.mkdir(root);
      await command(root, ["init", "--bare", bare]);
      const classified = await classifyIgnored({
        worktree,
        root,
        common: input.expected.git_common_dir,
        coverage: { exactRoots: [root] },
        registered: [{ path: NodePath.join(base, "external-checkout"), common: bare }],
      });
      NodeAssert.equal(classified.reason, "shared_common_store");
      NodeAssert.equal(
        (
          await classifyIgnored({
            worktree,
            root,
            common: input.expected.git_common_dir,
            coverage: { exactRoots: [root] },
          })
        ).reason,
        "nested_repository",
      );
      NodeAssert.ok(
        (await contentManifest(root)).observation.reasons.includes("nested_repository"),
      );
    }),
  "bounds may shorten but cannot expand and malformed evidence cannot become a baseline":
    async () =>
      fixture(async ({ worktree }) => {
        const root = NodePath.join(worktree, "build");
        await NodeFSP.mkdir(root);
        await NodeFSP.writeFile(NodePath.join(root, "a"), "abc");
        NodeAssert.ok(
          (await contentManifest(root, { bytes: 2 })).observation.reasons.includes(
            "bound_exceeded",
          ),
        );
        await NodeAssert.rejects(contentManifest(root, { seconds: 301 }), /invalid_bounds/);
        const record = await attest({
          worktree,
          root,
          producer: "fixture",
          status: "cancelled",
          participantGuard,
        });
        NodeAssert.equal(record.status, "cancelled");
        await NodeFSP.appendFile(record.sidecar.replace(/\.json$/, ".manifest.jsonl"), "altered\n");
        NodeAssert.equal((await verify(record.sidecar, worktree)).verification, "mismatch");
        NodeAssert.equal(
          (await verify(record.sidecar + ".absent", worktree)).verification,
          "unverifiable",
        );
      }),
  "cheap finalization records ownership and all terminal outcomes without hashing or proving disposability":
    async () =>
      fixture(async ({ worktree }) => {
        const root = NodePath.join(worktree, "node_modules");
        await NodeFSP.mkdir(root);
        await NodeFSP.writeFile(NodePath.join(root, ".env"), "synthetic", { mode: 0 });
        for (const status of ["succeeded", "failed", "cancelled"] as const) {
          const session = await beginProduction(worktree, "fixture", [root]);
          const result = await finishProduction(session, status);
          NodeAssert.equal(result.status, status);
          NodeAssert.equal(result.owner, "fixture");
          NodeAssert.equal(result.outcome, "retained");
          NodeAssert.equal(result.proofStatus, "deferred");
          NodeAssert.deepEqual(result.sidecars, []);
          NodeAssert.deepEqual(result.reasons, ["content_verification_deferred"]);
          NodeAssert.equal(
            await NodeFSP.stat(
              NodePath.join(session.record.binding.git_dir, "workspace-outputs"),
            ).catch(() => null),
            null,
          );
          await NodeAssert.rejects(finishProduction(session, status), /already_finalized/);
        }
        NodeAssert.deepEqual(await outputObligations(worktree), []);
      }),
  "explicit producer finalization captures content, unknown effects remain durable and target-local":
    async () =>
      fixture(async ({ worktree, input }) => {
        const root = NodePath.join(worktree, "build");
        await NodeFSP.mkdir(root);
        await NodeFSP.writeFile(NodePath.join(root, "a"), "abc");
        const session = await beginProduction(worktree, "fixture", [root]);
        const result = await finishProduction(session, "failed", [], { verifyContent: true });
        NodeAssert.equal(result.outcome, "retained");
        NodeAssert.equal(result.sidecars.length, 1);
        NodeAssert.equal(result.proofStatus, "attested");
        NodeAssert.equal((await verify(result.sidecars[0]!, worktree)).verification, "content");
        const unfinished = await beginProduction(worktree, "unknown-script", []);
        await finishProduction(unfinished, "cancelled");
        NodeAssert.equal((await outputObligations(worktree))[0]?.status, "cancelled");
        NodeAssert.ok(
          (
            await qualify({ ...input, attestations: { [root]: result.sidecars[0]! } })
          ).reasons.includes("obligation"),
        );
      }),
  "reservation transactions let the holder's timer run while a sibling waits": async () =>
    fixture(async ({ input }) => {
      const bound = input.expected;
      const entered = Promise.withResolvers<void>();
      const first = reservationTransaction(bound, async (db) => {
        db.exec("INSERT INTO reservations VALUES ('first', 'test', 'pending')");
        const start = performance.now();
        entered.resolve();
        await NodeTimersPromises.setTimeout(40);
        NodeAssert.ok(performance.now() - start < 750, "sibling blocked the event loop");
        return "committed";
      });
      await Promise.race([entered.promise, first]);
      const second = reservationTransaction(
        { ...bound, admin_id: "sibling" },
        async (db) => db.prepare("SELECT record FROM reservations").get()?.record,
        1000,
      );
      NodeAssert.deepEqual(await Promise.allSettled([first, second]), [
        { status: "fulfilled", value: "committed" },
        { status: "fulfilled", value: "pending" },
      ]);
    }),
  "reservation transactions reject a symlinked common directory before opening the store":
    async () =>
      fixture(async ({ base, input }) => {
        const bound = input.expected;
        const alias = NodePath.join(base, "alias");
        await NodeFSP.symlink(bound.git_common_dir, alias);
        await NodeAssert.rejects(
          reservationTransaction({ ...bound, git_common_dir: alias }, async () =>
            NodeAssert.fail("followed a symlink into the common store"),
          ),
          { code: /^(ELOOP|ENOTDIR)$/ },
        );
        await NodeAssert.rejects(
          NodeFSP.lstat(NodePath.join(bound.git_common_dir, "workspace-lifecycle")),
          { code: "ENOENT" },
        );
        NodeAssert.equal(reservationQueueSizeForTesting(), 0);
      }),
  "reservation transactions share a queue across directory spellings and recover after failure":
    async () =>
      fixture(async ({ input }) => {
        const bound = input.expected;
        const entered = Promise.withResolvers<void>();
        const failure = Object.assign(new Error("action failed"), { errcode: 5 });
        let attempts = 0;
        const first = reservationTransaction(bound, async (db) => {
          attempts++;
          db.exec("INSERT INTO reservations VALUES ('first', 'test', 'rollback')");
          entered.resolve();
          await NodeTimersPromises.setTimeout(40);
          throw failure;
        });
        await Promise.race([entered.promise, first]);
        // No SQLite retries are available to hide a separate queue for the alias.
        const second = reservationTransaction(
          { ...bound, git_common_dir: `${bound.git_common_dir}/` },
          async (db) => db.prepare("SELECT * FROM reservations").all(),
          0,
        );
        NodeAssert.deepEqual(await Promise.allSettled([first, second]), [
          { status: "rejected", reason: failure },
          { status: "fulfilled", value: [] },
        ]);
        NodeAssert.equal(attempts, 1);
      }),
  "reservation transactions preserve the domain error when SQLite refuses rollback": async () =>
    fixture(async ({ input }) => {
      const failure = new Error("retiring");
      let deniedRollback = false;
      await NodeAssert.rejects(
        reservationTransaction(input.expected, async (db) => {
          db.exec("INSERT INTO reservations VALUES ('first', 'test', 'rollback')");
          db.setAuthorizer((code, operation) => {
            if (code === NodeSqlite.constants.SQLITE_TRANSACTION && operation === "ROLLBACK") {
              deniedRollback = true;
              return NodeSqlite.constants.SQLITE_DENY;
            }
            return NodeSqlite.constants.SQLITE_OK;
          });
          throw failure;
        }),
        (cause) => cause === failure,
      );
      NodeAssert.equal(deniedRollback, true);
      await reservationTransaction(
        input.expected,
        async (db) => {
          NodeAssert.deepEqual(db.prepare("SELECT * FROM reservations").all(), []);
        },
        0,
      );
    }),
  "reservation transactions yield to an external lock and preserve busy errors on timeout":
    async () =>
      fixture(async ({ input }) => {
        const bound = input.expected;
        await reservationTransaction(bound, async () => {});
        const path = NodePath.join(
          bound.git_common_dir,
          "workspace-lifecycle/reservations.sqlite3",
        );
        const external = new NodeSqlite.DatabaseSync(path);
        try {
          external.exec("BEGIN IMMEDIATE");
          const start = performance.now();
          const release = NodeTimersPromises.setTimeout(80).then(() => {
            external.exec("COMMIT");
            NodeAssert.ok(performance.now() - start < 750, "busy wait blocked the release timer");
          });
          const writer = reservationTransaction(bound, async () => "entered", 1000);
          NodeAssert.deepEqual(await Promise.allSettled([release, writer]), [
            { status: "fulfilled", value: undefined },
            { status: "fulfilled", value: "entered" },
          ]);

          external.exec("BEGIN IMMEDIATE");
          const waiting = performance.now();
          await NodeAssert.rejects(
            reservationTransaction(bound, async () => NodeAssert.fail("entered while locked"), 50),
            { code: "ERR_SQLITE_ERROR", errcode: 5 },
          );
          NodeAssert.ok(performance.now() - waiting >= 50, "gave up before the deadline");
          external.exec("ROLLBACK");
          NodeAssert.equal(reservationQueueSizeForTesting(), 0);
        } finally {
          external.close();
        }
      }),
  "reservation COMMIT yields to a transient reader without replaying the action": async () =>
    withSharedReader(async (bound, reader) => {
      const written = Promise.withResolvers<void>();
      let actionCalls = 0;
      let writtenAt = 0;
      const writer = reservationTransaction(
        bound,
        async (db) => {
          actionCalls++;
          db.exec("INSERT INTO reservations VALUES ('first', 'test', 'committed')");
          writtenAt = performance.now();
          written.resolve();
        },
        1000,
      );
      await Promise.race([written.promise, writer]);
      const release = NodeTimersPromises.setTimeout(40).then(() => {
        reader.exec("COMMIT");
        NodeAssert.ok(performance.now() - writtenAt < 750, "COMMIT blocked the release timer");
      });
      NodeAssert.deepEqual(await Promise.allSettled([writer, release]), [
        { status: "fulfilled", value: undefined },
        { status: "fulfilled", value: undefined },
      ]);
      NodeAssert.equal(actionCalls, 1);
      NodeAssert.equal(
        reader.prepare("SELECT record FROM reservations").get()?.record,
        "committed",
      );
    }),
  "reservation COMMIT times out and rolls back when a reader keeps its shared lock": async () =>
    withSharedReader(async (bound, reader) => {
      let actionCalls = 0;
      let writtenAt = 0;
      await NodeAssert.rejects(
        reservationTransaction(
          bound,
          async (db) => {
            actionCalls++;
            db.exec("INSERT INTO reservations VALUES ('first', 'test', 'rollback')");
            writtenAt = performance.now();
          },
          50,
        ),
        { code: "ERR_SQLITE_ERROR", errcode: 5 },
      );
      NodeAssert.equal(actionCalls, 1);
      NodeAssert.ok(performance.now() - writtenAt >= 50, "COMMIT gave up before the deadline");
      reader.exec("ROLLBACK");
      NodeAssert.deepEqual(reader.prepare("SELECT * FROM reservations").all(), []);
      NodeAssert.equal(reservationQueueSizeForTesting(), 0);
    }),
  "reservation transactions release idle queues independently on failure and success": async () =>
    fixture(async ({ base, input }) => {
      const bound = input.expected;
      const other = { ...bound, git_common_dir: base };
      await reservationTransaction(bound, async () => {
        NodeAssert.equal(reservationQueueSizeForTesting(), 1);
        await NodeAssert.rejects(
          reservationTransaction(other, async () => {
            NodeAssert.equal(reservationQueueSizeForTesting(), 2);
            throw new Error("aborted");
          }),
          /aborted/,
        );
        NodeAssert.equal(reservationQueueSizeForTesting(), 1);
      });
      NodeAssert.equal(reservationQueueSizeForTesting(), 0);
    }),
  "guard holds its transaction through writes and any target reservation refuses publication":
    async () =>
      fixture(async ({ worktree, input }) => {
        const bound = input.expected;
        await participantGuard(bound, async () => {
          const path = NodePath.join(
            bound.git_common_dir,
            "workspace-lifecycle/reservations.sqlite3",
          );
          const attempt = NodeChildProcess.spawnSync(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `import {DatabaseSync} from 'node:sqlite'; const db=new DatabaseSync(process.argv[1]);try{db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');process.exitCode=3;}catch{process.stdout.write('locked');}finally{db.close();}`,
              path,
            ],
            { encoding: "utf8", timeout: 3000 },
          );
          NodeAssert.equal(attempt.status, 0, attempt.stderr);
          NodeAssert.equal(attempt.stdout, "locked");
        });
        const path = NodePath.join(
            bound.git_common_dir,
            "workspace-lifecycle/reservations.sqlite3",
          ),
          db = new NodeSqlite.DatabaseSync(path);
        try {
          db.exec("BEGIN IMMEDIATE");
          db.prepare("INSERT INTO reservations VALUES(?,?,?)").run(
            bound.admin_id,
            "different-incarnation",
            "malformed row still excludes",
          );
          db.exec("COMMIT");
        } finally {
          db.close();
        }
        let wrote = false;
        await NodeAssert.rejects(
          participantGuard(bound, async () => {
            wrote = true;
          }),
          /retiring/,
        );
        NodeAssert.equal(wrote, false);
        await NodeAssert.rejects(beginProduction(worktree, "fixture", []), /retiring/);
        NodeAssert.equal(
          await NodeFSP.stat(NodePath.join(bound.git_dir, "workspace-output-obligations")).catch(
            () => null,
          ),
          null,
        );
      }),
  "guard passes absent common stores without creating and refuses malformed stores": async () =>
    fixture(async ({ base, input }) => {
      const absent = NodePath.join(base, "absent-common");
      NodeAssert.equal(
        await participantGuard({ ...input.expected, git_common_dir: absent }, async () => 42),
        42,
      );
      NodeAssert.equal(await NodeFSP.stat(absent).catch(() => null), null);
      const parent = NodePath.join(input.expected.git_common_dir, "workspace-lifecycle");
      await NodeFSP.mkdir(parent);
      await NodeFSP.writeFile(NodePath.join(parent, "reservations.sqlite3"), "malformed store");
      await NodeAssert.rejects(participantGuard(input.expected, async () => 42));
    }),
  "consumer evidence names the missing adapter, freshness and platform limits without retaining argv":
    async () =>
      fixture(async ({ worktree, base }) => {
        const consumers = completeConsumers(1000);
        consumers.services = {
          ...consumers.services,
          status: "partial",
          limits: ["loaded services not observed"],
        };
        const decision = consumerDecision(worktree, consumers, 1000);
        NodeAssert.deepEqual(decision.unknown, ["consumer_evidence_unavailable"]);
        NodeAssert.equal(decision.coverage.services?.reason, "incomplete_services_coverage");
        NodeAssert.equal(
          consumerDecision(worktree, completeConsumers(0), 120001).coverage.native?.reason,
          "stale_or_invalid_observation",
        );
        const file = NodePath.join(base, "fixture.service");
        await NodeFSP.writeFile(
          file,
          "ExecStart=" + worktree + "/bin/server --synthetic-secret=do-not-emit",
        );
        const services = await serviceProbe(worktree, [file]);
        NodeAssert.equal(services.status, "partial");
        NodeAssert.deepEqual(services.paths, [worktree]);
        NodeAssert.ok(!JSON.stringify(services).includes("do-not-emit"));
        const unsupported = await processProbe(worktree, "win32");
        NodeAssert.equal(unsupported.status, "unavailable");
        NodeAssert.ok(unsupported.limits.includes("unsupported platform"));
      }),
  "Linux and Darwin process adapters report cwd, executable text and argv with partial coverage on failures":
    async () => {
      const target = "/fixture/checkout";
      const io = {
        uid: () => 501,
        list: async () => ["1", "2"],
        statUid: async () => 501,
        readlink: async (path: string) =>
          path.endsWith("cwd") ? target + "/working" : target + "/executable",
        read: async (path: string) =>
          path.endsWith("cmdline")
            ? "server\0--cwd=" + target + "/source\0--token=synthetic-do-not-emit"
            : "1000-2000 r-xp 0000 00:00 1 " + target + "/mapped\n",
        command: async (file: string, args: string[]) =>
          file.endsWith("lsof")
            ? "p1\nn" + target + "/working\nn" + target + "/mapped\n"
            : args.includes("-axo")
              ? "1 501\n2 0"
              : "server --cwd=" + target + "/source --token=synthetic-do-not-emit",
      };
      for (const platform of ["linux", "darwin"] as const) {
        const probe = await processProbe(target, platform, io);
        NodeAssert.equal(probe.status, "complete");
        NodeAssert.ok(probe.paths.includes(target));
        NodeAssert.ok(probe.paths.includes(target + "/mapped"));
        NodeAssert.ok(!JSON.stringify(probe).includes("synthetic-do-not-emit"));
        const failed = await processProbe(target, platform, {
          ...io,
          read: async () => {
            throw Error("unreadable");
          },
          command: async (file, args) => {
            if (file.endsWith("lsof")) throw Error("unavailable");
            return io.command(file, args);
          },
        });
        NodeAssert.equal(failed.status, "partial");
      }
    },
  "final check detects a new ignored root and stale bindings without acquiring removal authority":
    async () =>
      fixture(async ({ worktree, input }) => {
        const initial = await qualify(input);
        NodeAssert.equal(initial.outcome, "retirable");
        await NodeFSP.mkdir(NodePath.join(worktree, "build"));
        await NodeFSP.writeFile(NodePath.join(worktree, "build/note"), "unique");
        NodeAssert.equal((await finalCheck(input, initial)).conflict, true);
        const stale = await qualify({
          ...input,
          expected: { ...input.expected, ino: input.expected.ino + 1 },
        });
        NodeAssert.deepEqual(stale.reasons, ["identity_mismatch"]);
        NodeAssert.equal(stale.authority_effect, "none");
        NodeAssert.equal((await binding(worktree)).ino, input.expected.ino);
      }),
  "the default regenerable classes cover the named roots only when the class is selected":
    async () =>
      fixture(async ({ repo, worktree }) => {
        const common = await command(repo, ["rev-parse", "--git-common-dir"]).then((dir) =>
          NodePath.resolve(repo, dir),
        );
        const classify = (root: string, classes?: string[]) =>
          classifyIgnored({
            worktree,
            root,
            common,
            targets: [worktree],
            coverage: classes ? { classes } : undefined,
          });
        for (const name of [...REGENERABLE_ROOT_NAMES, "notes"]) {
          const root = NodePath.join(worktree, name);
          await NodeFSP.mkdir(root);
          await NodeFSP.writeFile(NodePath.join(root, "file"), "generated\n");
          const covered = await classify(root, ["regenerable_output"]);
          if (name === "notes") {
            NodeAssert.equal(covered.reason, "unattested_ignored", name);
            continue;
          }
          NodeAssert.deepEqual(
            [covered.outcome, covered.basis],
            ["disposable", "regenerable_output"],
            name,
          );
          // Nothing but the selected class makes these roots disposable.
          NodeAssert.equal((await classify(root)).reason, "unattested_ignored", name);
          NodeAssert.equal((await classify(root, ["declared_cache"])).reason, "unattested_ignored");
        }
        const mod = NodePath.join(worktree, "gopath/pkg/mod");
        await NodeFSP.mkdir(NodePath.join(mod, "example.com/m@v1.0.0"), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(mod, "example.com/m@v1.0.0/main.go"), "package m\n");
        await NodeFSP.chmod(NodePath.join(mod, "example.com/m@v1.0.0/main.go"), 0o444);
        for (const directory of ["example.com/m@v1.0.0", "example.com", ""])
          await NodeFSP.chmod(NodePath.join(mod, directory), 0o555);
        try {
          NodeAssert.equal((await classify(mod, ["regenerable_output"])).outcome, "disposable");
          // Git reports the topmost ignored directory, here the container of the module cache.
          NodeAssert.equal(
            (await classify(NodePath.join(worktree, "gopath"), ["regenerable_output"])).outcome,
            "disposable",
          );
          // A container with any file outside a regenerable directory is not regenerable.
          await NodeFSP.mkdir(NodePath.join(worktree, "mixed/node_modules"), { recursive: true });
          await NodeFSP.writeFile(NodePath.join(worktree, "mixed/node_modules/dep"), "x\n");
          await NodeFSP.writeFile(NodePath.join(worktree, "mixed/notes.txt"), "unique\n");
          NodeAssert.equal(
            (await classify(NodePath.join(worktree, "mixed"), ["regenerable_output"])).reason,
            "unattested_ignored",
          );
          // Only pkg/mod is a module cache; another directory under pkg is not.
          await NodeFSP.mkdir(NodePath.join(worktree, "other/pkg/data"), { recursive: true });
          await NodeFSP.writeFile(NodePath.join(worktree, "other/pkg/data/file"), "unique\n");
          NodeAssert.equal(
            (await classify(NodePath.join(worktree, "other/pkg"), ["regenerable_output"])).reason,
            "unattested_ignored",
          );
        } finally {
          for (const directory of ["", "example.com", "example.com/m@v1.0.0"])
            await NodeFSP.chmod(NodePath.join(mod, directory), 0o755);
        }
      }),
  "a regenerable descendant cannot clear a sensitive ignored container": async () =>
    fixture(async ({ worktree, input }) => {
      const container = NodePath.join(worktree, "notes");
      const secret = NodePath.join(container, ".env.local");
      const build = NodePath.join(secret, "build");
      await NodeFSP.mkdir(build, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(build, "data"), "synthetic\n");
      const classes = ["regenerable_output"];
      const qualification = await qualify({ ...input, coverage: { classes } });
      NodeAssert.equal(qualification.outcome, "hold");
      NodeAssert.equal(qualification.recoverability?.reasons.sensitive_ignored, "unrecreatable");
      NodeAssert.deepEqual(qualification.recoverability?.regenerable, []);
      // Git may report the container, the sensitive directory, or just the output root.
      for (const root of [container, secret, build]) {
        const result = await classifyIgnored({
          worktree,
          root,
          common: input.expected.git_common_dir,
          coverage: { classes, exactRoots: [root] },
        });
        NodeAssert.equal(result.outcome, "hold", root);
        NodeAssert.equal(result.reason, "sensitive_ignored", root);
      }
    }),
  "regenerable roots cannot cover special entries or ambiguous names": async () =>
    fixture(async ({ worktree, input }) => {
      const classify = (root: string) =>
        classifyIgnored({
          worktree,
          root,
          common: input.expected.git_common_dir,
          coverage: { classes: ["regenerable_output"], exactRoots: [root] },
        });
      const build = NodePath.join(worktree, "build");
      const dependencies = NodePath.join(worktree, "node_modules");
      await NodeFSP.mkdir(build);
      await NodeFSP.mkdir(dependencies);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(build, "pipe")]);
      const ambiguous = NodePath.join(dependencies, "\ufffd.tsbuildinfo");
      await NodeFSP.writeFile(ambiguous, "unique\n");
      NodeAssert.equal((await classify(build)).reason, "attestation_unverifiable");
      NodeAssert.equal((await classify(dependencies)).reason, "observation_failed");
      NodeAssert.equal((await classify(ambiguous)).reason, "observation_failed");
    }),
  "unattested ignored names alone do not grant regenerable discard": async () =>
    fixture(async ({ worktree, input }) => {
      const classify = (relative: string) =>
        classifyIgnored({
          worktree,
          root: NodePath.join(worktree, relative),
          common: input.expected.git_common_dir,
          coverage: { classes: ["regenerable_output"] },
        });
      for (const name of [
        ".generated",
        ".expo",
        "dist-electron",
        "workstream-test-browsers",
        ".vite-hooks/_",
        "ios",
        "android",
        ".t3",
      ]) {
        const root = NodePath.join(worktree, name);
        await NodeFSP.mkdir(root, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(root, "local"), "unique\n");
        NodeAssert.equal((await classify(name)).reason, "unattested_ignored", name);
      }
      NodeAssert.equal((await classify(".vite-hooks")).reason, "unattested_ignored");
      for (const name of ["app.tsbuildinfo", ".DS_Store", ".env.tsbuildinfo"]) {
        await NodeFSP.writeFile(NodePath.join(worktree, name), "unique\n");
        NodeAssert.equal(
          (await classify(name)).reason,
          name === ".env.tsbuildinfo" ? "sensitive_ignored" : "unattested_ignored",
          name,
        );
      }
    }),
  "dependency roots skip the name walk, output roots hold only user-placed secret names, and a nested repository holds every kind":
    async () =>
      fixture(async ({ repo, worktree }) => {
        const common = NodePath.resolve(
          repo,
          await command(repo, ["rev-parse", "--git-common-dir"]),
        );
        const classify = (root: string, classes = ["regenerable_output"]) =>
          classifyIgnored({ worktree, root, common, targets: [worktree], coverage: { classes } });
        const put = async (relative: string) => {
          const path = NodePath.join(worktree, relative);
          await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
          await NodeFSP.writeFile(path, "x\n");
          return path;
        };
        // Dependency-install roots come from a package manager: no name is examined.
        for (const relative of [
          "node_modules/a/credentials.js",
          "node_modules/b/.env.local",
          ".venv/lib/.pypirc",
          "venv/lib/id_rsa",
          "node_modules/c/deploy.pem",
          "gopath/pkg/mod/example.com/m@v1/.npmrc",
        ]) {
          await put(relative);
          const result = await classify(NodePath.join(worktree, relative.split("/")[0]!));
          NodeAssert.equal(result.outcome, "disposable", relative);
          NodeAssert.equal(result.basis, "regenerable_output", relative);
        }
        // Build, output and cache roots hold the exact user-placed secret path.
        for (const relative of [
          "build/.env",
          "dist/cert.pem",
          "out/server.key",
          "target/bundle.p12",
          "coverage/client.pfx",
          ".cache/.netrc",
          ".next/nested/.env.production",
        ]) {
          const path = await put(relative);
          const result = await classify(NodePath.join(worktree, relative.split("/")[0]!));
          NodeAssert.equal(result.outcome, "hold", relative);
          NodeAssert.equal(result.reason, "sensitive_ignored", relative);
          NodeAssert.deepEqual(result.paths, [path], relative);
        }
        // The broader preserve-set names never apply inside a regenerable root.
        for (const relative of [
          "__pycache__/service-credentials.json",
          ".tox/id_ed25519",
          ".mypy_cache/.pypirc",
          ".turbo/.npmrc",
          ".gradle/credentials.properties",
        ]) {
          await put(relative);
          const result = await classify(NodePath.join(worktree, relative.split("/")[0]!));
          NodeAssert.equal(result.outcome, "disposable", relative);
        }
        // An owner who names the exact path accepts its loss.
        const secret = await put("DerivedData/.env");
        NodeAssert.equal(
          (
            await classifyIgnored({
              worktree,
              root: NodePath.join(worktree, "DerivedData"),
              common,
              targets: [worktree],
              coverage: { classes: ["regenerable_output"], sensitivePaths: [secret] },
            })
          ).outcome,
          "disposable",
        );
        // A nested repository holds both kinds, including one inside a sensitive-named directory.
        for (const relative of [
          "node_modules/pkg/.git/HEAD",
          "coverage/.git/HEAD",
          ".venv/lib/credentials/.git/HEAD",
        ]) {
          await put(relative);
          const result = await classify(NodePath.join(worktree, relative.split("/")[0]!));
          NodeAssert.equal(result.outcome, "hold", relative);
          // The general walk does not descend a sensitive-named directory, so it may report that instead.
          NodeAssert.ok(
            ["nested_repository", "sensitive_ignored"].includes(result.reason ?? ""),
            relative,
          );
          if (!relative.includes("credentials"))
            NodeAssert.equal(result.reason, "nested_repository", relative);
        }
        // A bare repository has no .git entry.
        await NodeFSP.mkdir(NodePath.join(worktree, "build/bare/objects"), { recursive: true });
        await NodeFSP.mkdir(NodePath.join(worktree, "build/bare/refs"), { recursive: true });
        await put("build/bare/HEAD");
        await NodeFSP.rm(NodePath.join(worktree, "build/.env"));
        const bare = await classify(NodePath.join(worktree, "build"));
        NodeAssert.equal(bare.reason, "nested_repository");
        // Sample, example and template env files are not secrets.
        await put(".nuxt/.env.example");
        NodeAssert.equal((await classify(NodePath.join(worktree, ".nuxt"))).outcome, "disposable");
        // Without the class the same roots stay held.
        NodeAssert.equal(
          (await classify(NodePath.join(worktree, "venv"), [])).reason,
          "sensitive_ignored",
        );
      }),
  "the regenerable switch defaults on in the rules and narrows when saved off": async () =>
    fixture(async ({ repo, worktree }) => {
      const common = NodePath.resolve(repo, await command(repo, ["rev-parse", "--git-common-dir"]));
      const root = NodePath.join(worktree, "dist");
      await NodeFSP.mkdir(root);
      await NodeFSP.writeFile(NodePath.join(root, "out.js"), "x\n");
      const outcome = (rules: Parameters<typeof coveredClasses>[0]) =>
        classifyIgnored({
          worktree,
          root,
          common,
          targets: [worktree],
          coverage: { classes: coveredClasses(rules) },
        });
      NodeAssert.deepEqual(
        coveredClasses({
          worktreeCoveredDiscard: ["declared_cache"],
          worktreeRegenerableDiscard: true,
        }),
        ["declared_cache", "regenerable_output"],
      );
      NodeAssert.equal(
        (await outcome({ worktreeCoveredDiscard: [], worktreeRegenerableDiscard: true })).outcome,
        "disposable",
      );
      NodeAssert.equal(
        (await outcome({ worktreeCoveredDiscard: [], worktreeRegenerableDiscard: false })).reason,
        "unattested_ignored",
      );
    }),
  "setup unknown effects survive missing producer records": async () =>
    fixture(async ({ worktree, input }) => {
      await NodeFSP.mkdir(NodePath.join(worktree, ".t3"));
      await NodeFSP.writeFile(
        NodePath.join(worktree, ".t3/setup-unfinalized"),
        "setup_unfinalized\n",
      );
      NodeAssert.ok((await qualify(input)).reasons.includes("setup_unfinalized"));
    }),
};
