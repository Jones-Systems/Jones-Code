// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- A test-owned loopback proxy; it never leaves 127.0.0.1, and its delay rule is a plain timer.
import * as NodeHttp from "node:http";

/**
 * A programmable loopback HTTP proxy in front of one follower. Requests always reach the real
 * follower route unless a rule answers first, so a dropped reply follows a durable commit.
 */
export type FaultRule = {
  /** Matches when the request path contains this text and, if given, the method matches. */
  readonly path: string;
  readonly method?: "GET" | "POST" | "PUT";
  /** How many matching requests this rule affects; it is removed afterwards. */
  readonly times?: number;
} & (
  | { readonly kind: "drop-after-commit" }
  | { readonly kind: "delay"; readonly ms: number }
  | { readonly kind: "transient-read-error"; readonly status?: number }
  /** Rewrites `capability` in a JSON reply. A null value removes that key. */
  | { readonly kind: "override-capabilities"; readonly capability: Record<string, unknown> }
);

export interface FaultHit {
  readonly kind: FaultRule["kind"];
  readonly method: string;
  readonly path: string;
}

export interface FaultProxy {
  readonly url: string;
  readonly hits: ReadonlyArray<FaultHit>;
  inject(rule: FaultRule): void;
  clear(): void;
  close(): Promise<void>;
}

const readBody = (stream: NodeHttp.IncomingMessage) =>
  new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });

const patchCapability = (body: Buffer, patch: Record<string, unknown>) => {
  const value = JSON.parse(body.toString("utf8")) as { capability?: Record<string, unknown> };
  if (value === null || typeof value !== "object" || value.capability === undefined) return body;
  const capability = { ...value.capability };
  for (const [key, next] of Object.entries(patch))
    if (next === null) delete capability[key];
    else capability[key] = next;
  return Buffer.from(JSON.stringify({ ...value, capability }));
};

export async function startFaultProxy(upstream: string): Promise<FaultProxy> {
  const target = new URL(upstream);
  const rules: Array<FaultRule & { remaining: number }> = [];
  const hits: FaultHit[] = [];
  const take = (method: string, path: string) => {
    const index = rules.findIndex(
      (rule) => path.includes(rule.path) && (rule.method === undefined || rule.method === method),
    );
    if (index < 0) return undefined;
    const rule = rules[index]!;
    if (--rule.remaining <= 0) rules.splice(index, 1);
    hits.push({ kind: rule.kind, method, path });
    return rule;
  };
  const server = NodeHttp.createServer(async (request, response) => {
    const method = request.method ?? "GET";
    const path = request.url ?? "/";
    const rule = take(method, path);
    try {
      if (rule?.kind === "transient-read-error") {
        response.writeHead(rule.status ?? 503, { "content-type": "application/json" });
        response.end(JSON.stringify({ reason: "rehearsal-transient" }));
        return;
      }
      if (rule?.kind === "delay") await new Promise((resolve) => setTimeout(resolve, rule.ms));
      const body = await readBody(request);
      const reply = await new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
        const forwarded = NodeHttp.request(
          {
            host: target.hostname,
            port: target.port,
            method,
            path,
            headers: { ...request.headers, host: target.host },
          },
          resolve,
        );
        forwarded.on("error", reject);
        forwarded.end(body);
      });
      let payload = await readBody(reply);
      if (rule?.kind === "drop-after-commit") {
        // The follower answered, so its write committed; the caller never sees the answer.
        request.socket.destroy();
        return;
      }
      if (rule?.kind === "override-capabilities" && reply.statusCode === 200)
        payload = patchCapability(payload, rule.capability);
      const headers = { ...reply.headers, "content-length": String(payload.length) };
      delete headers["transfer-encoding"];
      response.writeHead(reply.statusCode ?? 502, headers);
      response.end(payload);
    } catch {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Proxy has no TCP port.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    hits,
    inject: (rule) => rules.push({ ...rule, remaining: rule.times ?? 1 }),
    clear: () => rules.splice(0),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
