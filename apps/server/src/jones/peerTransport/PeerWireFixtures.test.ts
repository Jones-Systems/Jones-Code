// oxlint-disable effecttsgo/node-builtin-import -- Reads the pinned fixture directory; capture writes it.
import * as NodeFS from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  FIXTURE_EXTENSION,
  PEER,
  PROVENANCE_FILE,
  callsOf,
  clientLayer,
  parseFixture,
  replayHttp,
  replayReceiver,
  runCall,
  type Fixture,
} from "./PeerWire.testkit.ts";
import {
  SUMS_FILE,
  canonicalJson,
  flipLastByte,
  renderSums,
  verifySums,
} from "../testing/PinnedFixtures.testkit.ts";
import { capture, scenarios } from "./PeerWireScenarios.testkit.ts";

/**
 * W11 GOLD-2. The committed exchanges in fixtures/wire are the peer MCP wire contract. They are
 * replayed through the real `PeerMcpTransport` and sent again to a live receiver; neither replay
 * rewrites them. PROVENANCE.md owns the manual capture rule.
 */
const directory = new URL("./fixtures/wire/", import.meta.url);
const CAPTURE_ENV = "JONES_PEER_WIRE_CAPTURE";
const capturing = process.env[CAPTURE_ENV] === "1";
const inCi = (process.env.CI ?? "") !== "" && process.env.CI !== "false" && process.env.CI !== "0";
const isFixture = (name: string) => name.endsWith(FIXTURE_EXTENSION);

const readDirectory = () =>
  new Map(
    NodeFS.readdirSync(directory)
      .toSorted()
      .map((name) => [name, new Uint8Array(NodeFS.readFileSync(new URL(name, directory)))]),
  );
const encoder = new TextEncoder();
const fixtureNames = capturing ? [] : [...readDirectory().keys()].filter(isFixture);
const loadFixture = (name: string): Fixture =>
  parseFixture(name, NodeFS.readFileSync(new URL(name, directory), "utf8"));

/** Every exchange set the contract pins, by fixture. */
const REQUIRED_FIXTURES = [
  "delegate-task",
  "initialize",
  "provider-usage-limits",
  "provider-usage-limits-unreported",
  "remote-admission-observe-ack",
  "thread-send",
  "thread-send-indeterminate",
  "thread-send-receipt-lookup",
  "thread-send-retry",
  "thread-send-stale",
  "version-mismatch",
] as const;

