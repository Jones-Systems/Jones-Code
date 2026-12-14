/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- Synthetic native journal fixtures exercise filesystem custody and retain exact-root cleanup.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeProcess from "node:process";
import * as NodeUtil from "node:util";
import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createFleetHostStore } from "./store.ts";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
}));

const enrollment = {
  enrollmentId: "11111111-1111-4111-8111-111111111111",
  environmentId: EnvironmentId.make("host"),
  enabled: true,
  continueRunningThreads: false,
};
async function fixture(run: (home: string) => Promise<void>) {
  const home = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "jones-fleet-host-store-test-"),
  );
  try {
    await run(home);
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true });
  }
}
describe("fleet host receipt storage", () => {
  const checksUnixModes = typeof NodeProcess.getuid === "function";
  it.skipIf(!checksUnixModes).each(["0000", "0002", "0022", "0077", "0177", "0777"])(
    "creates private fleet and preparation directories with umask %s",
    async (umask) =>
      fixture(async (home) => {
        // Set the process-wide mask in a dedicated child, isolated from the test runner.
        const source = `
          import assert from "node:assert/strict";
          import { join } from "node:path";
          import { lstat } from "node:fs/promises";
          import { createJonesStageAttempt } from "@t3tools/shared/jones/jonesActions";
          import { createFleetHostStore, ownedDirectory } from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};
          import { preparationLifecycle } from ${JSON.stringify(new URL("../updates/preparation/lifecycle.ts", import.meta.url).href)};
          const [home, mask, encodedEnrollment] = process.argv.slice(1);
          const umask = Number.parseInt(mask, 8);
          process.umask(umask);
          const receipts = join(home, "nested", "receipts");
          await ownedDirectory(receipts, true);
          const { attemptRoot, directory } = await createJonesStageAttempt(receipts, "a".repeat(64));
          for (const path of [attemptRoot, directory]) {
            assert.equal((await lstat(path)).mode & 0o777, 0o700, path);
          }
          // Receipt files have a separate mode policy. Leave their owner read/write bits available.
          process.umask(umask & 0o177);
          const enrollment = JSON.parse(encodedEnrollment);
          await createFleetHostStore(home).editEnrollment(() => enrollment);
          assert.deepEqual(await createFleetHostStore(home).readEnrollment(), enrollment);
          await preparationLifecycle(home, enrollment.enrollmentId).reserve("stage");
        `;
        await NodeUtil.promisify(NodeChildProcess.execFile)(
          NodeProcess.execPath,
          ["--input-type=module", "--eval", source, home, umask, JSON.stringify(enrollment)],
          { cwd: import.meta.dirname, timeout: 15_000 },
        );
        for (const directory of [
          "nested",
          "nested/receipts",
          "runtime",
          "runtime/jones-fleet",
          "runtime/jones-preparation",
          "runtime/jones-preparation/lifecycle",
        ]) {
          const { mode } = await NodeFSP.lstat(NodePath.join(home, directory));
          expect(mode & 0o777, directory).toBe(0o700);
        }
      }),
  );

  it
    .skipIf(!checksUnixModes)
    .each([
      "group-writable runtime",
      "group-writable receipt directory",
      "symlinked receipt directory",
    ])("keeps the existing %s outside fleet receipt custody", (kind) =>
    fixture(async (home) => {
      const runtime = NodePath.join(home, "runtime");
      const receipts = NodePath.join(runtime, "jones-fleet");
      const existing = kind === "group-writable runtime" ? runtime : receipts;
      if (kind === "symlinked receipt directory") {
        await NodeFSP.mkdir(runtime, { mode: 0o700 });
        await NodeFSP.symlink(home, receipts);
        await expect(createFleetHostStore(home).readEnrollment()).rejects.toThrow(
          "Fleet receipt directory ownership is unknown",
        );
        expect(await NodeFSP.readlink(receipts)).toBe(home);
        return;
      }
      await NodeFSP.mkdir(existing, { recursive: true, mode: 0o700 });
      await NodeFSP.chmod(existing, 0o775);
      await expect(createFleetHostStore(home).readEnrollment()).rejects.toThrow(
        "Fleet receipt directory ownership is unknown",
      );
      expect((await NodeFSP.lstat(existing)).mode & 0o777).toBe(0o775);
    }),
  );

  it("retains enrollment across store recreation outside userdata", async () =>
    fixture(async (home) => {
      await createFleetHostStore(home).editEnrollment(() => enrollment);
      expect(await createFleetHostStore(home).readEnrollment()).toEqual(enrollment);
      expect(
        JSON.parse(
          await NodeFSP.readFile(
            NodePath.join(home, "runtime/jones-fleet/enrollment.json"),
            "utf8",
          ),
        ),
      ).toEqual(enrollment);
    }));
  it("preserves corrupt records instead of replacing them", async () =>
    fixture(async (home) => {
      const store = createFleetHostStore(home);
      await store.editEnrollment(() => enrollment);
      const path = NodePath.join(home, "runtime/jones-fleet/enrollment.json");
      await NodeFSP.writeFile(path, "corrupt retained evidence", { mode: 0o600 });
      await expect(
        store.editEnrollment(() => ({ ...enrollment, enabled: false })),
      ).rejects.toThrow();
      expect(await NodeFSP.readFile(path, "utf8")).toBe("corrupt retained evidence");
    }));
  it("rejects receipt symlinks and malformed operation paths", async () =>
    fixture(async (home) => {
      const store = createFleetHostStore(home);
      await store.readEnrollment();
      const target = NodePath.join(home, "owned-fixture.json");
      await NodeFSP.writeFile(target, JSON.stringify(enrollment), { mode: 0o600 });
      await NodeFSP.symlink(target, NodePath.join(home, "runtime/jones-fleet/enrollment.json"));
      await expect(store.readEnrollment()).rejects.toThrow();
      await expect(store.readOperation("../outside")).rejects.toThrow("Invalid fleet operation");
      expect(JSON.parse(await NodeFSP.readFile(target, "utf8"))).toEqual(enrollment);
    }));
});

