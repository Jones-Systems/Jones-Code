// The manifest client talks to the deployed task cache Worker. This test runs the client against a
// local server that decodes requests with the Worker's own vendored CBOR and multipart parsers
// (read-only) and answers the way its fetch handler does, so a wire-format drift fails here.
// oxlint-disable effecttsgo/node-builtin-import -- The wire test hosts a local HTTP server outside the Effect runtime.
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const vendor = NodePath.resolve(
  import.meta.dirname,
  "../../../infra/task-cache/vendor/vite-plus-remote-cache-cloudflare/src",
);
const load = async (name: string) => await import(NodePath.join(vendor, `${name}.ts`));
const manifestModule = "./server-result-manifest.mjs";
const client = await import(manifestModule);
const { decodeEnvelope, cborResponse, cborString, header } = await load("cbor");
const { boundaryFrom, multipart, parameters } = await load("multipart");
const { collect, contentLength, Deadline, Input, readBody } = await load("streams");
const { defaults: limits } = await load("limits");

const readToken = "ci-reader-token-0123456789abcdef0123456789";
const oidc = "aaaa.bbbb.cccc";

interface Stored {
  value: Uint8Array;
}

function worker() {
  const entries = new Map<string, Stored[]>();
  const associations = new Map<string, Buffer>();
  const seen: { path: string; headers: Record<string, string | string[] | undefined> }[] = [];

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const text = (status: number, body: string) => new Response(body, { status });
    if (request.method !== "POST") return text(404, "not found");
    const deadline = new Deadline(10_000);
    try {
      if (url.pathname === "/projects/t3code/store") {
        if (!/^Bearer \S+$/.test(request.headers.get("authorization") ?? ""))
          return text(401, "Unauthorized");
        const boundary = boundaryFrom(request.headers.get("content-type"));
        const length = contentLength(request, limits.store);
        const input = new Input(
          request.body,
          Math.min(length ?? limits.store, limits.store),
          deadline,
        );
        let stored = false;
        for await (const part of multipart(input, boundary, limits.headers)) {
          if (part.name !== "metadata") throw new Error("unexpected blob");
          const metadata = decodeEnvelope(await collect(part.body, limits.metadata), true, limits);
          const key = Buffer.from(metadata.key).toString("hex");
          entries.set(key, [{ value: metadata.value }, ...(entries.get(key) ?? [])].slice(0, 8));
          associations.set(
            Buffer.from(metadata.secondary_key).toString("hex"),
            Buffer.from(metadata.key),
          );
          stored = true;
        }
        if (!stored || (length !== null && input.bytes !== length)) return text(400, "Bad request");
        return cborResponse({ blob_id: null });
      }
      if (url.pathname === "/projects/t3code/fetch") {
        if (request.headers.get("x-jones-task-cache-read-token") !== readToken)
          return text(403, "Forbidden");
        if (parameters(request.headers.get("content-type") ?? "").type !== "application/cbor")
          return text(400, "Bad request");
        contentLength(request, limits.fetch);
        const body = await readBody(request.body, limits.fetch, deadline);
        const data = decodeEnvelope(body, false, limits);
        const found = entries.get(Buffer.from(data.key).toString("hex"));
        if (found) {
          const parts: Uint8Array[] = [
            header(5, 2),
            ...cborString("kind"),
            ...cborString("exact"),
            ...cborString("entries"),
            header(4, found.length),
          ];
          for (const entry of found)
            parts.push(
              header(5, 2),
              ...cborString("value"),
              header(2, entry.value.length),
              entry.value,
              ...cborString("blob_id"),
              Uint8Array.of(246),
            );
          return new Response(Buffer.concat(parts), {
            headers: { "Content-Type": "application/cbor" },
          });
        }
        const associated = associations.get(Buffer.from(data.secondary_key).toString("hex"));
        if (associated) return cborResponse({ kind: "fallback", key: associated });
        return text(404, "miss");
      }
      return text(404, "not found");
    } catch (error) {
      return text(400, error instanceof Error ? error.message : "Bad request");
    } finally {
      deadline.dispose();
    }
  }

  const server = NodeHttp.createServer((incoming, outgoing) => {
    seen.push({ path: incoming.url ?? "", headers: incoming.headers });
    const request = new Request(`http://127.0.0.1${incoming.url}`, {
      method: incoming.method,
      headers: incoming.headers as Record<string, string>,
      body: NodeStream.Readable.toWeb(incoming) as ReadableStream,
      duplex: "half",
    } as RequestInit);
    void handle(request).then(async (response) => {
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    });
  });
  return { server, entries, seen };
}

