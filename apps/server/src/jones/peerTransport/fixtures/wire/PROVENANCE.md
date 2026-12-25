# Peer MCP wire fixtures

Each `.ndjson` file here pins one set of exchanges between an environment's
peer transport (`PeerMcpTransport`, the caller) and a linked environment's
`/mcp` endpoint (the receiver). `SHA256SUMS` pins every fixture's bytes.
`PeerWireFixtures.test.ts` verifies and replays them; it never rewrites them.

## Format

One compact JSON value per line, with every object's keys sorted, LF line
endings and a final newline. The formatter does not process `.ndjson`, so the
pinned bytes stay exact. The first line is the `fixture` header. Then, for each
call in order:

- `call`: what the caller asked for: the tool, its wire arguments, limits,
  and any expected link generation, linked origin, sender thread or request
  context.
- `request` and `response` pairs: every HTTP exchange the call made, including
  `initialize` and `notifications/initialized` when it opened a session.
- `outcome`: what the caller observed. A success is re-encoded with the
  caller's success schema. A failure records its code, message, delivery
  disposition, admission identity, whether it was a transport failure, and how
  the call was reported for the link (`ok`, `failed` or `none`).

A response with `source: "receiver"` is what the live receiver answered. Its
`handler` field is the outcome the receiver's scripted handler returned for
that call. A response with `source: "synthetic"` is written by its scenario. It
stands for an answer the current receiver cannot give: a tunnel's 502, a lost
connection, a lost session's 404, or an older or newer peer. The live receiver
never saw those requests.

## Provenance

Captured on 2026-12-11 from `7d011fe6ba` (`main` at `a83f409c50` with the
peer parameter-refusal fix) by the capture mode of `PeerWireFixtures.test.ts`,
using the scenarios in `PeerWireScenarios.testkit.ts`:

- The caller is the real `PeerMcpClient.layer` (`PeerMcpTransport`). It sends
  real HTTP through Effect's fetch client.
- The receiver is the real `McpHttpServer.layerMcpTransport` on an ephemeral
  loopback port. It authenticates the link as a linked client session.
- The receiver registers each tool under its real name, with its real parameter
  and success schemas and annotations. These come from `OrchestratorToolkit`,
  `ProjectToolkit`, the remote admission protocol toolkit and
  `ProviderUsageLimitsToolkit`.
- Handlers are scripted. `delegate_task` keeps its real thread-only
  declaration, so a linked caller meets the real call-time refusal.

The first capture, from `main` at `c022065cf3`, differed only in the outcome of
`remote-admission-observe-ack` call 2.

Recaptured on 2026-12-12 from `sync/t3-53b686f2-restore-server-providers`, after
the transport began sending upstream's `t3-link-label` header on tool calls. Each
tool request gained only that header; the caller is named `Caller`. Every
response and outcome is unchanged.

`provider-usage-limits-unreported` was added on 2026-12-24, on top of
`bbba9b5bb0`. It pins that the receiver sends `null` for an optional field its
handler held as `undefined`, and that the caller reads it as missing. An
`outcome` is encoded in the same form, so it shows `null` too. The capture
rewrote every other fixture with the same bytes.

## Sanitization

Every identifier, message and digest is synthetic. The link token is
`synthetic-peer-link-token`. `https://peer.invalid` replaces the loopback
address. Session ids are named `session-1`, `session-2` and so on, in order of
appearance. The receiver's version is `<server-version>`. Response headers are
limited to `content-type` and `mcp-session-id`.

Request headers `b3`, `traceparent`, `tracestate` and `content-length` are not
pinned. Effect's HTTP client adds them to every request, so they are not part
of the transport contract. Every other request header is pinned. No fixture
holds a credential, private data or user state.

## Verification

`vp test run apps/server/src/jones/peerTransport/PeerWireFixtures.test.ts`
runs in CI and checks:

- **Integrity.** `SHA256SUMS` lists every fixture with its exact digest. A
  changed, missing or unlisted fixture fails.
- **Form.** Every fixture is canonical, and the directory holds the required
  exchange sets.
- **Caller replay.** Each fixture runs through the real `PeerMcpTransport`.
  Every request must equal the next pinned request. The pinned response answers
  it, and the observed outcome must equal the pinned outcome.
- **Receiver replay.** Every pinned receiver request is sent again, in order, to
  a live receiver with the same scripted handlers. The response must equal the
  pinned one.

## Regeneration

Regeneration is manual only. CI never updates these files. Run on a developer
machine:

```sh
JONES_PEER_WIRE_CAPTURE=1 vp test run apps/server/src/jones/peerTransport/PeerWireFixtures.test.ts
```

Capture refuses to run when `CI=true`, or when `CI` has any other value except
empty, `false` or `0`. It rewrites every fixture and `SHA256SUMS`. Do not edit a
fixture or `SHA256SUMS` by hand.

Every changed line is a change to the peer wire contract. Review the diff, give
the reason in the pull request, and update the capture date and commit above.
To add an exchange set, add its scenario and its name in `REQUIRED_FIXTURES`.

## Pinned behavior worth knowing

- `delegate_task` never crosses a link. A delegation with
  `target.environmentId` is sent as `t3_thread_launch` with `delegatedFrom`.
  `delegate_task` acts as its calling thread, which a linked caller does not
  have. The receiver hides it from such callers for calls as well as for
  listing, so a direct call gets JSON-RPC `-32602`
  `Tool 'delegate_task' not found` before any handler runs. This is the
  intended fail-closed boundary. The caller reports it as `invalid_request`
  `Unknown tool: delegate_task` and keeps the link healthy.
- Arguments rejected by the receiver's parameter schema come back as JSON-RPC
  `-32602` `Invalid parameters for tool '<tool>': …`, also before any handler
  runs. The caller reports this as `invalid_request` with the receiver's
  message, and keeps the link healthy (`remote-admission-observe-ack`,
  call 2). Any other untyped RPC error stays uncertain and marks the link
  failed.