it("preserves a plan directive across store restart and leader-only writes without changing enrollment", async () =>
  fixture(async (home) => {
    const store = createFleetHostStore(home);
    await store.editEnrollment(() => enrollment);
    const directive = {
      directiveId: "22222222-2222-4222-8222-222222222222",
      enrollmentId: enrollment.enrollmentId,
      targetSource: "b".repeat(40),
      targetTree: "c".repeat(40),
      mode: "manual-review" as const,
      issuedAt: "2026-10-27T00:00:00Z",
      leaderAtIssue: null,
    };
    await store.editFollower(() => ({
      schema: 1,
      leader: null,
      operation: null,
      lastAutomaticActivationAt: null,
      directive,
    }));
    const restarted = createFleetHostStore(home);
    await restarted.editFollower((old) => ({
      ...old!,
      leader: {
        enrollmentId: enrollment.enrollmentId,
        committedSource: directive.targetSource,
        committedTree: directive.targetTree,
        publishedAt: "2026-10-27T00:01:00Z",
      },
    }));
    expect((await restarted.readFollower())?.directive).toEqual(directive);
    expect(await restarted.readEnrollment()).toEqual(enrollment);
  }));

it("serializes directive transactions across stores and retains the fence on disk", async () =>
  fixture(async (home) => {
    const first = createFleetHostStore(home);
    const second = createFleetHostStore(home);
    await first.editEnrollment(() => enrollment);
    const fence = {
      directiveId: "33333333-3333-4333-8333-333333333333",
      bindingHash: "c".repeat(64),
    };
    const fenced = first.transactFollower((record, observed) => {
      expect(record).toBeNull();
      expect(observed).toEqual(enrollment);
      return {
        record: {
          schema: 1,
          leader: null,
          operation: null,
          lastAutomaticActivationAt: null,
          fencedDirectives: [fence],
        },
        result: fence.directiveId,
      };
    });
    const competing = second.transactFollower((record, observed) => {
      expect(observed).toEqual(enrollment);
      return { record, result: record?.fencedDirectives?.[0] };
    });
    expect(await Promise.all([fenced, competing])).toEqual([fence.directiveId, fence]);
    expect((await createFleetHostStore(home).readFollower())?.fencedDirectives).toEqual([fence]);
  }));

