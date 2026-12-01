// @effect-diagnostics nodeBuiltinImport:off -- Disposable repositories exercise project root recovery through real Git processes.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { command } from "../workspaceRetirement/Conformance.testkit.ts";
import {
  describeRecreated,
  observeRootFacts,
  planRecovery,
  recreateRoot,
  redactCredentials,
  type RootFacts,
} from "./Checkout.ts";
import { withRepos } from "./Checkout.testkit.ts";

const branchOf = (root: string) => command(root, ["symbolic-ref", "-q", "--short", "HEAD"]);
const headOf = (root: string) => command(root, ["rev-parse", "HEAD"]);

const linkedFacts = (commonDir: string, originUrl: string | null = null): RootFacts => ({
  kind: "linked_worktree",
  commonDir,
  branch: "work/adoption",
  head: "0".repeat(40),
  originUrl,
});

describe("planRecovery", () => {
  const facts = linkedFacts("/repos/source.git", "git@github.com:example/project.git");

  it("prefers the recorded repository, then a clone of its origin", () => {
    expect(
      planRecovery({ facts, commonDirExists: true, repositoryRemoteUrl: null }).map((s) => s.type),
    ).toEqual(["worktree", "clone"]);
  });

  it("clones the recorded origin when the shared Git directory is gone", () => {
    expect(planRecovery({ facts, commonDirExists: false, repositoryRemoteUrl: null })).toEqual([
      {
        type: "clone",
        url: "git@github.com:example/project.git",
        branch: "work/adoption",
        source: "recorded_origin",
      },
    ]);
  });

  it("clones a recorded main checkout from its origin", () => {
    const main = { ...facts, kind: "main_checkout" as const };
    expect(
      planRecovery({ facts: main, commonDirExists: true, repositoryRemoteUrl: null }).map(
        (s) => s.type,
      ),
    ).toEqual(["clone"]);
  });

  it("falls back to the project's repository identity when nothing was recorded", () => {
    expect(
      planRecovery({
        facts: null,
        commonDirExists: false,
        repositoryRemoteUrl: "https://example.invalid/project.git",
      }),
    ).toEqual([
      {
        type: "clone",
        url: "https://example.invalid/project.git",
        branch: null,
        source: "repository_identity",
      },
    ]);
  });

  it("plans nothing without a recorded source or repository identity", () => {
    const steps = planRecovery({ facts: null, commonDirExists: false, repositoryRemoteUrl: null });
    expect(steps).toEqual([]);
  });
});

describe("observeRootFacts", () => {
  it("records a linked worktree's shared repository, branch, HEAD and origin", () =>
    withRepos(async ({ origin, bare, root }) => {
      expect(await observeRootFacts(root)).toEqual({
        kind: "linked_worktree",
        commonDir: bare,
        branch: "work/adoption",
        head: await headOf(root),
        originUrl: origin,
      });
    }));

  it("records a main checkout and ignores nested or non-Git folders", () =>
    withRepos(async ({ base, origin }) => {
      const clone = NodePath.join(base, "clone");
      await command(base, ["clone", "-q", origin, clone]);
      expect(await observeRootFacts(clone)).toMatchObject({
        kind: "main_checkout",
        commonDir: NodePath.join(clone, ".git"),
        branch: "main",
        originUrl: origin,
      });
      await NodeFSP.mkdir(NodePath.join(clone, "nested"));
      expect(await observeRootFacts(NodePath.join(clone, "nested"))).toBeNull();
      expect(await observeRootFacts(base)).toBeNull();
    }));
});