describe.skipIf(capturing)("pinned peer MCP wire fixtures", () => {
  describe(SUMS_FILE, () => {
    it("lists every fixture with its exact bytes", () => {
      expect(verifySums(readDirectory(), isFixture)).toEqual([]);
    });

    it("refuses a fixture changed by one byte", () => {
      const files = readDirectory();
      const name = fixtureNames[0]!;
      files.set(name, flipLastByte(files.get(name)!));
      expect(verifySums(files, isFixture)).toEqual([`${name} does not match its pinned digest`]);
    });

    it("refuses a fixture it does not list", () => {
      const files = readDirectory();
      files.set(`unlisted${FIXTURE_EXTENSION}`, encoder.encode("{}\n"));
      expect(verifySums(files, isFixture)).toEqual([
        `unlisted${FIXTURE_EXTENSION} is not listed in ${SUMS_FILE}`,
      ]);
    });

    it("refuses a listed fixture that is missing", () => {
      const files = readDirectory();
      files.delete(fixtureNames[0]!);
      expect(verifySums(files, isFixture)).toEqual([`${fixtureNames[0]} is listed but missing`]);
    });

    it("refuses an unsorted or malformed manifest", () => {
      const files = readDirectory();
      const lines = new TextDecoder().decode(files.get(SUMS_FILE)!).split("\n").filter(Boolean);
      files.set(SUMS_FILE, encoder.encode(`${[...lines].toReversed().join("\n")}\n`));
      expect(verifySums(files, isFixture)).toEqual([`${SUMS_FILE} is not sorted by name`]);
      files.set(SUMS_FILE, encoder.encode(`${lines.join("\n")}\nnot a digest line\n`));
      expect(verifySums(files, isFixture)).toEqual([
        `${SUMS_FILE} has a malformed line: "not a digest line"`,
      ]);
    });
  });

  it("holds only pinned fixtures, their sums and their provenance", () => {
    const names = [...readDirectory().keys()];
    expect(names.filter((name) => !isFixture(name))).toEqual([PROVENANCE_FILE, SUMS_FILE]);
    expect(names.filter(isFixture).toSorted()).toEqual(
      REQUIRED_FIXTURES.map((name) => `${name}${FIXTURE_EXTENSION}`).toSorted(),
    );
    const provenance = NodeFS.readFileSync(new URL(PROVENANCE_FILE, directory), "utf8");
    expect(provenance).toContain(`${CAPTURE_ENV}=1`);
    expect(provenance).toContain("CI=true");
  });

  it("covers every required exchange", () => {
    const calls = REQUIRED_FIXTURES.flatMap((name) =>
      callsOf(loadFixture(`${name}${FIXTURE_EXTENSION}`)).map((entry) => ({ name, ...entry })),
    );
    const methods = calls.flatMap(({ exchanges }) =>
      exchanges.map(({ request }) => (request.body as { method?: string }).method),
    );
    expect(new Set(methods)).toEqual(
      new Set(["initialize", "notifications/initialized", "tools/call"]),
    );
    const called = (tool: string) => calls.filter((entry) => entry.call.tool === tool);
    for (const tool of [
      "t3_thread_send",
      "t3_thread_send_receipt_lookup",
      "t3_thread_launch",
      "delegate_task",
      "t3_remote_admission_observe",
      "t3_remote_admission_ack",
      "t3_provider_usage_limits",
    ])
      expect(called(tool).length, tool).toBeGreaterThan(0);

    // One handshake serves both calls of the initialize fixture.
    const initialize = calls.filter((entry) => entry.name === "initialize");
    expect(initialize.map(({ exchanges }) => exchanges.length)).toEqual([3, 1]);

    // A retry under the same key returns the original receipt.
    const [original, retry] = calls.filter((entry) => entry.name === "thread-send-retry");
    expect(retry!.call.arguments).toEqual(original!.call.arguments);
    expect(retry!.outcome.success).toEqual(original!.outcome.success);

    // Delegation crosses the link as a launch that names the delegating thread.
    expect(called("t3_thread_launch").every(({ call }) => "delegatedFrom" in call.arguments)).toBe(
      true,
    );

    // Indeterminate deliveries say the call may have run and were never replayed.
    const indeterminate = calls.filter((entry) => entry.name === "thread-send-indeterminate");
    expect(indeterminate.map(({ outcome }) => outcome.failure?.message ?? "success")).toEqual([
      expect.stringContaining("may still have run"),
      expect.stringContaining("may still have run"),
      expect.stringContaining("The call was not replayed"),
      "success",
    ]);
    for (const { exchanges } of indeterminate)
      expect(
        exchanges.filter(
          ({ request }) => (request.body as { method?: string }).method === "tools/call",
        ),
      ).toHaveLength(1);
  });

  it("pins calls the receiver refused before dispatch as invalid_request on a healthy link", () => {
    const refusedCall = (fixture: string, tool: string) => {
      const refused = callsOf(loadFixture(`${fixture}${FIXTURE_EXTENSION}`)).filter(
        ({ call, outcome }) => call.tool === tool && outcome?.failure !== undefined,
      );
      expect(refused, `${fixture}: one refused ${tool} call`).toHaveLength(1);
      const { exchanges, outcome } = refused[0]!;
      const reply = exchanges.at(-1)!.response;
      // The live receiver answered, and no handler ran there.
      expect(reply.source).toBe("receiver");
      expect(reply.handler).toBeUndefined();
      const error = (reply.body as { error?: { code: number; message: string } }).error!;
      expect(error.code).toBe(-32602);
      expect(outcome!.failure).toMatchObject({ code: "invalid_request", transport: false });
      expect(outcome!.link).toBe("ok");
      return { error, failure: outcome!.failure! };
    };

    // delegate_task acts as its calling thread, which a linked caller does not have. The receiver
    // hides it from calls as well as from listing, so the call fails closed before any handler.
    const delegated = refusedCall("delegate-task", "delegate_task");
    expect(delegated.error.message).toBe("Tool 'delegate_task' not found");
    expect(delegated.failure.message).toBe("Unknown tool: delegate_task");

    // Arguments the receiver's parameter schema rejects never reach a handler either. The caller
    // keeps the receiver's words, which name what it rejected.
    const mixed = refusedCall("remote-admission-observe-ack", "t3_remote_admission_observe");
    expect(mixed.error.message).toMatch(
      /^Invalid parameters for tool 't3_remote_admission_observe': /,
    );
    expect(mixed.failure.message).toBe(mixed.error.message);
  });

  it.each(fixtureNames)("%s is canonical sorted-key NDJSON", (name) => {
    const fixture = loadFixture(name);
    expect(callsOf(fixture).length).toBeGreaterThan(0);
  });

  it.effect.each(fixtureNames)("%s replays through the real PeerMcpTransport", (name) =>
    Effect.gen(function* () {
      const calls = callsOf(loadFixture(name));
      const queue = calls.flatMap(({ exchanges }) => [...exchanges]);
      const mismatches: Array<string> = [];
      const outcomes: Array<string | null> = [];
      const client = yield* Layer.build(
        clientLayer(replayHttp(queue, mismatches), PEER.origin, outcomes),
      );
      let remaining = queue.length;
      for (const { call, exchanges, outcome } of calls) {
        const observed = yield* runCall(call, outcomes).pipe(Effect.provide(client));
        remaining -= exchanges.length;
        expect(queue.length, `call ${call.call} sent exactly its pinned requests`).toBe(remaining);
        const { kind: _kind, call: _call, ...pinned } = outcome;
        expect(canonicalJson(observed), `call ${call.call}: ${call.note}`).toBe(
          canonicalJson(pinned),
        );
      }
      expect(mismatches).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect.each(
    fixtureNames.filter((name) =>
      callsOf(loadFixture(name)).some(({ exchanges }) =>
        exchanges.some(({ response }) => response.source === "receiver"),
      ),
    ),
  )("a live receiver still answers %s as pinned", (name) =>
    Effect.gen(function* () {
      const { results, unconsumed } = yield* replayReceiver(loadFixture(name));
      for (const [index, { pinned, actual }] of results.entries())
        expect(canonicalJson(actual), `receiver response ${index}`).toBe(canonicalJson(pinned));
      expect(unconsumed).toBe(0);
    }).pipe(Effect.scoped),
  );
});

/**
 * Manual capture only: `JONES_PEER_WIRE_CAPTURE=1 vp test run <this file>` on a developer machine.
 * It refuses under CI, so CI can never rewrite what it verifies.
 */
describe.runIf(capturing)("capture peer MCP wire fixtures", () => {
  it.effect("writes every scenario and SHA256SUMS", () =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effecttsgo/process-env-in-effect -- legacy Jones code reads the host environment directly
      if (inCi) return yield* Effect.die(`${CAPTURE_ENV} refuses to run when CI=${process.env.CI}`);
      const files = new Map<string, string>();
      for (const scenario of scenarios)
        files.set(`${scenario.name}${FIXTURE_EXTENSION}`, yield* Effect.scoped(capture(scenario)));
      const stale = NodeFS.readdirSync(directory).filter(
        (name) => isFixture(name) && !files.has(name),
      );
      if (stale.length > 0)
        return yield* Effect.die(`Remove fixtures with no scenario first: ${stale.join(", ")}`);
      for (const [name, text] of files) NodeFS.writeFileSync(new URL(name, directory), text);
      NodeFS.writeFileSync(new URL(SUMS_FILE, directory), renderSums(files));
    }),
  );
});