it("requires a directory sync before returning proof from a write with a failed sync", async () =>
  fixture(async (home) => {
    const directory = NodePath.join(home, "runtime", "jones-fleet");
    const journal = NodePath.join(directory, "follower.json");
    const fence = {
      directiveId: "33333333-3333-4333-8333-333333333333",
      bindingHash: "c".repeat(64),
      rollbackDenied: true as const,
    };
    const directive = {
      directiveId: "22222222-2222-4222-8222-222222222222",
      enrollmentId: enrollment.enrollmentId,
      targetSource: "b".repeat(40),
      targetTree: "c".repeat(40),
      mode: "manual-review" as const,
      issuedAt: "2026-10-27T00:00:00Z",
      leaderAtIssue: null,
    };
    await createFleetHostStore(home).editEnrollment(() => enrollment);
    const reconcile = () =>
      createFleetHostStore(home).transactFollower((record) => ({
        record: record ?? {
          schema: 1,
          leader: null,
          operation: null,
          lastAutomaticActivationAt: null,
          directive,
          fencedDirectives: [fence],
          releasedDirectives: [fence.directiveId],
        },
        result: fence.directiveId,
      }));

    const failure = new Error("synthetic journal directory sync failure");
    let failSync = true;
    let syncAttempts = 0;
    const originalOpen = NodeFSP.open;
    const rename = vi.spyOn(NodeFSP, "rename");
    const open = vi.spyOn(NodeFSP, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] === directory) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          ++syncAttempts;
          if (failSync) throw failure;
          await sync();
        };
      }
      return handle;
    });
    try {
      await expect(reconcile()).rejects.toThrow(failure);
      expect(JSON.parse(await NodeFSP.readFile(journal, "utf8"))).toMatchObject({
        fencedDirectives: [fence],
        releasedDirectives: [fence.directiveId],
      });
      expect(syncAttempts).toBe(1);

      const restarted = createFleetHostStore(home);
      const status = () => restarted.withConfirmedOperationRoute(async (_, record) => record);
      await expect(status()).rejects.toThrow(failure);
      expect(syncAttempts).toBe(2);

      failSync = false;
      expect((await status())?.directive).toEqual(directive);
      await expect(reconcile()).resolves.toBe(fence.directiveId);
      expect(syncAttempts).toBe(4);

      failSync = true;
      await expect(reconcile()).rejects.toThrow(failure);
      expect(syncAttempts).toBe(5);
      expect(rename).toHaveBeenCalledTimes(1);
      const admit = vi.fn(async () => {});
      await expect(restarted.withConfirmedOperationRoute(admit)).rejects.toThrow(failure);
      expect(admit).not.toHaveBeenCalled();
      failSync = false;
      await restarted.withConfirmedOperationRoute(admit);
      expect(admit).toHaveBeenCalledWith(enrollment, expect.objectContaining({ directive }));
    } finally {
      open.mockRestore();
      rename.mockRestore();
    }
  }));

it("does not confirm Off until the enrollment rename is durable even with no follower record", async () =>
  fixture(async (home) => {
    const store = createFleetHostStore(home);
    await store.editEnrollment(() => enrollment);
    const directory = NodePath.join(home, "runtime", "jones-fleet");
    const failure = new Error("synthetic enrollment directory sync failure");
    const off = { ...enrollment, enabled: false };
    let failSync = true;
    const originalOpen = NodeFSP.open;
    const open = vi.spyOn(NodeFSP, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] === directory && failSync) {
        handle.sync = async () => {
          throw failure;
        };
      }
      return handle;
    });
    try {
      await expect(store.editEnrollment(() => off)).rejects.toThrow(failure);
      expect(await store.readEnrollment()).toEqual(off);
      const observed = vi.fn(async (saved, follower) => ({ saved, follower }));
      const restarted = createFleetHostStore(home);
      await expect(restarted.withConfirmedOperationRoute(observed)).rejects.toThrow(failure);
      expect(observed).not.toHaveBeenCalled();
      failSync = false;
      await expect(restarted.withConfirmedOperationRoute(observed)).resolves.toEqual({
        saved: off,
        follower: null,
      });
    } finally {
      open.mockRestore();
    }
  }));