describe("recreateRoot", () => {
  it.each(["folder deleted", "worktree removed with its registration"] as const)(
    "re-adds the recorded branch worktree after the %s",
    (removal) =>
      withRepos(async ({ bare, root }) => {
        const facts = (await observeRootFacts(root))!;
        if (removal === "folder deleted") await NodeFSP.rm(root, { recursive: true });
        else await command(bare, ["worktree", "remove", "--force", root]);
        const steps = planRecovery({ facts, commonDirExists: true, repositoryRemoteUrl: null });
        const result = await recreateRoot(root, steps);
        expect(result.recreated).toEqual({
          type: "worktree",
          commonDir: bare,
          checkout: { type: "branch", branch: "work/adoption" },
        });
        expect(await branchOf(root)).toBe("work/adoption");
        expect(await headOf(root)).toBe(facts.head);
        expect(await NodeFSP.readFile(NodePath.join(root, "README.md"), "utf8")).toBe(
          "adoption\n",
        );
        expect(describeRecreated(root, result.recreated!)).toContain(
          "on its recorded branch work/adoption",
        );
      }),
  );

  it("detaches at the recorded HEAD when the branch is checked out elsewhere", () =>
    withRepos(async ({ base, bare, root }) => {
      const facts = (await observeRootFacts(root))!;
      await command(bare, ["worktree", "remove", "--force", root]);
      await command(bare, ["worktree", "add", "-q", NodePath.join(base, "other"), "work/adoption"]);
      const result = await recreateRoot(
        root,
        planRecovery({ facts, commonDirExists: true, repositoryRemoteUrl: null }),
      );
      expect(result.recreated).toMatchObject({
        type: "worktree",
        checkout: {
          type: "detached",
          ref: facts.head,
          reason: "branch work/adoption is checked out in another worktree",
        },
      });
      expect(await headOf(root)).toBe(facts.head);
    }));

  it("restores a deleted local branch from its origin tracking branch", () =>
    withRepos(async ({ base, origin }) => {
      // A non-bare main checkout whose linked worktree is the project root.
      const main = NodePath.join(base, "main");
      const root = NodePath.join(base, "linked");
      await command(base, ["clone", "-q", origin, main]);
      await command(main, ["worktree", "add", "-q", root, "work/adoption"]);
      const facts = (await observeRootFacts(root))!;
      expect(facts).toMatchObject({ kind: "linked_worktree", commonDir: `${main}/.git` });
      await command(main, ["worktree", "remove", "--force", root]);
      await command(main, ["branch", "-D", "work/adoption"]);
      const result = await recreateRoot(
        root,
        planRecovery({ facts, commonDirExists: true, repositoryRemoteUrl: null }),
      );
      expect(result.recreated).toMatchObject({
        checkout: { type: "tracking_branch", branch: "work/adoption" },
      });
      expect(await branchOf(root)).toBe("work/adoption");
      expect(await command(root, ["rev-parse", "--abbrev-ref", "@{upstream}"])).toBe(
        "origin/work/adoption",
      );
    }));

  it("detaches at the default branch when neither the branch nor HEAD survives", () =>
    withRepos(async ({ bare, root }) => {
      await command(bare, ["worktree", "remove", "--force", root]);
      const facts = { ...linkedFacts(bare), branch: "work/gone", head: null };
      const result = await recreateRoot(
        root,
        planRecovery({ facts, commonDirExists: true, repositoryRemoteUrl: null }),
      );
      expect(result.recreated).toMatchObject({
        checkout: { type: "detached", ref: "main", reason: "branch work/gone no longer exists" },
      });
      expect(await headOf(root)).toBe(await command(bare, ["rev-parse", "main"]));
    }));

  it("clones the recorded origin onto the recorded branch when the repository is gone", () =>
    withRepos(async ({ base, origin, bare, root }) => {
      const facts = (await observeRootFacts(root))!;
      await NodeFSP.rm(root, { recursive: true });
      await NodeFSP.rm(bare, { recursive: true });
      const nested = NodePath.join(base, "fresh", "parent", "adoption");
      const result = await recreateRoot(
        nested,
        planRecovery({ facts, commonDirExists: false, repositoryRemoteUrl: null }),
      );
      expect(result.recreated).toEqual({
        type: "clone",
        url: origin,
        source: "recorded_origin",
        branch: "work/adoption",
      });
      expect(await branchOf(nested)).toBe("work/adoption");
      expect(await command(nested, ["config", "--get", "remote.origin.url"])).toBe(origin);
    }));

  it("falls through to the origin clone when the worktree step fails", () =>
    withRepos(async ({ origin, bare, root }) => {
      await command(bare, ["worktree", "remove", "--force", root]);
      // A common directory that is no longer a repository makes every worktree command fail.
      const facts = linkedFacts(NodePath.dirname(bare), origin);
      const result = await recreateRoot(
        root,
        planRecovery({ facts, commonDirExists: true, repositoryRemoteUrl: null }),
      );
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]).toMatch(/^git worktree prune failed/);
      expect(result.recreated).toMatchObject({ type: "clone", source: "recorded_origin" });
      expect(await branchOf(root)).toBe("work/adoption");
    }));

  it("never writes over an occupied path", () =>
    withRepos(async ({ bare, root }) => {
      const facts = (await observeRootFacts(root))!;
      await command(bare, ["worktree", "remove", "--force", root]);
      await NodeFSP.writeFile(root, "owner file\n");
      const result = await recreateRoot(
        root,
        planRecovery({ facts, commonDirExists: true, repositoryRemoteUrl: null }),
      );
      expect(result).toEqual({
        recreated: null,
        failures: ["the project folder path is occupied again"],
      });
      expect(await NodeFSP.readFile(root, "utf8")).toBe("owner file\n");
    }));

  it("reports the failure when no step can restore the folder", () =>
    withRepos(async ({ base, root }) => {
      await NodeFSP.rm(root, { recursive: true });
      const url = NodePath.join(base, "missing.git");
      const result = await recreateRoot(root, [
        { type: "clone", url, branch: null, source: "recorded_origin" },
      ]);
      expect(result.recreated).toBeNull();
      expect(result.failures[0]).toMatch(/^git clone failed/);
      expect(await NodeFSP.readdir(NodePath.dirname(root))).toEqual([]);
    }));
});

it("redacts URL credentials from notices", () => {
  expect(redactCredentials("cloning https://token:secret@example.invalid/project.git")).toBe(
    "cloning https://example.invalid/project.git",
  );
});
