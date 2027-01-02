// oxlint-disable effecttsgo/node-builtin-import -- Isolated real-filesystem completion publication and recovery fixtures.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  createJonesStageAttempt,
  findJonesCompletedStage,
  publishJonesCompletedStage,
  inspectJonesStageIndex,
  retireMissingJonesStageIndex,
  requireJonesStageDirectory,
} from "./jonesActionsStage.ts";

const handle = "a".repeat(64);
const receipt = "receipt.json";

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const allocated = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-stage-test-"));
  try {
    // The completion lock sits beside the store, so the store needs a parent of its own.
    const root = NodePath.join(await NodeFSP.realpath(allocated), "store");
    await NodeFSP.mkdir(root, { mode: 0o700 });
    await run(root);
  } finally {
    await NodeFSP.rm(allocated, { recursive: true, force: true });
    await expect(NodeFSP.lstat(allocated)).rejects.toMatchObject({ code: "ENOENT" });
  }
}

describe.concurrent("jonesActionsStage", () => {
  it("does not select incomplete attempts and retries without touching their data", () =>
    withRoot(async (root) => {
      const interrupted = await createJonesStageAttempt(root, handle);
      await NodeFSP.writeFile(NodePath.join(interrupted.directory, "partial"), "retain");
      expect(await findJonesCompletedStage(root, handle, receipt)).toBeUndefined();
      await expect(
        publishJonesCompletedStage(root, handle, interrupted.directory, receipt),
      ).rejects.toThrow();
      const retry = await createJonesStageAttempt(root, handle);
      await NodeFSP.writeFile(NodePath.join(retry.directory, receipt), "complete");
      expect(await publishJonesCompletedStage(root, handle, retry.directory, receipt)).toBe(
        retry.directory,
      );
      expect(await findJonesCompletedStage(root, handle, receipt)).toBe(retry.directory);
      expect(await NodeFSP.readFile(NodePath.join(interrupted.directory, "partial"), "utf8")).toBe(
        "retain",
      );
    }));

  it("publishes one complete winner when two attempts race", () =>
    withRoot(async (root) => {
      const first = await createJonesStageAttempt(root, handle);
      const second = await createJonesStageAttempt(root, handle);
      for (const attempt of [first, second])
        await NodeFSP.writeFile(NodePath.join(attempt.directory, receipt), "complete");
      const published = await Promise.all([
        publishJonesCompletedStage(root, handle, first.directory, receipt),
        publishJonesCompletedStage(root, handle, second.directory, receipt),
      ]);
      expect(published[0]).toBe(published[1]);
      expect([first.directory, second.directory]).toContain(published[0]);
      expect(
        JSON.parse(
          await NodeFSP.readFile(NodePath.join(root, "completed", `${handle}.json`), "utf8"),
        ),
      ).toEqual({ schema: 1, handle, directory: published[0] });
    }));

  it("preserves and rejects unknown occupied completion indexes", () =>
    withRoot(async (root) => {
      const attempt = await createJonesStageAttempt(root, handle);
      await NodeFSP.writeFile(NodePath.join(attempt.directory, receipt), "complete");
      await NodeFSP.mkdir(NodePath.join(root, "completed"));
      const index = NodePath.join(root, "completed", `${handle}.json`);
      await NodeFSP.writeFile(index, "unowned");
      await expect(
        publishJonesCompletedStage(root, handle, attempt.directory, receipt),
      ).rejects.toThrow();
      expect(await NodeFSP.readFile(index, "utf8")).toBe("unowned");
      expect(await NodeFSP.readFile(NodePath.join(attempt.directory, receipt), "utf8")).toBe(
        "complete",
      );
    }));

  it("refuses traversal and symlinked attempt roots", () =>
    withRoot(async (root) => {
      const attempt = await createJonesStageAttempt(root, handle);
      await expect(
        requireJonesStageDirectory(root, handle, NodePath.dirname(root)),
      ).rejects.toThrow();
      const alias = NodePath.join(root, "attempts", "stage-alias");
      await NodeFSP.symlink(attempt.attemptRoot, alias);
      await expect(
        requireJonesStageDirectory(root, handle, NodePath.join(alias, handle)),
      ).rejects.toThrow();
    }));

  it.each(["parent", "incomplete", "link", "outside", "noncanonical", "bad handle", "index link"])(
    "does not mistake a damaged index or attempt for absence (%s)",
    (damage) =>
      withRoot(async (root) => {
        const attempt = await createJonesStageAttempt(root, handle);
        await NodeFSP.writeFile(NodePath.join(attempt.directory, receipt), "complete");
        await publishJonesCompletedStage(root, handle, attempt.directory, receipt);
        const index = NodePath.join(root, "completed", `${handle}.json`);
        const attempts = NodePath.dirname(attempt.attemptRoot);
        await NodeFSP.rm(attempt.attemptRoot, { recursive: true });
        if (damage === "parent") await NodeFSP.rmdir(attempts);
        else if (damage === "incomplete") await NodeFSP.mkdir(attempt.attemptRoot);
        else if (damage === "link")
          await NodeFSP.symlink(NodePath.join(root, "gone"), attempt.attemptRoot);
        else if (damage === "index link") {
          await NodeFSP.rename(index, index + ".original");
          await NodeFSP.symlink(index + ".original", index);
        } else {
          const directory =
            damage === "outside"
              ? NodePath.join(NodePath.dirname(root), "attempts", "stage-other", handle)
              : damage === "noncanonical"
                ? attempt.attemptRoot + "/../stage-other/" + handle
                : attempt.directory;
          await NodeFSP.writeFile(
            index,
            JSON.stringify({
              schema: 1,
              handle: damage === "bad handle" ? "b".repeat(64) : handle,
              directory,
            }),
          );
        }
        const before = await NodeFSP.readFile(index);
        await expect(findJonesCompletedStage(root, handle, receipt)).rejects.toThrow();
        await expect(createJonesStageAttempt(root, handle)).rejects.toThrow();
        expect(await NodeFSP.readFile(index)).toEqual(before);
      }),
  );

  it("never unlinks a live winner when stale cleanup resumes late", () =>
    withRoot(async (root) => {
      const publish = async () => {
        const attempt = await createJonesStageAttempt(root, handle);
        await NodeFSP.writeFile(NodePath.join(attempt.directory, receipt), "complete");
        await publishJonesCompletedStage(root, handle, attempt.directory, receipt);
        return attempt;
      };
      const first = await publish();
      await NodeFSP.rm(first.attemptRoot, { recursive: true });
      const stale = await inspectJonesStageIndex(root, handle);
      if (!stale?.missing) throw new Error("Expected a stale completion.");
      const winner = await publish();
      await expect(
        retireMissingJonesStageIndex(root, handle, {
          dev: stale.info.dev,
          ino: stale.info.ino,
          raw: stale.raw,
        }),
      ).rejects.toThrow("changed");
      expect(await findJonesCompletedStage(root, handle, receipt)).toBe(winner.directory);
      // Versions before stale-index retirement reject any other name in these directories.
      expect(await NodeFSP.readdir(NodePath.join(root, "completed"))).toEqual([`${handle}.json`]);
      expect((await NodeFSP.readdir(root)).toSorted()).toEqual(["attempts", "completed"]);
    }));
});
