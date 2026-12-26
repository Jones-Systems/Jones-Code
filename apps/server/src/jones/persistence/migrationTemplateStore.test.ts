/* oxlint-disable effecttsgo/node-builtin-import -- exercises a synchronous file store and real child processes. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  digestSources,
  isStoreLocation,
  makeDirectoryStore,
  sha256,
} from "./migrationTemplateStore.ts";

const directories: Array<string> = [];
const temporaryDirectory = () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-template-store-"));
  directories.push(directory);
  return directory;
};
afterEach(() => {
  for (const directory of directories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("makeDirectoryStore", () => {
  it("returns what it saved and nothing for other keys", () => {
    const store = makeDirectoryStore(temporaryDirectory());
    const key = sha256("one");
    store.save(key, { value: [1, "two", null] });
    expect(store.load(key)).toEqual({ value: [1, "two", null] });
    expect(store.load(sha256("other"))).toBeUndefined();
  });

  it("reads a malformed file as absent and replaces it on the next save", () => {
    const directory = temporaryDirectory();
    const store = makeDirectoryStore(directory);
    const key = sha256("corrupt");
    NodeFS.writeFileSync(NodePath.join(directory, `${key}.json`), '{"format":1,"objects":[');
    expect(store.load(key)).toBeUndefined();
    store.save(key, { format: 1 });
    expect(store.load(key)).toEqual({ format: 1 });
  });

  it("leaves no temporary files and refuses keys that are not digests", () => {
    const directory = temporaryDirectory();
    const store = makeDirectoryStore(directory);
    store.save(sha256("a"), { a: 1 });
    store.save(sha256("a"), { a: 2 });
    expect(NodeFS.readdirSync(directory)).toEqual([`${sha256("a")}.json`]);
    expect(() => store.save("../escape", {})).toThrow("Invalid migration template key");
    expect(store.load("../escape")).toBeUndefined();
  });

  it("ignores a write it cannot complete", () => {
    const store = makeDirectoryStore(NodePath.join(temporaryDirectory(), "missing"));
    expect(() => store.save(sha256("x"), { x: 1 })).not.toThrow();
    expect(store.load(sha256("x"))).toBeUndefined();
  });

  it("never shows a reader a partial file while processes replace it concurrently", async () => {
    const directory = temporaryDirectory();
    const key = sha256("shared");
    const storeUrl = NodeURL.pathToFileURL(
      NodePath.join(import.meta.dirname, "migrationTemplateStore.ts"),
    ).href;
    // Each writer saves complete values whose payload hashes to their check field. One such value
    // is saved before any process starts, so every reader load must return a complete value.
    makeDirectoryStore(directory).save(key, { payload: "first", check: sha256("first") });
    const script = `
      import { makeDirectoryStore, sha256 } from ${JSON.stringify(storeUrl)};
      const [directory, key, role, id] = process.argv.slice(1);
      const store = makeDirectoryStore(directory);
      let seen = 0;
      for (let round = 0; round < 150; round++) {
        if (role === "writer") {
          const payload = id + ":" + round + ":" + "x".repeat(20000 + round * 97);
          store.save(key, { payload, check: sha256(payload) });
        } else {
          const value = store.load(key);
          if (value === undefined) throw new Error("missing or unreadable file");
          if (sha256(value.payload) !== value.check) throw new Error("partial or mixed file");
          seen++;
        }
      }
      process.stdout.write(String(seen));
    `;
    const run = (role: string, id: number) =>
      new Promise<string>((resolve, reject) => {
        NodeChildProcess.execFile(
          process.execPath,
          ["--input-type=module", "--eval", script, directory, key, role, String(id)],
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
      });
    const results = await Promise.all([
      ...[0, 1, 2].map((id) => run("writer", id)),
      ...[3, 4, 5].map((id) => run("reader", id)),
    ]);
    expect(results.slice(3)).toEqual(["150", "150", "150"]);
    expect(NodeFS.readdirSync(directory)).toEqual([`${key}.json`]);
  });
});

describe("digestSources", () => {
  it("changes with any non-test source and ignores tests", () => {
    const root = temporaryDirectory();
    NodeFS.mkdirSync(NodePath.join(root, "persistence/Migrations"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, "persistence/Migrations/001_A.ts"), "export {}");
    NodeFS.writeFileSync(NodePath.join(root, "persistence/Migrations.ts"), "export {}");
    const before = digestSources(root, ["persistence"]);
    expect(digestSources(root, ["persistence"])).toBe(before);

    NodeFS.writeFileSync(NodePath.join(root, "persistence/Migrations.test.ts"), "test");
    expect(digestSources(root, ["persistence"])).toBe(before);

    NodeFS.writeFileSync(NodePath.join(root, "persistence/Migrations/001_A.ts"), "export {};");
    expect(digestSources(root, ["persistence"])).not.toBe(before);
  });
});

describe("isStoreLocation", () => {
  it("accepts only an absolute directory and a digest", () => {
    expect(isStoreLocation({ directory: NodeOS.tmpdir(), sourceDigest: sha256("") })).toBe(true);
    expect(isStoreLocation({ directory: "relative", sourceDigest: sha256("") })).toBe(false);
    expect(isStoreLocation({ directory: NodeOS.tmpdir(), sourceDigest: "x" })).toBe(false);
    expect(isStoreLocation(undefined)).toBe(false);
  });
});
