// oxlint-disable effecttsgo/node-builtin-import -- Shared with the dependency-free Node publisher.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

// oxlint-disable-next-line effecttsgo/extends-native-error -- The standalone publisher has no Effect runtime. Desktop maps failures at its Effect boundary.
export class InvalidBundle extends Error {}

export const fullCommit = /^[a-f0-9]{40}$/i;

// Named builds are static files. Never follow a link into another slot or out of the build.
export async function readManifest(directory: string): Promise<Record<string, unknown>> {
  const file = NodePath.join(directory, "variation.json");
  const stat = await NodeFSP.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return {};
  if (!stat.isFile()) throw new InvalidBundle("Invalid variation manifest");
  const data: unknown = JSON.parse(await NodeFSP.readFile(file, "utf8"));
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new InvalidBundle("Invalid variation manifest");
  const metadata = data as Record<string, unknown>;
  if (
    metadata.anchorCommit !== undefined &&
    (typeof metadata.anchorCommit !== "string" || !fullCommit.test(metadata.anchorCommit))
  ) {
    throw new InvalidBundle("Invalid variation anchor");
  }
  return metadata;
}

// Hash exactly the bytes we copy, including lazy chunks. A concurrent replacement must
// yield a complete matching generation or fail before activation. Legacy builds lack a digest.
export async function inspectBundle(
  directory: string,
  metadata: Record<string, unknown>,
  destination?: string,
  includeMaps = true,
) {
  const files = new Map<string, number>();
  const digest = NodeCrypto.createHash("sha256");
  let html = "";
  async function visit(relative: string) {
    const dir = NodePath.join(directory, relative);
    if (!(await NodeFSP.lstat(dir)).isDirectory())
      throw new InvalidBundle("Invalid bundle directory");
    if (destination && relative) await NodeFSP.mkdir(NodePath.join(destination, relative));
    for (const name of (await NodeFSP.readdir(dir)).sort()) {
      const key = relative ? `${relative}/${name}` : name;
      if (key === "variation.json") continue;
      const file = NodePath.join(directory, key);
      const stat = await NodeFSP.lstat(file);
      if (stat.isDirectory()) {
        await visit(key);
        continue;
      }
      if (!stat.isFile()) throw new InvalidBundle(`Invalid bundle file: ${key}`);
      if (!includeMaps && key.endsWith(".map")) continue;
      const bytes = await NodeFSP.readFile(file);
      files.set(key, bytes.length);
      if (key === "index.html") html = bytes.toString("utf8");
      digest.update(JSON.stringify([key, bytes.length])).update(bytes);
      if (destination)
        await NodeFSP.writeFile(NodePath.join(destination, key), bytes, { flag: "wx" });
    }
  }
  await visit("");
  if (!/<[a-z][\w:-]*\b[^>]*>/i.test(html)) throw new InvalidBundle("Invalid index.html");
  for (const match of html.matchAll(
    /<(?:script|link)\b[^>]*?\s(?:src|href)\s*=\s*["']?([^"'\s>]+)/gi,
  )) {
    if (!match[1]) continue;
    const url = new URL(match[1], "https://variation.invalid/");
    if (url.origin !== "https://variation.invalid") continue;
    const key = decodeURIComponent(url.pathname.slice(1));
    if (/\.(?:m?js|css)$/i.test(key) && !files.get(key))
      throw new InvalidBundle(`Missing bundle asset: ${key}`);
  }
  const sha = digest.digest("hex");
  if (metadata.bundleSha256 !== undefined && metadata.bundleSha256 !== sha) {
    throw new InvalidBundle("Damaged UI variation");
  }
  return { bundleSha256: sha, fileCount: files.size };
}
