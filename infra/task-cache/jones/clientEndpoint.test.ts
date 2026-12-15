// oxlint-disable effecttsgo/node-builtin-import -- remoteCacheUrl reads real files, so the fixtures are real files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { remoteCacheUrl } from "../src/remoteCache.ts";
import { cleanClientEndpoint, isCleanEndpoint, isJonesClient } from "./clientEndpoint.ts";

const endpoint = "https://jones-task-cache.example.workers.dev/projects/t3code";
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    NodeFS.rmSync(directory, { recursive: true, force: true });
});

function checkout(marker: unknown, credentials?: unknown) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-cache-root-"));
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-cache-home-"));
  directories.push(root, home);
  if (marker !== undefined)
    NodeFS.writeFileSync(NodePath.join(root, ".task-cache.json"), JSON.stringify(marker));
  if (credentials !== undefined) {
    NodeFS.mkdirSync(NodePath.join(home, ".config/t3-task-cache"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(home, ".config/t3-task-cache/credentials.json"),
      JSON.stringify(credentials),
    );
  }
  return { root, home };
}

describe("endpoint rules", () => {
  it("recognizes the Jones client by environment or checked-in marker", () => {
    expect(isJonesClient({ JONES_TASK_CACHE_PROFILE: "jones" })).toBe(true);
    expect(isJonesClient({}, "jones")).toBe(true);
    expect(isJonesClient({ JONES_TASK_CACHE_PROFILE: "upstream" }, "other")).toBe(false);
    expect(isJonesClient({})).toBe(false);
  });

  it("cleans a client endpoint and refuses anything that carries credentials", () => {
    expect(cleanClientEndpoint(`${endpoint}/`)).toBe(endpoint);
    for (const bad of [
      "http://jones-task-cache.example.workers.dev/projects/t3code",
      "https://ci-reader:secret@jones-task-cache.example.workers.dev/projects/t3code",
      `${endpoint}?token=1`,
      `${endpoint}#fragment`,
      "not a url",
    ])
      expect(cleanClientEndpoint(bad), bad).toBeUndefined();
  });

  it("accepts only the exact stored endpoint form", () => {
    expect(isCleanEndpoint(endpoint)).toBe(true);
    for (const bad of [
      `${endpoint}/`,
      "https://jones-task-cache.example.workers.dev/projects/other",
      "https://jones-task-cache.example.workers.dev:8443/projects/t3code/x",
      "HTTPS://JONES-TASK-CACHE.EXAMPLE.WORKERS.DEV/projects/t3code",
      "https://u@jones-task-cache.example.workers.dev/projects/t3code",
      "http://jones-task-cache.example.workers.dev/projects/t3code",
      "",
    ])
      expect(isCleanEndpoint(bad), bad).toBe(false);
  });
});

describe("remoteCacheUrl", () => {
  it("never embeds credentials for a Jones checkout, even when a local credential exists", () => {
    const { root, home } = checkout(
      { endpoint: `${endpoint}/`, profile: "jones" },
      { [`${endpoint}/`]: { name: "ci-reader", token: "secret".repeat(8) } },
    );
    expect(remoteCacheUrl(root, {}, home)).toBe(endpoint);
  });

  it("applies the Jones profile from the environment and drops credentialed overrides", () => {
    const { root, home } = checkout(undefined);
    const env = { JONES_TASK_CACHE_PROFILE: "jones" };
    expect(remoteCacheUrl(root, { ...env, VP_REMOTE_CACHE_URL: `${endpoint}/` }, home)).toBe(
      endpoint,
    );
    expect(
      remoteCacheUrl(
        root,
        {
          ...env,
          VP_REMOTE_CACHE_URL:
            "https://ci-reader:secret@jones-task-cache.example.workers.dev/projects/t3code",
        },
        home,
      ),
    ).toBeUndefined();
  });

  it("returns nothing for a damaged Jones marker instead of falling back to local credentials", () => {
    const { root, home } = checkout(
      { endpoint: 12, profile: "jones" },
      { [endpoint]: { name: "ci-reader", token: "secret".repeat(8) } },
    );
    expect(remoteCacheUrl(root, {}, home)).toBeUndefined();
  });

  it("leaves the upstream behavior unchanged", () => {
    const upstream = "https://cache.example/projects/t3code";
    const { root, home } = checkout(
      { endpoint: upstream },
      { [upstream]: { name: "maria", token: "tok" } },
    );
    expect(remoteCacheUrl(root, {}, home)).toBe("https://maria:tok@cache.example/projects/t3code");
    expect(remoteCacheUrl(root, { VP_REMOTE_CACHE_URL: "https://x:y@z.example/p" }, home)).toBe(
      "https://x:y@z.example/p",
    );
    expect(remoteCacheUrl(checkout(undefined).root, {}, home)).toBeUndefined();
  });
});