const identity = {
  repository: "Jones-Systems/Jones-Code",
  commit: "a".repeat(40),
  run: "123456",
  attempt: "1",
};

describe("server result manifest wire format", () => {
  const fake = worker();
  let endpoint = "";
  beforeAll(async () => {
    await new Promise<void>((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
    const { port } = fake.server.address() as { port: number };
    endpoint = `http://127.0.0.1:${port}/projects/t3code`;
  });
  afterAll(() => {
    fake.server.close();
  });

  it("stores a manifest as one inline CBOR value the Worker's own parsers accept", async () => {
    const value = Buffer.from(JSON.stringify({ schema: client.manifestSchema, files: {} }));
    await client.storeManifestBytes({ endpoint, oidcToken: oidc, identity, value });
    const stored = fake.entries.get(client.manifestKey(identity).toString("hex"));
    expect(stored).toHaveLength(1);
    expect(Buffer.from(stored![0]!.value).equals(value)).toBe(true);
    const request = fake.seen.at(-1)!;
    expect(request.path).toBe("/projects/t3code/store");
    expect(request.headers["user-agent"]).toBe("vite-task/1.9.0");
    expect(request.headers.authorization).toBe(`Bearer ${oidc}`);
    expect(request.headers["content-length"]).toMatch(/^\d+$/);
    expect(request.headers["x-jones-task-cache-read-token"]).toBeUndefined();
  });

  it("fetches with the read token and keeps the entry whose SHA-256 the marker names", async () => {
    const bytes = Buffer.from("manifest-bytes");
    const decoy = Buffer.from("other-manifest");
    for (const value of [bytes, decoy])
      await client.storeManifestBytes({ endpoint, oidcToken: oidc, identity, value });
    const value = await client.fetchManifestBytes({
      endpoint,
      token: readToken,
      identity,
      expectedSha256: client.sha256(bytes),
    });
    expect(Buffer.from(value).equals(bytes)).toBe(true);
    const request = fake.seen.at(-1)!;
    expect(request.path).toBe("/projects/t3code/fetch");
    expect(request.headers["user-agent"]).toBe("vite-task/1.9.0");
    expect(request.headers["content-type"]).toBe("application/cbor");
    expect(request.headers["x-jones-task-cache-read-token"]).toBe(readToken);
    expect(request.headers.authorization).toBeUndefined();
    await expect(
      client.fetchManifestBytes({
        endpoint,
        token: readToken,
        identity,
        expectedSha256: client.sha256("not stored"),
      }),
    ).rejects.toMatchObject({ reason: "sha256-mismatch" });
  });

  it("treats an association-only response and an unknown key as a miss", async () => {
    await client.storeManifestBytes({
      endpoint,
      oidcToken: oidc,
      identity,
      value: Buffer.from("x"),
    });
    for (const run of ["999", "1000"])
      await expect(
        client.fetchManifestBytes({
          endpoint,
          token: readToken,
          identity: { ...identity, run },
          expectedSha256: client.sha256("x"),
        }),
      ).rejects.toMatchObject({ reason: "miss" });
  });

  it("refuses a wrong read token and an oversized value without reading it", async () => {
    await expect(
      client.fetchManifestBytes({
        endpoint,
        token: "wrong-token-wrong-token-wrong-token-1",
        identity,
        expectedSha256: client.sha256("x"),
      }),
    ).rejects.toMatchObject({ reason: "denied-403" });
    const full = Buffer.alloc(limits.value, 1);
    await client.storeManifestBytes({
      endpoint,
      oidcToken: oidc,
      identity: { ...identity, run: "7" },
      value: full,
    });
    await expect(
      client.storeManifestBytes({
        endpoint,
        oidcToken: oidc,
        identity,
        value: Buffer.alloc(limits.value + 1),
      }),
    ).rejects.toMatchObject({ reason: "value-too-large" });
  });

  it("encodes the envelope exactly as the Worker's own encoder does", () => {
    const fields = {
      key: Buffer.from("k"),
      secondary_key: Buffer.from("s"),
      value: Buffer.alloc(300, 7),
    };
    const mine = client.encodeEnvelope(fields);
    const theirs = Buffer.from(
      Buffer.concat([
        header(5, 3),
        ...cborString("key"),
        ...cborString(fields.key),
        ...cborString("secondary_key"),
        ...cborString(fields.secondary_key),
        ...cborString("value"),
        ...cborString(fields.value),
      ]),
    );
    expect(mine.equals(theirs)).toBe(true);
  });
});
