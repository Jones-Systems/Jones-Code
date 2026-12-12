import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const inside = (root, path) => path === root || path.startsWith(`${root}${NodePath.sep}`);
const sha = (path) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

function dependencyRoot(root, path) {
  const parts = NodePath.relative(root, path).split(NodePath.sep);
  const index = parts.lastIndexOf("node_modules");
  if (index === -1) return undefined;
  const end = index + (parts[index + 1].startsWith("@") ? 3 : 2);
  return NodePath.join(root, ...parts.slice(0, end));
}

export function installHistoricalResolutionGuard({
  receivingRoot,
  historicalRoots,
  maxRecords,
  maxFileBytes,
  sourceInputs,
}) {
  NodeAssert.ok(Number.isSafeInteger(maxRecords) && maxRecords > 0);
  NodeAssert.ok(Number.isSafeInteger(maxFileBytes) && maxFileBytes > 0);
  const roots = [receivingRoot, ...historicalRoots];
  for (const root of roots) NodeAssert.equal(NodeFS.realpathSync(root), root);
  NodeAssert.equal(new Set(roots).size, roots.length);
  for (const root of roots)
    NodeAssert.ok(!roots.some((other) => root !== other && inside(other, root)));
  const owner = (path) => roots.find((root) => inside(root, path));
  const bridges = ["fixtures-historical-worker.mjs", "migration-restore-worker.mjs"].map((file) =>
    NodePath.join(receivingRoot, "scripts/jones/performance", file),
  );
  const inputBindings = new Map();
  NodeAssert.deepEqual(sourceInputs.map(({ root }) => root).sort(), [...roots].sort());
  for (const input of sourceInputs) {
    const path = NodePath.join(input.root, "pnpm-lock.yaml");
    const info = NodeFS.lstatSync(path);
    NodeAssert.ok(info.isFile() && info.size <= maxFileBytes);
    NodeAssert.equal(sha(path), input.lockSha256, "frozen lock identity differs");
    const text = NodeFS.readFileSync(path, "utf8");
    // pnpm can prefix the project lock with a separate package-manager inventory.
    // Only project package keys may authorize imports, even when both versions exist.
    const documents = text.split(/^---[ \t]*\r?$/m).filter((part) => part.trim() !== "");
    const environment = /^    packageManagerDependencies:/m;
    NodeAssert.ok(
      documents.length === 1 || (documents.length === 2 && environment.test(documents[0])),
      "unexpected frozen lock documents",
    );
    const project = documents.at(-1);
    NodeAssert.ok(!environment.test(project), "frozen project lock missing");
    const section = project.split(/^packages:\s*$/m)[1]?.split(/^\S/m)[0];
    NodeAssert.ok(section, "frozen lock package inventory unavailable");
    const keys = new Set(
      [...section.matchAll(/^  (\S.*):[ \t]*\r?$/gm)].map(([, key]) => {
        if (key.startsWith("'")) return key.slice(1, -1).replaceAll("''", "'");
        if (key.startsWith('"')) return JSON.parse(key);
        return key;
      }),
    );
    inputBindings.set(input.root, { ...input, keys });
  }
  const records = new Map();
  const dependencyBridges = new Map();
  let closed = false;
  function capture(path, root) {
    if (records.has(path)) return;
    const info = NodeFS.lstatSync(path);
    NodeAssert.ok(
      info.isFile() && info.size <= maxFileBytes,
      "resolved module file bound exceeded",
    );
    const dependency = dependencyRoot(root, path);
    const files = [path];
    let directory = NodePath.dirname(path),
      packageIdentity;
    while (inside(dependency ?? root, directory)) {
      const manifest = NodePath.join(directory, "package.json");
      if (NodeFS.existsSync(manifest)) {
        const real = NodeFS.realpathSync(manifest),
          info = NodeFS.lstatSync(real);
        NodeAssert.ok(inside(root, real) && info.isFile() && info.size <= maxFileBytes);
        const parsed = JSON.parse(NodeFS.readFileSync(real, "utf8"));
        if (dependency && directory !== dependency) {
          // Nested package.json files can select ESM or CommonJS within one dependency.
          NodeAssert.ok(
            real === manifest &&
              parsed.name === undefined &&
              parsed.version === undefined &&
              (parsed.type === "module" || parsed.type === "commonjs"),
            "unexpected nested package identity",
          );
          files.push(real);
          directory = NodePath.dirname(directory);
          continue;
        }
        packageIdentity = {
          path: real,
          name: parsed.name ?? null,
          version: parsed.version ?? null,
          sha256: sha(real),
        };
        const input = inputBindings.get(root);
        if (dependency) {
          NodeAssert.equal(real, manifest, "dependency manifest alias refused");
          const key = `${parsed.name}@${parsed.version}`;
          NodeAssert.ok(
            input.keys.has(key) || [...input.keys].some((entry) => entry.startsWith(`${key}(`)),
            "resolved package version differs from frozen lock",
          );
        } else if (input.inputs) {
          NodeAssert.equal(
            packageIdentity.sha256,
            input.inputs[NodePath.relative(root, real)],
            "workspace manifest or patch input identity differs",
          );
        }
        break;
      }
      directory = NodePath.dirname(directory);
    }
    if (dependency) NodeAssert.ok(packageIdentity, "dependency manifest missing");
    for (const file of files) {
      if (records.has(file)) continue;
      NodeAssert.ok(records.size < maxRecords, "resolution record bound exceeded");
      records.set(file, { path: file, owner: root, sha256: sha(file), packageIdentity });
    }
  }
  const hooks = NodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      if (result.url.startsWith("node:")) return result;
      NodeAssert.ok(result.url.startsWith("file:"), "non-file dependency resolution refused");
      const resolved = NodeFS.realpathSync(NodeURL.fileURLToPath(result.url));
      const targetRoot = owner(resolved);
      NodeAssert.ok(targetRoot, "dependency resolved outside all bound checkouts");
      const importer = context.parentURL?.startsWith("file:")
        ? NodeFS.realpathSync(NodeURL.fileURLToPath(context.parentURL))
        : undefined;
      const importerRoot = importer && owner(importer);
      const explicitSourceBridge =
        bridges.includes(importer) &&
        historicalRoots.includes(targetRoot) &&
        specifier.startsWith("file:") &&
        (!NodePath.relative(targetRoot, resolved).split(NodePath.sep).includes("node_modules") ||
          dependencyBridges.get(`${importer}\0${result.url}`)?.sourceRoot === targetRoot);
      NodeAssert.ok(
        importerRoot === targetRoot || explicitSourceBridge,
        "dependency resolution escaped its source owner",
      );
      capture(resolved, targetRoot);
      return result;
    },
    load(url, context, nextLoad) {
      if (url.startsWith("file:")) {
        const path = NodeFS.realpathSync(NodeURL.fileURLToPath(url)),
          root = owner(path);
        NodeAssert.ok(root, "module load escaped source owner");
        capture(path, root);
      }
      return nextLoad(url, context);
    },
  });
  return {
    dependencyURL(root, specifier, importerURL) {
      NodeAssert.equal(closed, false, "resolution guard already closed");
      const importer = NodeFS.realpathSync(NodeURL.fileURLToPath(importerURL));
      NodeAssert.ok(bridges.includes(importer), "dependency bridge caller is not a bound worker");
      NodeAssert.ok(roots.includes(root), "dependency bridge source is unbound");
      const require = NodeModule.createRequire(NodePath.join(root, "apps/server/package.json"));
      const resolved = NodeFS.realpathSync(require.resolve(specifier));
      NodeAssert.equal(owner(resolved), root, "dependency resolution escaped its source owner");
      capture(resolved, root);
      const url = NodeURL.pathToFileURL(resolved).href;
      NodeAssert.ok(
        dependencyBridges.size < maxRecords || dependencyBridges.has(`${importer}\0${url}`),
        "dependency bridge bound exceeded",
      );
      dependencyBridges.set(`${importer}\0${url}`, { sourceRoot: root, importer, specifier, url });
      return url;
    },
    receipt() {
      for (const input of sourceInputs)
        NodeAssert.equal(
          sha(NodePath.join(input.root, "pnpm-lock.yaml")),
          input.lockSha256,
          "frozen lock changed during imports",
        );
      for (const record of records.values()) {
        NodeAssert.equal(sha(record.path), record.sha256, "resolved module changed");
        if (record.packageIdentity)
          NodeAssert.equal(
            sha(record.packageIdentity.path),
            record.packageIdentity.sha256,
            "resolved package identity changed",
          );
      }
      return {
        schema: "jones-historical-resolution/v1",
        roots,
        inputBindings: sourceInputs,
        records: [...records.values()],
        dependencyBridges: [...dependencyBridges.values()],
        packagedBuild: "unqualified",
      };
    },
    close() {
      hooks.deregister();
      closed = true;
    },
  };
}

// A rejecting import does not cancel evaluation of its siblings. Keep their original
// promises observed until every launched import settles, and preserve the first failure.
export async function drainHistoricalImports(loaders, state = {}) {
  state.launched = loaders.length;
  state.settled = 0;
  const results = await Promise.allSettled(
    loaders.map(async (load) => {
      try {
        return await load();
      } catch (error) {
        state.firstError ??= error;
        throw error;
      } finally {
        state.settled += 1;
      }
    }),
  );
  if (state.firstError) throw state.firstError;
  return results.map((result) => result.value);
}
