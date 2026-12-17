// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { validateNativeStoreAuthorityPath } from "./nativeStoreAuthorityPath.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import {
  acquireExistingNativeAuthorityReadUse,
  advanceNativeStoreAuthority,
  advanceNativeAuthorityRestore,
  fenceNativeAuthorityRestore,
  decodeNativeStoreAuthorityState,
  fenceNativeStoreAuthority,
  initializeNativeStoreAuthority,
  initializeNativeStoreAuthorityForBaseDir,
  nativeStoreAuthorityPaths,
  readNativeStoreAuthorityState,
} from "./nativeStoreAuthorityPersistence.ts";

const withDirectory = (run: (directory: string) => void): void => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-native-authority-test-"));
  try {
    run(NodePath.join(root, "authority"));
  } finally {
    if (process.env.NW_AUTHORITY_PREPARATION_EVIDENCE_DIR === undefined)
      NodeFS.rmSync(root, { recursive: true, force: true });
  }
};

describe("native store authority persistence", () => {
  it("enrolls only from the persisted T3 environment identity", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-native-enroll-test-"));
    try {
      NodeFS.mkdirSync(NodePath.join(root, "userdata"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(root, "userdata", "environment-id"),
        "environment-native-enrollment\n",
      );
      NodeFS.mkdirSync(NodePath.join(root, "runtime"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(root, "runtime", "service-state.json"),
        JSON.stringify({ protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.0.0" }),
        { mode: 0o600 },
      );
      const state = initializeNativeStoreAuthorityForBaseDir(root, SERVICE_LAUNCHER_PROTOCOL);
      expect(state.environment_id).toBe("environment-native-enrollment");
      expect(state.state).toBe("active");
      expect(() =>
        initializeNativeStoreAuthorityForBaseDir(root, SERVICE_LAUNCHER_PROTOCOL),
      ).not.toThrow();
    } finally {
      if (process.env.NW_AUTHORITY_PREPARATION_EVIDENCE_DIR === undefined)
        NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects authority directories overlapping state, backups, and symlink aliases", () => {
    withDirectory((directory) => {
      const root = NodePath.dirname(directory);
      NodeFS.mkdirSync(NodePath.join(root, "userdata"));
      NodeFS.symlinkSync(NodePath.join(root, "userdata"), NodePath.join(root, "alias"));
      for (const target of [
        root,
        NodePath.join(root, "userdata", "authority"),
        NodePath.join(root, "alias", "missing"),
        NodePath.join(root, "runtime", "db-backup", "authority"),
      ]) {
        expect(() => validateNativeStoreAuthorityPath(root, target)).toThrow("overlaps");
      }
      expect(() => validateNativeStoreAuthorityPath(root, directory)).not.toThrow();
    });
  });

  it("creates one private authority and advances only after a durable fence", () => {
    withDirectory((authorityStateDir) => {
      const environmentId = "environment-native-authority";
      const initial = initializeNativeStoreAuthority(authorityStateDir, environmentId);
      expect(initial.authority_namespace).toMatch(/^t3-native:[0-9a-f-]{36}$/);
      expect(initial.store_generation).toBe(1);
      expect(initial.state).toBe("active");
      expect(NodeFS.statSync(authorityStateDir).mode & 0o777).toBe(0o700);
      expect(
        NodeFS.statSync(nativeStoreAuthorityPaths(authorityStateDir).statePath).mode & 0o777,
      ).toBe(0o600);

      const restarted = initializeNativeStoreAuthority(authorityStateDir, environmentId);
      expect(restarted).toEqual(initial);

      const fenced = fenceNativeStoreAuthority(authorityStateDir, environmentId);
      expect(fenced.state).toBe("fenced");
      expect(fenced.transition_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(() => readNativeStoreAuthorityState(authorityStateDir)).not.toThrow();

      const databasePath = NodePath.join(NodePath.dirname(authorityStateDir), "state.sqlite");
      NodeFS.writeFileSync(databasePath, "SQLite format 3\0");
      const active = advanceNativeStoreAuthority(authorityStateDir, environmentId, databasePath);
      expect(active.state).toBe("active");
      expect(active.transition_id).toBeNull();
      expect(active.store_generation).toBe(2);
      expect(readNativeStoreAuthorityState(authorityStateDir)).toEqual(active);
    });
  });

  it("excludes a live writer across processes without unlinking the lock database", () => {
    withDirectory((authorityStateDir) => {
      initializeNativeStoreAuthority(authorityStateDir, "env-live-lock");
      const lockDatabasePath = NodePath.join(
        authorityStateDir,
        "native-store-authority-v1.lock.sqlite",
      );
      expect(NodeFS.statSync(lockDatabasePath).mode & 0o777).toBe(0o600);
      const lockDatabase = new NodeSqlite.DatabaseSync(lockDatabasePath);
      try {
        lockDatabase.exec("BEGIN EXCLUSIVE");
        expect(() => fenceNativeStoreAuthority(authorityStateDir, "env-live-lock")).toThrow();
        const contender = NodeChildProcess.spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `
            const authority = await import(process.argv[1]);
            try {
              authority.fenceNativeStoreAuthority(process.argv[2], "env-live-lock");
              process.exitCode = 2;
            } catch (error) {
              if (error.code !== "source_unavailable") throw error;
            }
          `,
            new URL("./nativeStoreAuthorityPersistence.ts", import.meta.url).href,
            authorityStateDir,
          ],
          { timeout: 10_000, encoding: "utf8" },
        );
        expect(contender.error).toBeUndefined();
        expect(contender.status, contender.stderr).toBe(0);
        expect(readNativeStoreAuthorityState(authorityStateDir).state).toBe("active");
        expect(NodeFS.existsSync(lockDatabasePath)).toBe(true);
      } finally {
        lockDatabase.close();
      }
      expect(fenceNativeStoreAuthority(authorityStateDir, "env-live-lock").state).toBe("fenced");
      expect(NodeFS.existsSync(lockDatabasePath)).toBe(true);
    });
  });

  it("rejects non-private lock anchors and sidecars before opening SQLite", () => {
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      withDirectory((authorityStateDir) => {
        initializeNativeStoreAuthority(authorityStateDir, "env-private-lock");
        const lockPath = `${nativeStoreAuthorityPaths(authorityStateDir).lockDatabasePath}${suffix}`;
        NodeFS.writeFileSync(lockPath, "", { mode: 0o600 });
        NodeFS.chmodSync(lockPath, 0o644);
        expect(() => fenceNativeStoreAuthority(authorityStateDir, "env-private-lock")).toThrow(
          "not a private regular file",
        );
        expect(readNativeStoreAuthorityState(authorityStateDir).state).toBe("active");
      });
    }
    withDirectory((authorityStateDir) => {
      initializeNativeStoreAuthority(authorityStateDir, "env-private-lock");
      const lockPath = nativeStoreAuthorityPaths(authorityStateDir).lockDatabasePath;
      NodeFS.renameSync(lockPath, `${lockPath}.saved`);
      NodeFS.symlinkSync(`${lockPath}.saved`, lockPath);
      expect(() => fenceNativeStoreAuthority(authorityStateDir, "env-private-lock")).toThrow(
        "not a private regular file",
      );
    });
  });

  it("does not reclaim legacy lock files whose owner cannot be proved absent", () => {
    withDirectory((authorityStateDir) => {
      initializeNativeStoreAuthority(authorityStateDir, "env-legacy-lock");
      const lockPath = nativeStoreAuthorityPaths(authorityStateDir).lockPath;
      NodeFS.writeFileSync(lockPath, "", { mode: 0o600 });
      expect(() => fenceNativeStoreAuthority(authorityStateDir, "env-legacy-lock")).toThrow();
      expect(NodeFS.readFileSync(lockPath, "utf8")).toBe("");
      expect(readNativeStoreAuthorityState(authorityStateDir).state).toBe("active");
    });
  });

  it("fails closed for malformed, fenced, mismatched, and unreviewable transitions", () => {
    expect(() =>
      decodeNativeStoreAuthorityState({
        record_version: "t3-native-store-authority/1.0.0",
        environment_id: "env",
        authority_namespace: "t3-native:00000000-0000-4000-8000-000000000000",
        store_generation: 1,
        state: "active",
        transition_id: "not-null",
      }),
    ).toThrow();

    withDirectory((authorityStateDir) => {
      initializeNativeStoreAuthority(authorityStateDir, "env-a");
      expect(() => fenceNativeStoreAuthority(authorityStateDir, "env-b")).toThrow(
        "Native authority environment changed",
      );
      const fenced = fenceNativeStoreAuthority(authorityStateDir, "env-a");
      expect(fenceNativeStoreAuthority(authorityStateDir, "env-a")).toEqual(fenced);
      expect(() =>
        advanceNativeStoreAuthority(
          authorityStateDir,
          "env-a",
          NodePath.join(authorityStateDir, "missing.sqlite"),
        ),
      ).toThrow();
      const invalidDatabasePath = NodePath.join(authorityStateDir, "invalid.sqlite");
      NodeFS.writeFileSync(invalidDatabasePath, "not sqlite");
      expect(() =>
        advanceNativeStoreAuthority(authorityStateDir, "env-a", invalidDatabasePath),
      ).toThrow("not a SQLite database");
    });
  });
});

describe("guarded native paired restore", () => {
  it("fences persisted state and advances exactly once with the complete guard", () => {
    withDirectory((directory) => {
      const initial = initializeNativeStoreAuthority(directory, "native-restore");
      const guard = fenceNativeAuthorityRestore(directory, "native-restore");
      const fenced = readNativeStoreAuthorityState(directory);
      expect(guard).toMatchObject({
        kind: "fenced",
        environmentId: "native-restore",
        authorityNamespace: initial.authority_namespace,
        storeGeneration: 1,
        transitionId: fenced.transition_id,
      });
      expect(fenced.state).toBe("fenced");
      expect(() => fenceNativeAuthorityRestore(directory, "native-restore")).toThrow(
        "already fenced",
      );
      const database = NodePath.join(NodePath.dirname(directory), "state.sqlite");
      const db = new NodeSqlite.DatabaseSync(database);
      try {
        db.exec("CREATE TABLE retained (value TEXT)");
      } finally {
        db.close();
      }
      const advanced = advanceNativeAuthorityRestore(directory, "native-restore", database, guard);
      expect(advanced).toMatchObject({
        state: "active",
        transition_id: null,
        store_generation: 2,
        authority_namespace: initial.authority_namespace,
      });
      expect(readNativeStoreAuthorityState(directory)).toEqual(advanced);
      expect(() =>
        advanceNativeAuthorityRestore(directory, "native-restore", database, guard),
      ).toThrow("guard changed");
      expect(readNativeStoreAuthorityState(directory)).toEqual(advanced);
    });
  });

  it.each([
    "environmentId",
    "authorityNamespace",
    "storeGeneration",
    "transitionId",
    "recordSha256",
  ] as const)("rejects a changed %s without un-fencing", (field) => {
    withDirectory((directory) => {
      initializeNativeStoreAuthority(directory, "native-restore");
      const guard = fenceNativeAuthorityRestore(directory, "native-restore");
      if (guard.kind !== "fenced") throw new Error("expected fenced guard");
      const before = NodeFS.readFileSync(nativeStoreAuthorityPaths(directory).statePath);
      const changed = {
        ...guard,
        [field]: field === "storeGeneration" ? guard.storeGeneration + 1 : "changed",
      };
      expect(() =>
        advanceNativeAuthorityRestore(directory, "native-restore", "/missing", changed),
      ).toThrow("guard changed");
      expect(NodeFS.readFileSync(nativeStoreAuthorityPaths(directory).statePath)).toEqual(before);
    });
  });

  it("serializes absence under the same lock without enrollment and refuses an appearing record", () => {
    withDirectory((directory) => {
      expect(fenceNativeAuthorityRestore(directory, "native-restore")).toEqual({ kind: "absent" });
      const paths = nativeStoreAuthorityPaths(directory);
      expect(NodeFS.existsSync(paths.statePath)).toBe(false);
      expect(NodeFS.statSync(directory).mode & 0o777).toBe(0o700);
      const lock = new NodeSqlite.DatabaseSync(paths.lockDatabasePath);
      try {
        lock.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
        expect(() => fenceNativeAuthorityRestore(directory, "native-restore")).toThrow(
          "lock is unavailable",
        );
        expect(() =>
          advanceNativeAuthorityRestore(directory, "native-restore", "/missing", {
            kind: "absent",
          }),
        ).toThrow("lock is unavailable");
      } finally {
        lock.close();
      }
      expect(
        advanceNativeAuthorityRestore(directory, "native-restore", "/missing", { kind: "absent" }),
      ).toBeNull();
      expect(NodeFS.existsSync(paths.statePath)).toBe(false);
      const enrolled = initializeNativeStoreAuthority(directory, "native-restore");
      expect(() =>
        advanceNativeAuthorityRestore(directory, "native-restore", "/missing", { kind: "absent" }),
      ).toThrow("appeared");
      expect(readNativeStoreAuthorityState(directory)).toEqual(enrolled);
    });
  });

  it("keeps the fence for an unsafe restored database or wrong environment", () => {
    withDirectory((directory) => {
      initializeNativeStoreAuthority(directory, "native-restore");
      expect(() => fenceNativeAuthorityRestore(directory, "another")).toThrow(
        "environment changed",
      );
      const guard = fenceNativeAuthorityRestore(directory, "native-restore");
      const database = NodePath.join(NodePath.dirname(directory), "state.sqlite");
      NodeFS.writeFileSync(database, "invalid database");
      expect(() =>
        advanceNativeAuthorityRestore(directory, "native-restore", database, guard),
      ).toThrow("SQLite");
      NodeFS.unlinkSync(database);
      NodeFS.symlinkSync(nativeStoreAuthorityPaths(directory).statePath, database);
      expect(() =>
        advanceNativeAuthorityRestore(directory, "native-restore", database, guard),
      ).toThrow("regular file");
      expect(readNativeStoreAuthorityState(directory).state).toBe("fenced");
    });
  });
});

describe("scoped current-authority read uses", () => {
  it("never creates missing authority or incompatible lock state", () =>
    withDirectory((directory) => {
      expect(() => acquireExistingNativeAuthorityReadUse(directory)).toThrow();
      expect(NodeFS.existsSync(directory)).toBe(false);
      initializeNativeStoreAuthority(directory, "read-use");
      const lock = nativeStoreAuthorityPaths(directory).lockDatabasePath;
      NodeFS.renameSync(lock, lock + ".retained");
      expect(() => acquireExistingNativeAuthorityReadUse(directory)).toThrow();
      expect(NodeFS.existsSync(lock)).toBe(false);
      const incompatible = new NodeSqlite.DatabaseSync(lock);
      incompatible.exec("CREATE TABLE incompatible(value TEXT)");
      incompatible.close();
      NodeFS.chmodSync(lock, 0o600);
      expect(() => acquireExistingNativeAuthorityReadUse(directory)).toThrow("incompatible");
    }));

  it("retains one shared pager lock through nested uses and same-process refused mutations", () =>
    withDirectory((directory) => {
      initializeNativeStoreAuthority(directory, "read-use");
      const first = acquireExistingNativeAuthorityReadUse(directory);
      const second = acquireExistingNativeAuthorityReadUse(directory);
      const moduleUrl = new URL("./nativeStoreAuthorityPersistence.ts", import.meta.url).href;
      const probe = () => {
        const script = `const m=await import(${JSON.stringify(moduleUrl)});
        try { m.fenceNativeStoreAuthority(${JSON.stringify(directory)}, "read-use"); console.log("mutated"); }
        catch { console.log("excluded"); }`;
        const result = NodeChildProcess.spawnSync(
          process.execPath,
          ["--input-type=module", "-e", script],
          {
            encoding: "utf8",
            timeout: 10000,
          },
        );
        NodeFS.appendFileSync(
          NodePath.join(NodePath.dirname(directory), "read-use-probes.jsonl"),
          JSON.stringify({
            argv: [process.execPath, "--input-type=module", "-e", script],
            pid: result.pid,
            exit: result.status,
            stdout: result.stdout,
            stderr: result.stderr,
            pid_absent: !NodeFS.existsSync("/proc/" + result.pid),
          }) + "\n",
        );
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
      };
      try {
        expect(probe()).toBe("excluded");
        for (let i = 0; i < 3; i++) {
          expect(() => fenceNativeStoreAuthority(directory, "read-use")).toThrow(
            "writer is already active",
          );
          first.assertHeld();
          second.assertHeld();
          expect(probe()).toBe("excluded");
        }
        first.release();
        first.release();
        expect(() => first.assertHeld()).toThrow("expired");
        second.assertHeld();
        expect(probe()).toBe("excluded");
        const nested = acquireExistingNativeAuthorityReadUse(directory);
        nested.assertHeld();
        nested.release();
        second.assertHeld();
        expect(probe()).toBe("excluded");
      } finally {
        first.release();
        second.release();
      }
      expect(probe()).toBe("mutated");
      expect(readNativeStoreAuthorityState(directory).state).toBe("fenced");
      expect(() => acquireExistingNativeAuthorityReadUse(directory)).toThrow("not active");
    }));
});
