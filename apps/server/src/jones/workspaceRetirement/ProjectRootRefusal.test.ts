// oxlint-disable effecttsgo/node-builtin-import -- A disposable linked worktree and a symlink alias exercise the real qualification adapter.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { fixture } from "./Conformance.testkit.ts";
import { qualify } from "./Qualification.ts";

it.each(["stored", "symlinked"] as const)(
  "holds a checkout registered as a project root (%s path)",
  (spelling) =>
    fixture(async ({ base, worktree, input }) => {
      const unregistered = await qualify(input);
      expect(unregistered.reasons).not.toContain("project_root");
      let root = worktree;
      if (spelling === "symlinked") {
        root = NodePath.join(base, "project-alias");
        await NodeFSP.symlink(worktree, root);
      }
      const result = await qualify({ ...input, projectRoots: [...input.projectRoots, root] });
      expect(result.outcome).toBe("hold");
      expect(result.reasons).toContain("project_root");
    }),
);
