// oxlint-disable effecttsgo/node-builtin-import -- Exercise the standalone CLI and its output in a temporary directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";
import { inspectBundle, readManifest } from "../../apps/desktop/src/jones/uiVariations/bundle.ts";

const publisher = NodeURL.fileURLToPath(new URL("./publish-ui-variation.ts", import.meta.url));

function fixture() {
  const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ui-publish-"));
  const root = NodePath.join(base, "ui-variations");
  const source = NodePath.join(base, "source");
  const directory = NodePath.join(root, "demo");
  const lazy = NodePath.join(directory, "lazy.js");
  const anchor = "a".repeat(40);
  const cli = (...args: string[]) =>
    NodeChildProcess.execFileSync(
      process.execPath,
      [publisher, "--variations-dir", root, ...args],
      {
        stdio: "pipe",
      },
    );
  const publish = (version: string, commit: string) => {
    NodeFS.mkdirSync(source, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(source, "index.html"), '<script src="/app.js"></script>');
    NodeFS.writeFileSync(NodePath.join(source, "app.js"), version);
    NodeFS.writeFileSync(NodePath.join(source, "lazy.js"), version);
    cli(
      "--source",
      source,
      "--id",
      "demo",
      "--name",
      "Demo",
      "--commit",
      commit,
      "--anchor-commit",
      anchor,
    );
  };
  return {
    root,
    source,
    directory,
    lazy,
    anchor,
    cli,
    publish,
    [Symbol.dispose]() {
      NodeFS.rmSync(base, { recursive: true, force: true });
    },
  };
}

it("publishes a desktop-readable build and restores its metadata and chunks after loss", async () => {
  using f = fixture();
  const commit = "b".repeat(40);
  f.publish("v1", commit);
  const first = await readManifest(f.directory);
  expect(first).toMatchObject({ anchorCommit: f.anchor, sourceCommit: commit, commit });
  expect(first.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
  await inspectBundle(f.directory, first);

  f.publish("v2", "c".repeat(40));
  expect((await readManifest(f.directory)).createdAt).toBe(first.createdAt);
  NodeFS.rmSync(f.directory, { recursive: true });
  f.cli("--rollback", "demo");
  const restored = await readManifest(f.directory);
  expect(restored).toMatchObject({
    anchorCommit: f.anchor,
    sourceCommit: commit,
    commit,
    createdAt: first.createdAt,
    bundleSha256: first.bundleSha256,
  });
  expect(restored.updatedAt).not.toBe(first.updatedAt);
  await inspectBundle(f.directory, restored);
  expect(NodeFS.readFileSync(f.lazy, "utf8")).toBe("v1");
});

it("rejects incomplete updates and damaged bundles without sacrificing rollback", () => {
  using f = fixture();
  f.publish("v1", "b".repeat(40));
  f.publish("v2", "c".repeat(40));
  NodeFS.unlinkSync(NodePath.join(f.source, "app.js"));
  expect(() => f.cli("--source", f.source, "--id", "demo", "--name", "Demo")).toThrow(
    /Missing bundle asset/,
  );
  expect(NodeFS.readFileSync(f.lazy, "utf8")).toBe("v2");

  NodeFS.writeFileSync(f.lazy, "xx");
  f.publish("v3", "d".repeat(40));
  f.cli("--rollback", "demo");
  expect(NodeFS.readFileSync(f.lazy, "utf8")).toBe("v1");
  NodeFS.writeFileSync(NodePath.join(f.root, ".previous-demo", "index.html"), "corrupt");
  expect(() => f.cli("--rollback", "demo")).toThrow(/Invalid index.html/);
  expect(NodeFS.readFileSync(f.lazy, "utf8")).toBe("v1");
  f.cli("--remove", "demo");
  expect(NodeFS.readdirSync(f.root)).toEqual([]);
});
