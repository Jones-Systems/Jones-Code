/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { describe, expect, it, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentSessionPrincipalShape } from "@t3tools/contracts/environmentHttp";
import {
  ThreadRegistryAssociationPayload,
  ThreadRegistryLabelPayload,
  ThreadRegistrySnapshot,
} from "@t3tools/contracts/threadRegistry";
import {
  VoiceReviewForbiddenError,
  VoiceReviewNotConfiguredError,
  VoiceReviewNotFoundError,
  VoiceReviewConflictError,
  VoiceReviewUnavailableError,
  type VoiceReviewDraft,
  type VoiceReviewRecentEntry,
  VoiceReviewRecentList,
} from "@t3tools/contracts/voiceReview";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- native fixtures prove credential permission and symlink defenses, with exact-root cleanup in finally.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- native path joins bind permission and symlink fixtures to their exact cleanup-owned root.
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { makeVoiceReviewBridge } from "./bridge.ts";
import * as VoiceReview from "./bridge.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { voiceReviewConfigFromEnv } from "./config.ts";
import * as Schema from "effect/Schema";

vi.mock("node:fs/promises", { spy: true });

const principal: EnvironmentSessionPrincipalShape = {
  sessionId: AuthSessionId.make("owner-session"),
  subject: "generic-subject",
  method: "bearer-access-token",
  scopes: new Set(["orchestration:read", "orchestration:operate"]),
};
const draft: VoiceReviewDraft = {
  id: "capture",
  source_id: "microphone",
  state: "held",
  revision: 1,
  text: "literal transcript",
  transcript_provider: "fixture",
  language: null,
  edited: false,
  created_at: "2026-10-02T00:00:00Z",
  updated_at: "2026-10-02T00:00:00Z",
  due_at: "2026-10-02T00:03:00Z",
  remaining_ms: 180_000,
  expires_at: "2026-10-03T00:00:00Z",
  command_id: null,
  command_status: null,
  reason: null,
  server_now: "2026-10-02T00:00:00Z",
};
const impossibleTimestamp = "2026-02-30T00:00:00Z";
const withFixture = async (run: (tokenFile: string) => Promise<void>) => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-review-"));
  try {
    const tokenFile = NodePath.join(root, "reviewer-token");
    await NodeFSP.writeFile(tokenFile, "fixture-reviewer-token\n", { mode: 0o600 });
    await run(tokenFile);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
};
const config = (reviewer_token_file: string) =>
  voiceReviewConfigFromEnv({
    T3CODE_VOICE_REVIEW_BROKER_URL: "http://127.0.0.1:7000",
    T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE: reviewer_token_file,
    T3CODE_VOICE_REVIEW_SOURCE_ID: "microphone",
    T3CODE_VOICE_REVIEW_ALLOWED_SESSION_IDS: '["owner-session"]',
  })!;

describe("reviewed send broker transport", () => {
  const brokerDraftUrl = "http://127.0.0.1:7000/v1/prompt-review/drafts/capture";
  const options = {
    schema: "voice.reviewed-send/v1",
    workstream_ids: ["workstream:fixture"],
    can_send_without_workstream: false,
  };
  const released = { ...draft, state: "released", revision: 2, command_id: "command" };

  it("uses send-now authority and the configured source before probing or sending", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const bridge = makeVoiceReviewBridge(config("/not-read"), fetcher);
    const reader = { ...principal, scopes: new Set(["orchestration:read"] as const) };
    await expect(bridge.sendOptions(reader, draft.id)).rejects.toBeInstanceOf(
      VoiceReviewForbiddenError,
    );
    await expect(
      bridge.sendReviewed(reader, draft.id, { expected_revision: 1, workstream_id: null }),
    ).rejects.toBeInstanceOf(VoiceReviewForbiddenError);
    expect(fetcher).not.toHaveBeenCalled();

    await withFixture(async (tokenFile) => {
      fetcher.mockImplementation(async () => Response.json({ ...draft, source_id: "foreign" }));
      const bound = makeVoiceReviewBridge(config(tokenFile), fetcher);
      await expect(bound.sendOptions(principal, draft.id)).rejects.toBeInstanceOf(
        VoiceReviewNotFoundError,
      );
      await expect(
        bound.sendReviewed(principal, draft.id, { expected_revision: 1, workstream_id: null }),
      ).rejects.toBeInstanceOf(VoiceReviewNotFoundError);
      expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
        [brokerDraftUrl, "GET"],
        [brokerDraftUrl, "GET"],
      ]);
    });
  });

  it("distinguishes an absent options route from draft errors and malformed capability replies", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        expect(url).toBe(brokerDraftUrl);
        expect(init?.method).toBe("GET");
        return Response.json(draft);
      });
      const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher);
      const reply = (body: unknown, status = 200) =>
        fetcher
          .mockImplementationOnce(async (url) => {
            expect(url).toBe(brokerDraftUrl);
            return Response.json({
              ...draft,
              routing_state: "awaiting_dependency",
              dependencies: [{ draft_id: "prior-capture", revision: 2, kind: "follows" }],
            });
          })
          .mockImplementationOnce(async (url, init) => {
            expect(url).toBe(`${brokerDraftUrl}/send-options`);
            expect(init?.method).toBe("GET");
            return Response.json(body, { status });
          });

      reply({ detail: "Not Found" }, 404);
      await expect(bridge.sendOptions(principal, draft.id)).resolves.toBeNull();
      reply(options);
      await expect(bridge.sendOptions(principal, draft.id)).resolves.toEqual(options);
      reply({ detail: "prompt draft not found" }, 404);
      await expect(bridge.sendOptions(principal, draft.id)).rejects.toBeInstanceOf(
        VoiceReviewNotFoundError,
      );
      reply({ detail: "conflict" }, 409);
      await expect(bridge.sendOptions(principal, draft.id)).rejects.toBeInstanceOf(
        VoiceReviewUnavailableError,
      );
      for (const status of [401, 403]) {
        reply({ detail: "reviewer rejected" }, status);
        await expect(bridge.sendOptions(principal, draft.id)).rejects.toBeInstanceOf(
          VoiceReviewUnavailableError,
        );
      }
      for (const invalid of [null, { ...options, can_send_without_workstream: "true" }]) {
        reply(invalid);
        await expect(bridge.sendOptions(principal, draft.id)).rejects.toThrow();
      }
    }));

  it("sends explicit null and named choices to the exact reviewed-send route", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer fixture-reviewer-token",
        );
        expect(init?.redirect).toBe("error");
        if (url === brokerDraftUrl && init?.method === "GET") return Response.json(draft);
        expect(url).toBe(`${brokerDraftUrl}/send-reviewed`);
        expect(init?.method).toBe("POST");
        return Response.json({ draft: released, edit_handle: null });
      });
      const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher);
      for (const payload of [
        { expected_revision: 1, workstream_id: null },
        {
          expected_revision: 1,
          workstream_id: "workstream:fixture",
          text: "Use this literal text.",
          additional_instructions: "Keep formatting.",
          edit_handle: "opaque",
        },
      ]) {
        await expect(bridge.sendReviewed(principal, draft.id, payload)).resolves.toEqual({
          draft: released,
          edit_handle: null,
        });
        expect(JSON.parse(String(fetcher.mock.lastCall?.[1]?.body))).toEqual(payload);
      }
      expect(fetcher).toHaveBeenCalledTimes(4);
    }));

  it("leaves a lost reviewed-send response to reconciliation on the same draft", async () =>
    withFixture(async (tokenFile) => {
      let current = draft;
      const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        if (url === brokerDraftUrl && init?.method === "GET") return Response.json(current);
        expect(url).toBe(`${brokerDraftUrl}/send-reviewed`);
        expect(init?.method).toBe("POST");
        current = { ...draft, state: "released", revision: 2, command_id: "command" };
        throw new TypeError("synthetic response loss after admission");
      });
      const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher);
      await expect(
        bridge.sendReviewed(principal, draft.id, { expected_revision: 1, workstream_id: null }),
      ).rejects.toBeInstanceOf(VoiceReviewUnavailableError);
      await expect(bridge.get(principal, draft.id)).resolves.toEqual(released);
      expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
        [brokerDraftUrl, "GET"],
        [`${brokerDraftUrl}/send-reviewed`, "POST"],
        [brokerDraftUrl, "GET"],
      ]);
    }));

  it("treats a successful status with an unadmitted or mismatched draft as uncertain", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async () => Response.json(draft));
      const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher);
      for (const unacknowledged of [draft, { ...released, source_id: "foreign" }]) {
        fetcher.mockImplementationOnce(async () => Response.json(draft));
        fetcher.mockImplementationOnce(async () =>
          Response.json({ draft: unacknowledged, edit_handle: null }),
        );
        await expect(
          bridge.sendReviewed(principal, draft.id, { expected_revision: 1, workstream_id: null }),
        ).rejects.toBeInstanceOf(VoiceReviewUnavailableError);
      }
      expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);
    }));
});

describe("review time settings", () => {
  const settingsUrl = "http://127.0.0.1:7000/v1/prompt-review/settings?source_id=microphone";
  const view = { source_id: "microphone", hold_seconds: 30, revision: 1 };

  it("reads the configured source and reports a broker without the route as unsupported", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>();
      const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher);
      fetcher.mockImplementationOnce(async (url, init) => {
        expect(url).toBe(settingsUrl);
        expect(init?.method).toBe("GET");
        return Response.json(view);
      });
      await expect(bridge.holdSettings(principal)).resolves.toEqual(view);
      // An older broker's fixed hold still reads, for display only.
      fetcher.mockImplementationOnce(async () => Response.json({ ...view, hold_seconds: 180 }));
      await expect(bridge.holdSettings(principal)).resolves.toEqual({ ...view, hold_seconds: 180 });
      fetcher.mockImplementationOnce(async () =>
        Response.json({ detail: "Not Found" }, { status: 404 }),
      );
      await expect(bridge.holdSettings(principal)).resolves.toBeNull();
      // A broker grant that does not cover the source answers 403.
      fetcher.mockImplementationOnce(async () =>
        Response.json({ detail: "source is outside reviewer scope" }, { status: 403 }),
      );
      await expect(bridge.holdSettings(principal)).rejects.toBeInstanceOf(
        VoiceReviewForbiddenError,
      );
      for (const body of [{ ...view, source_id: "foreign" }, { ...view, revision: 0 }, null]) {
        fetcher.mockImplementationOnce(async () => Response.json(body));
        await expect(bridge.holdSettings(principal)).rejects.toBeInstanceOf(
          VoiceReviewUnavailableError,
        );
      }
    }));

  it("reports a broker that refuses Pending or Recent as forbidden", async () =>
    withFixture(async (tokenFile) => {
      const bridge = makeVoiceReviewBridge(config(tokenFile), async () =>
        Response.json({}, { status: 403 }),
      );
      await expect(bridge.list(principal, "pending", 50)).rejects.toBeInstanceOf(
        VoiceReviewForbiddenError,
      );
      await expect(bridge.recent(principal)).rejects.toBeInstanceOf(VoiceReviewForbiddenError);
    }));

  it("reports a broker that refuses the registry or label read as forbidden", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json({ detail: "registry is outside reviewer scope" }, { status: 403 }),
      );
      const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher);
      await expect(bridge.registrySnapshot(principal)).rejects.toBeInstanceOf(
        VoiceReviewForbiddenError,
      );
      await expect(bridge.registryWorkstreams(principal)).rejects.toBeInstanceOf(
        VoiceReviewForbiddenError,
      );
      // Other failures stay transient.
      fetcher.mockImplementation(async () => Response.json({}, { status: 502 }));
      await expect(bridge.registrySnapshot(principal)).rejects.toBeInstanceOf(
        VoiceReviewUnavailableError,
      );
      await expect(bridge.registryWorkstreams(principal)).rejects.toBeInstanceOf(
        VoiceReviewUnavailableError,
      );
    }));

  it("needs operate scope to change review time and sends only the configured source", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const reader = { ...principal, scopes: new Set(["orchestration:read"] as const) };
    await expect(
      makeVoiceReviewBridge(config("/not-read"), fetcher).updateHoldSettings(reader, {
        hold_seconds: 0,
        expected_revision: 1,
      }),
    ).rejects.toBeInstanceOf(VoiceReviewForbiddenError);
    await expect(
      makeVoiceReviewBridge(null, fetcher).holdSettings(principal),
    ).rejects.toBeInstanceOf(VoiceReviewNotConfiguredError);
    expect(fetcher).not.toHaveBeenCalled();

    await withFixture(async (tokenFile) => {
      fetcher.mockImplementationOnce(async (url, init) => {
        expect(url).toBe(settingsUrl);
        expect(init?.method).toBe("PUT");
        expect(JSON.parse(String(init?.body))).toEqual({
          source_id: "microphone",
          hold_seconds: 0,
          expected_revision: 1,
        });
        return Response.json({ ...view, hold_seconds: 0, revision: 2 });
      });
      const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher);
      await expect(
        bridge.updateHoldSettings(principal, { hold_seconds: 0, expected_revision: 1 }),
      ).resolves.toEqual({ ...view, hold_seconds: 0, revision: 2 });
      expect(fetcher).toHaveBeenCalledTimes(1);
    });
  });

  it("reports a stale revision as a conflict and never treats an unconfirmed answer as saved", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>();
      const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher);
      const update = () =>
        bridge.updateHoldSettings(principal, { hold_seconds: 10, expected_revision: 3 });
      fetcher.mockImplementationOnce(async () =>
        Response.json({ detail: "stale revision" }, { status: 409 }),
      );
      await expect(update()).rejects.toBeInstanceOf(VoiceReviewConflictError);
      for (const body of [
        { ...view, hold_seconds: 10, revision: 3 },
        { ...view, hold_seconds: 30, revision: 4 },
        { ...view, source_id: "foreign", hold_seconds: 10, revision: 4 },
      ]) {
        fetcher.mockImplementationOnce(async () => Response.json(body));
        await expect(update()).rejects.toBeInstanceOf(VoiceReviewUnavailableError);
      }
      fetcher.mockImplementationOnce(async () =>
        Response.json({ detail: "Not Found" }, { status: 404 }),
      );
      await expect(update()).rejects.toBeInstanceOf(VoiceReviewNotFoundError);
      // A grant without both pause and play is forbidden; a rejected body is not a stale revision.
      fetcher.mockImplementationOnce(async () =>
        Response.json({ detail: "review action is not granted" }, { status: 403 }),
      );
      await expect(update()).rejects.toBeInstanceOf(VoiceReviewForbiddenError);
      fetcher.mockImplementationOnce(async () =>
        Response.json({ detail: "settings update rejected" }, { status: 422 }),
      );
      await expect(update()).rejects.toBeInstanceOf(VoiceReviewUnavailableError);
      // Out-of-range values are refused before any request.
      const calls = fetcher.mock.calls.length;
      await expect(
        bridge.updateHoldSettings(principal, { hold_seconds: 31, expected_revision: 3 }),
      ).rejects.toThrow();
      expect(fetcher.mock.calls.length).toBe(calls);
    }));
});

describe("voice review server bridge", () => {
  it("accepts broker configuration without enrollment and ignores stale allowlist variables", () => {
    const env = {
      T3CODE_VOICE_REVIEW_BROKER_URL: "http://127.0.0.1:7000",
      T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE: "/fixture/token",
      T3CODE_VOICE_REVIEW_SOURCE_ID: "microphone",
    };
    const expected = {
      broker_url: "http://127.0.0.1:7000",
      reviewer_token_file: "/fixture/token",
      source_id: "microphone",
    };
    expect(voiceReviewConfigFromEnv(env)).toEqual(expected);
    for (const legacy of [
      "",
      "[]",
      "not-json",
      '["*"]',
      '["old-session"]',
      '[{"subject":"cloud-connect","proof_key_thumbprint":"old-key"}]',
    ]) {
      expect(
        voiceReviewConfigFromEnv({
          ...env,
          T3CODE_VOICE_REVIEW_ALLOWED_SESSION_IDS: legacy,
          T3CODE_VOICE_REVIEW_ALLOWED_DPOP_IDENTITIES: legacy,
        }),
      ).toEqual(expected);
    }
    expect(voiceReviewConfigFromEnv({})).toBeNull();
    for (const url of [
      "http://remote.test",
      "http://localhost",
      "https://user:pass@remote.test",
      "https://remote.test/path",
      "https://remote.test/?url=other",
    ]) {
      expect(voiceReviewConfigFromEnv({ ...env, T3CODE_VOICE_REVIEW_BROKER_URL: url })).toBeNull();
    }
    for (const file of ["", "relative-token"]) {
      expect(
        voiceReviewConfigFromEnv({ ...env, T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE: file }),
      ).toBeNull();
    }
    for (const source of ["", " source", "*", "x".repeat(257)]) {
      expect(
        voiceReviewConfigFromEnv({ ...env, T3CODE_VOICE_REVIEW_SOURCE_ID: source }),
      ).toBeNull();
    }
  });
  it("accepts scoped cookie bearer and DPoP principals across sessions and proof keys", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async (_url, init) =>
        Response.json(
          init?.method === "POST"
            ? { draft: { ...draft, state: "paused", revision: 2 }, edit_handle: null }
            : draft,
        ),
      );
      const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher);
      for (const method of [
        "browser-session-cookie",
        "bearer-access-token",
        "dpop-access-token",
      ] as const) {
        for (const session of ["before-renewal", "after-renewal"]) {
          for (const proofKeyThumbprint of ["first-key", "another-key"]) {
            const device = {
              ...principal,
              method,
              subject: "cloud-connect",
              sessionId: AuthSessionId.make(session),
              proofKeyThumbprint,
            };
            await expect(bridge.get(device, "capture")).resolves.toEqual(draft);
            await expect(
              bridge.mutate(device, "capture", "pause", { expected_revision: 1 }),
            ).resolves.toEqual({
              draft: { ...draft, state: "paused", revision: 2 },
              edit_handle: null,
            });
          }
        }
      }
      expect(fetcher).toHaveBeenCalledTimes(36);
    }));
  it("checks read and operate scopes before credential access or requests", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const open = vi.spyOn(NodeFSP, "open");
    try {
      await expect(
        makeVoiceReviewBridge(null, fetcher).get(principal, "capture"),
      ).rejects.toBeInstanceOf(VoiceReviewNotConfiguredError);
      const bridge = makeVoiceReviewBridge(config("/not-read"), fetcher);
      await expect(
        bridge.get({ ...principal, scopes: new Set() }, "capture"),
      ).rejects.toBeInstanceOf(VoiceReviewForbiddenError);
      await expect(
        bridge.get({ ...principal, scopes: new Set(["orchestration:operate"]) }, "capture"),
      ).rejects.toBeInstanceOf(VoiceReviewForbiddenError);
      await expect(
        bridge.mutate(
          { ...principal, scopes: new Set(["orchestration:read"]) },
          "capture",
          "pause",
          {
            expected_revision: 1,
          },
        ),
      ).rejects.toBeInstanceOf(VoiceReviewForbiddenError);
      expect(open).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });
  it("keeps credentials server-only, filters fixed source, and blocks a foreign draft before mutation", async () =>
    withFixture(async (tokenFile) => {
      const calls: string[] = [];
      const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        calls.push(String(url));
        expect(init?.redirect).toBe("error");
        expect(init?.cache).toBe("no-store");
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer fixture-reviewer-token",
        );
        return Response.json(
          String(url).includes("?scope")
            ? {
                server_now: draft.server_now,
                drafts: [draft, { ...draft, id: "foreign", source_id: "other" }],
              }
            : { ...draft, source_id: "other" },
        );
      });
      const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher);
      expect((await bridge.list(principal, "pending", 50)).drafts).toEqual([draft]);
      await expect(
        bridge.mutate(principal, "capture", "send-now", { expected_revision: 1 }),
      ).rejects.toBeInstanceOf(VoiceReviewNotFoundError);
      expect(calls).toHaveLength(2);
      expect(fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    }));
  it("requests pending drafts for the configured source and still filters foreign drafts", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json({
          server_now: draft.server_now,
          drafts: [draft, { ...draft, id: "foreign", source_id: "other" }],
        }),
      );
      const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher);
      expect((await bridge.list(principal, "pending", 50)).drafts).toEqual([draft]);
      expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
        "http://127.0.0.1:7000/v1/prompt-review/drafts?scope=pending&limit=50&source_id=microphone",
      ]);
    }));
  it("rejects nonprivate and symlinked credentials without contacting the broker", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>();
      await NodeFSP.chmod(tokenFile, 0o644);
      await expect(
        makeVoiceReviewBridge(config(tokenFile), fetcher).get(principal, "capture"),
      ).rejects.toBeInstanceOf(VoiceReviewUnavailableError);
      await NodeFSP.chmod(tokenFile, 0o600);
      const link = `${tokenFile}-link`;
      await NodeFSP.symlink(tokenFile, link);
      await expect(
        makeVoiceReviewBridge(config(link), fetcher).get(principal, "capture"),
      ).rejects.toBeInstanceOf(VoiceReviewUnavailableError);
      expect(fetcher).not.toHaveBeenCalled();
    }));
  it("forwards one strict revision mutation and sanitizes broker rejection without retry", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async (_url, init) =>
        init?.method === "GET"
          ? Response.json(draft)
          : new Response("private exception and transcript", { status: 409 }),
      );
      const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher);
      await expect(
        bridge.mutate(principal, "capture", "pause", { expected_revision: 1 }),
      ).rejects.toBeInstanceOf(VoiceReviewConflictError);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher.mock.calls[1]?.[1]?.body).toBe('{"expected_revision":1}');
      for (const status of [401, 403, 500, 302]) {
        const rejected = makeVoiceReviewBridge(
          config(tokenFile),
          async () => new Response("private detail", { status }),
        );
        await expect(rejected.get(principal, "capture")).rejects.toMatchObject({
          _tag: "VoiceReviewUnavailableError",
        });
      }
    }));
  it("an ambiguous mutation has no automatic retry or replacement submission", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
        if (init?.method === "GET") return Response.json(draft);
        throw new Error("connection lost after possible effect: secret transcript");
      });
      await expect(
        makeVoiceReviewBridge(config(tokenFile), fetcher).mutate(principal, "capture", "send-now", {
          expected_revision: 1,
        }),
      ).rejects.toMatchObject({ _tag: "VoiceReviewUnavailableError" });
      expect(fetcher).toHaveBeenCalledTimes(2);
    }));
  it.each([
    { name: "retained", overrides: {}, elapsed: 0, retained: true },
    {
      name: "retained on a leap day with an offset and fractional seconds",
      overrides: {
        server_now: "2028-02-29T01:02:03.123456+01:00",
        expires_at: "2028-02-29T00:02:03.124Z",
      },
      elapsed: 0,
      retained: true,
    },
    { name: "expired", overrides: { expires_at: draft.server_now }, elapsed: 0, retained: false },
    { name: "deleted", overrides: { state: "deleted" }, elapsed: 0, retained: false },
    {
      name: "malformed broker clock",
      overrides: { server_now: "unknown" },
      elapsed: 0,
      retained: false,
    },
    { name: "malformed expiry", overrides: { expires_at: "unknown" }, elapsed: 0, retained: false },
    {
      name: "impossible broker clock",
      overrides: { server_now: impossibleTimestamp },
      elapsed: 0,
      retained: false,
    },
    {
      name: "impossible expiry",
      overrides: { server_now: "2026-02-28T00:00:00Z", expires_at: impossibleTimestamp },
      elapsed: 0,
      retained: false,
    },
    {
      name: "expires during the read",
      overrides: { expires_at: "2026-10-02T00:00:01Z" },
      elapsed: 1000,
      retained: false,
    },
  ])(
    "projects $name text on draft reads and acknowledgements",
    ({ overrides, elapsed, retained }) =>
      withFixture(async (tokenFile) => {
        let time = 0;
        const current = { ...draft, ...overrides };
        const state = overrides.state === "deleted" ? "deleted" : "paused";
        const fetcher = vi.fn<typeof fetch>(async (url, init) => {
          time += elapsed;
          if (init?.method === "POST") {
            return Response.json({
              draft: {
                ...current,
                state: String(url).endsWith("/send-reviewed") ? "released" : state,
                revision: 2,
                command_id: "command",
              },
              edit_handle: null,
            });
          }
          return Response.json(
            String(url).includes("?scope")
              ? {
                  server_now:
                    overrides.server_now === impossibleTimestamp
                      ? draft.server_now
                      : current.server_now,
                  drafts: [current],
                }
              : current,
          );
        });
        const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher, undefined, () => time);
        const text = retained ? draft.text : null;
        expect((await bridge.get(principal, draft.id)).text).toBe(text);
        expect((await bridge.list(principal, "pending", 50)).drafts).toMatchObject([{ text }]);
        expect(
          (
            await bridge.mutate(principal, draft.id, state === "deleted" ? "delete" : "pause", {
              expected_revision: draft.revision,
            })
          ).draft.text,
        ).toBe(text);
        if (state !== "deleted") {
          expect(
            (
              await bridge.sendReviewed(principal, draft.id, {
                expected_revision: draft.revision,
                workstream_id: null,
              })
            ).draft.text,
          ).toBe(text);
        }
      }),
  );

  it.each([
    { state: "held", revision: 2 },
    { state: "paused", revision: 1 },
  ])("rejects an unmatched pause acknowledgement at revision $revision ($state)", (overrides) =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async (_url, init) =>
        Response.json(
          init?.method === "POST"
            ? { draft: { ...draft, ...overrides }, edit_handle: null }
            : draft,
        ),
      );
      await expect(
        makeVoiceReviewBridge(config(tokenFile), fetcher).mutate(principal, draft.id, "pause", {
          expected_revision: draft.revision,
        }),
      ).rejects.toBeInstanceOf(VoiceReviewUnavailableError);
      expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    }),
  );

  it("rejects oversized response before decoding", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(
        async () => new Response("ignored", { headers: { "content-length": "24000001" } }),
      );
      await expect(
        makeVoiceReviewBridge(config(tokenFile), fetcher).get(principal, "capture"),
      ).rejects.toBeInstanceOf(VoiceReviewUnavailableError);
    }));
});

const compiledDecodeUnknownSync1 = Schema.decodeUnknownSync(ThreadRegistrySnapshot);
const compiledDecodeSync2 = Schema.decodeSync(ThreadRegistryLabelPayload);

describe("voice routing and registry bridge", () => {
  it("retains released command text while redacting deleted, expired, unavailable and foreign text", async () =>
    withFixture(async (tokenFile) => {
      const entry = (state: VoiceReviewDraft["state"], source_id = "microphone") => ({
        draft: { ...draft, state, source_id, text: "draft text", command_id: "command" },
        text: "retained literal command",
        original_source_text: "original transcript",
        text_state: "available",
        text_origin: "retained_command",
        command_id: "command",
        workstream_refs: ["inferred:voice"],
      });
      const bridge = makeVoiceReviewBridge(config(tokenFile), async () =>
        Response.json({
          schema: "voice.recent-prompts/v1",
          server_now: draft.server_now,
          partial: false,
          unavailable: [],
          entries: [
            entry("released"),
            entry("deleted"),
            entry("expired"),
            { ...entry("released"), text_state: "unavailable" },
            entry("released", "foreign"),
          ],
        }),
      );
      const result = await bridge.recent(principal);
      expect(result.entries).toHaveLength(4);
      expect(result.entries[0]?.text).toBe("retained literal command");
      expect(result.entries[0]?.original_source_text).toBe("original transcript");
      for (const item of result.entries.slice(1)) {
        expect(item.text).toBeNull();
        expect(item.original_source_text).toBeNull();
        expect(item.draft.text).toBeNull();
      }
    }));
  it("keeps a personal read outage explicit and accepts additive response fields", async () =>
    withFixture(async (tokenFile) => {
      const snapshot = {
        schema: "voice.registry-read/v1",
        snapshot_revision: 3,
        next_cursor: null,
        partial: false,
        unavailable: [],
        extension: "future",
        threads: [
          {
            thread_key: '["host","environment","thread"]',
            registration: null,
            summary: null,
            activity: null,
            freshness: {},
            associations: [],
          },
        ],
      };
      expect(compiledDecodeUnknownSync1(snapshot).threads).toHaveLength(1);
      const bridge = makeVoiceReviewBridge(config(tokenFile), async () => Response.json(snapshot));
      const result = await bridge.registrySnapshot(principal);
      expect(result.partial).toBe(true);
      expect(result.unavailable).toContain("personal_memberships");
      expect(result.threads[0]?.native_memberships).toEqual([]);
    }));
  it.each([false, true])(
    "composes local personal membership with foreign thread=%s",
    async (includeForeign) =>
      withFixture(async (tokenFile) => {
        const key = '["host","environment","thread"]';
        const foreignKey = '["foreign-host","environment","thread"]';
        const membership = {
          workstream_ref: "native:voice" as const,
          workstream_id: "voice",
          name: "Synthetic Workstream",
          environment_id: "environment",
          thread_id: "thread",
          revision: 7,
        };
        const read = vi.fn(async () => [membership]);
        const fetcher = vi.fn<typeof fetch>(async (url) => {
          expect(String(url)).toContain("/v1/registry/snapshot?");
          return Response.json({
            schema: "voice.registry-read/v1",
            snapshot_revision: 1,
            next_cursor: null,
            partial: false,
            unavailable: [],
            threads: (includeForeign ? [key, foreignKey] : [key]).map((thread_key) => ({
              thread_key,
              registration: null,
              summary: null,
              activity: null,
              freshness: {},
              associations: [
                {
                  subject: `thread:${thread_key}`,
                  workstream_ref: "inferred:voice",
                  state: "active",
                  revision: 1,
                  origin: "owner",
                  job_id: null,
                },
              ],
            })),
          });
        });
        const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher, {
          identities: () =>
            new Map([[key, { source_instance_id: "environment", native_thread_id: "thread" }]]),
          read,
        });
        const result = await bridge.registrySnapshot(principal);
        expect(read).toHaveBeenCalledWith(principal, [
          { source_instance_id: "environment", native_thread_id: "thread" },
        ]);
        expect(result.threads[0]?.native_memberships).toEqual([]);
        expect(result.threads[0]?.personal_memberships).toEqual([membership]);
        expect(result.threads[0]?.associations[0]?.workstream_ref).toBe("inferred:voice");
        if (includeForeign) {
          expect(result.threads[1]?.native_memberships).toEqual([]);
          expect(result.threads[1]?.personal_memberships).toEqual([]);
        }
        expect(result.partial).toBe(includeForeign);
        expect(result.unavailable).toEqual(includeForeign ? ["personal_memberships"] : []);
        expect(fetcher).toHaveBeenCalledTimes(1);
      }),
  );
  it("composes local personal memberships via scoped resolvePage after fetching the snapshot", async () =>
    withFixture(async (tokenFile) => {
      const keyA = '["host","environment","thread-a"]';
      const keyB = '["host","environment","thread-b"]';
      const missingKey = '["host","environment","deleted-thread"]';
      const membershipA = {
        workstream_ref: "native:ws-a" as const,
        workstream_id: "ws-a",
        name: "Workstream A",
        environment_id: "environment",
        thread_id: "thread-a",
        revision: 3,
      };
      const order: string[] = [];
      const fetcher = vi.fn<typeof fetch>(async (url) => {
        order.push("broker");
        expect(String(url)).toContain("/v1/registry/snapshot?");
        return Response.json({
          schema: "voice.registry-read/v1",
          snapshot_revision: 2,
          next_cursor: null,
          partial: false,
          unavailable: [],
          threads: [keyA, keyB, missingKey].map((thread_key) => ({
            thread_key,
            registration: null,
            summary: null,
            activity: null,
            freshness: {},
            associations: [],
          })),
        });
      });
      const resolvePage = vi.fn(async (_p, threads, limit) => {
        order.push("local");
        expect(threads).toHaveLength(3);
        expect(limit).toBe(25);
        return {
          identities: new Map([
            [keyA, { source_instance_id: "environment", native_thread_id: "thread-a" }],
            [keyB, { source_instance_id: "environment", native_thread_id: "thread-b" }],
          ]),
          memberships: [membershipA],
        };
      });
      const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher, { resolvePage });
      const result = await bridge.registrySnapshot(principal, undefined, 25);
      expect(order).toEqual(["broker", "local"]);
      expect(result.partial).toBe(true);
      expect(result.unavailable).toEqual(["personal_memberships"]);
      expect(result.threads.map((thread) => thread.personal_memberships)).toEqual([
        [membershipA],
        [],
        [],
      ]);
    }));
  it("forwards one CAS/idempotent metadata correction without draft or delivery requests", async () =>
    withFixture(async (tokenFile) => {
      const payload = {
        schema: "voice.association-mutation/v1",
        subject: "prompt:command",
        workstream_ref: "inferred:voice",
        state: "suppressed",
        expected_revision: 2,
        request_id: "correction",
        command_id: "command",
        receipt_id: "receipt",
      } as const;
      const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
        expect(JSON.parse(String(init?.body))).toEqual(payload);
        return Response.json({
          schema: "voice.registry-receipt/v1",
          request_id: "correction",
          revision: 3,
          event_sequence: 4,
          record: { ...payload, revision: 3, origin: "owner", job_id: null },
        });
      });
      await makeVoiceReviewBridge(config(tokenFile), fetcher).correctAssociation(
        principal,
        payload,
      );
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(String(fetcher.mock.calls[0]?.[0])).toBe(
        "http://127.0.0.1:7000/v1/registry/associations?source_id=microphone",
      );
      expect(fetcher.mock.calls[0]?.[1]?.method).toBe("POST");
    }));
  it("scopes the single label correction POST to the configured reviewer source", async () =>
    withFixture(async (tokenFile) => {
      const payload = {
        schema: "voice.association-mutation/v1",
        label_id: "inferred:voice",
        name: "Voice",
        description: "Routing metadata",
        state: "active",
        expected_revision: 0,
        request_id: "label-correction",
      } as const;
      const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
        expect(JSON.parse(String(init?.body))).toEqual(payload);
        return Response.json({
          schema: "voice.registry-receipt/v1",
          request_id: payload.request_id,
          revision: 1,
          event_sequence: 5,
          record: { ...payload, revision: 1, origin: "owner" },
        });
      });
      await makeVoiceReviewBridge(config(tokenFile), fetcher).correctLabel(principal, payload);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(String(fetcher.mock.calls[0]?.[0])).toBe(
        "http://127.0.0.1:7000/v1/registry/labels?source_id=microphone",
      );
      expect(fetcher.mock.calls[0]?.[1]?.method).toBe("POST");
    }));
  it("rejects native inferred corrections and extra fields before transport", async () => {
    const association = {
      schema: "voice.association-mutation/v1",
      subject: "prompt:command",
      workstream_ref: "inferred:voice",
      state: "active",
      expected_revision: 0,
      request_id: "new",
    };
    const decode = Schema.decodeUnknownSync(ThreadRegistryAssociationPayload);
    expect(() => decode({ ...association, workstream_ref: "native:voice" })).toThrow();
    expect(() => decode({ ...association, dispatch: true })).toThrow();
    expect(() => decode({ ...association, expected_revision: "0" })).toThrow();
    expect(() =>
      compiledDecodeSync2({
        schema: "voice.association-mutation/v1",
        label_id: "native:voice",
        name: "name",
        description: "",
        state: "active",
        expected_revision: 0,
        request_id: "new",
      }),
    ).toThrow();
    const fetcher = vi.fn<typeof fetch>();
    await expect(
      makeVoiceReviewBridge(config("/not-read"), fetcher).correctAssociation(principal, {
        ...association,
        workstream_ref: "native:voice",
      } as ThreadRegistryAssociationPayload),
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
});

effectIt.effect("provides broker operations through the injected Effect service", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-review-"))),
      (root) => Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
    );
    const tokenFile = NodePath.join(root, "reviewer-token");
    yield* Effect.promise(() =>
      NodeFSP.writeFile(tokenFile, "fixture-reviewer-token\n", { mode: 0o600 }),
    ).pipe(Effect.uninterruptible);
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(draft));
    const serviceLayer = VoiceReview.layer.pipe(
      Layer.provide(
        Layer.succeed(VoiceReview.VoiceReviewDependencies, {
          config: config(tokenFile),
          fetcher,
        }),
      ),
    );
    const result = yield* Effect.gen(function* () {
      const service = yield* VoiceReview.VoiceReview;
      return yield* service.get(principal, "capture");
    }).pipe(Effect.provide(serviceLayer));
    expect(result).toEqual(draft);
    expect(fetcher).toHaveBeenCalledTimes(1);
  }).pipe(Effect.scoped),
);

describe("voice command queue receipt enrichment", () => {
  const recentEntry = (
    command_id: string | null,
    state: VoiceReviewDraft["state"] = "released",
  ): VoiceReviewRecentEntry => ({
    draft: { ...draft, state, command_id },
    text: "retained transcript",
    original_source_text: null,
    text_state: "available",
    text_origin: "retained_command",
    command_id,
    workstream_refs: [],
  });
  const recent = (entries: ReturnType<typeof recentEntry>[]) => ({
    schema: "voice.recent-prompts/v1",
    server_now: draft.server_now,
    partial: false,
    unavailable: [],
    entries,
  });
  const delivery = {
    id: "delivery",
    queue_request_id: "queue-request",
    payload_hash: "b".repeat(64),
    queue_payload_sha256: "a".repeat(64),
    destination: { backend: "codex", instance: "worker", thread_id: "thread", project_id: null },
    prompt: "private prompt",
    detail: "private detail",
    result: { private: true },
  };
  const command = (id = "command") => ({
    id,
    source_id: "microphone",
    transcript: "private command transcript",
    deliveries: [delivery],
  });
  const inlineLinks = {
    status: "ready",
    reason: null,
    deliveries: [
      {
        delivery_id: delivery.id,
        queue_request_id: delivery.queue_request_id,
        payload_sha256: delivery.queue_payload_sha256,
        destination: delivery.destination,
      },
    ],
    unlinked_delivery_count: 0,
  } as const;
  const inlineEntry = (id = "command"): VoiceReviewRecentEntry => {
    const entry = recentEntry(id);
    return { ...entry, draft: { ...entry.draft, id }, queue_delivery_links: inlineLinks };
  };

  it("projects direct acceptance and failures alongside t3q metadata from the same command", async () =>
    withFixture(async (tokenFile) => {
      const receipt = {
        environmentId: "vps",
        threadId: "dispatcher:fixture",
        commandId: "native-command",
        messageId: "native-message",
        acceptedSequence: 42,
      };
      const failure = { failureCategory: "no_dispatcher_reachable" };
      const entry = recentEntry("command");
      const fetcher = vi.fn<typeof fetch>(async (url) =>
        Response.json(
          String(url).includes("/recent?")
            ? recent([{ ...entry, draft: { ...entry.draft, id: "command" } }])
            : {
                ...command(),
                deliveries: [
                  delivery,
                  {
                    id: "direct",
                    direct_delivery_receipt: { ...receipt, diagnostic: "discarded" },
                  },
                  { id: "failed", direct_delivery_receipt: failure },
                  { id: "invalid", direct_delivery_receipt: { environmentId: "unproved" } },
                ],
              },
        ),
      );
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(result.entries[0]?.direct_delivery_receipts).toEqual([receipt, failure]);
      expect(result.entries[0]?.queue_delivery_links).toEqual({
        ...inlineLinks,
        unlinked_delivery_count: 1,
      });
    }));

  it("reports an unreadable inline receipt as an unknown outcome, never as a success", async () =>
    withFixture(async (tokenFile) => {
      const accepted = {
        environmentId: "vps",
        threadId: "dispatcher:fixture",
        commandId: "native-command",
        messageId: "native-message",
        acceptedSequence: 7,
      };
      const failures = [
        { failureCategory: "dispatcher_needs_setup" },
        { failureCategory: "upload_failed_before_send", commandId: "native-command" },
        { failureCategory: "dispatch_rejected", environmentId: "vps", threadId: "t" },
      ];
      const entry = {
        ...inlineEntry(),
        direct_delivery_receipts: [accepted, ...failures, { failureCategory: "future_category" }],
      };
      const fetcher = vi.fn<typeof fetch>(async () => Response.json(recent([entry as never])));
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(result.entries[0]?.direct_delivery_receipts).toEqual([
        accepted,
        ...failures,
        { failureCategory: "dispatch_outcome_unknown" },
      ]);
      expect(result.entries[0]?.queue_delivery_links).toEqual(inlineLinks);
    }));

  it("withholds inline direct receipts when draft identity or text retention is lost", async () =>
    withFixture(async (tokenFile) => {
      const entry = {
        ...inlineEntry(),
        direct_delivery_receipts: [{ failureCategory: "dispatch_outcome_unknown" }],
      } satisfies VoiceReviewRecentEntry;
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json(
          recent([
            entry,
            { ...entry, draft: { ...entry.draft, id: "foreign" } },
            { ...entry, text_state: "expired" },
          ]),
        ),
      );
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(result.entries.map((item) => item.direct_delivery_receipts)).toEqual([
        entry.direct_delivery_receipts,
        undefined,
        undefined,
      ]);
      expect(fetcher).toHaveBeenCalledTimes(1);
    }));

  it("retains reviewer-scoped inline queue links and text with only the recent request", async () =>
    withFixture(async (tokenFile) => {
      const entry = inlineEntry();
      const foreign = { ...entry, draft: { ...entry.draft, source_id: "foreign" } };
      const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        expect(url).toBe(
          "http://127.0.0.1:7000/v1/prompt-review/recent?source_id=microphone&limit=50",
        );
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer fixture-reviewer-token",
        );
        return Response.json(recent([foreign, entry]));
      });

      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(result.entries).toEqual([{ ...entry, queue_delivery_omission: "none" }]);
    }));

  it("keeps present results authoritative without sharing links with legacy entries", async () =>
    withFixture(async (tokenFile) => {
      const ready = inlineEntry("ready");
      const unavailable = (
        ["forbidden", "invalid_receipt", "limit", "source_unavailable"] as const
      ).map((reason): VoiceReviewRecentEntry => ({
        ...inlineEntry(reason),
        queue_delivery_links: { status: "unavailable", reason, deliveries: [] },
      }));
      const empty = { ...inlineEntry("empty"), queue_delivery_links: null };
      const legacy = recentEntry("legacy");
      const foreign = {
        ...legacy,
        draft: { ...legacy.draft, source_id: "foreign" },
        queue_delivery_links: null,
      };
      const modern = [ready, ...unavailable, empty];
      const duplicates = modern.map((entry) => recentEntry(entry.command_id));
      const fetcher = vi.fn<typeof fetch>(async (url) =>
        String(url).includes("/recent?")
          ? Response.json(recent([...duplicates, ...modern, foreign, legacy]))
          : new Response(null, { status: 401 }),
      );

      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher.mock.calls[1]?.[0]).toBe("http://127.0.0.1:7000/v1/commands/legacy");
      const denied = { status: "unavailable", reason: "source_unavailable", deliveries: [] };
      const none = { queue_delivery_omission: "none" };
      expect(result.entries).toEqual([
        ...duplicates.map((entry) => ({ ...entry, ...none, queue_delivery_links: denied })),
        ...modern.map((entry) => ({ ...entry, ...none })),
        { ...legacy, ...none, queue_delivery_links: denied },
      ]);
    }));

  it("rejects inline ready links unless the released draft binds all command identities", async () =>
    withFixture(async (tokenFile) => {
      const entry = inlineEntry();
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json(
          recent([
            { ...entry, command_id: "different" },
            { ...entry, command_id: null },
            { ...entry, draft: { ...entry.draft, id: "different" } },
            { ...entry, draft: { ...entry.draft, state: "held" } },
          ]),
        ),
      );

      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(result.entries.map((item) => item.queue_delivery_links)).toEqual(
        Array.from({ length: 4 }, () => ({
          status: "unavailable",
          reason: "invalid_receipt",
          deliveries: [],
        })),
      );
    }));

  it("redacts ready links and retained text when the entry is terminal or past retention", async () =>
    withFixture(async (tokenFile) => {
      const entry = { ...inlineEntry(), original_source_text: "original transcript" };
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json(
          recent([
            { ...entry, draft: { ...entry.draft, state: "deleted" } },
            { ...entry, draft: { ...entry.draft, state: "expired" } },
            { ...entry, text_state: "unavailable" },
            { ...entry, draft: { ...entry.draft, expires_at: draft.server_now } },
            { ...entry, draft: { ...entry.draft, expires_at: "unknown" } },
            { ...entry, text: null },
          ]),
        ),
      );

      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(result.entries.map((item) => item.text_state)).toEqual([
        "deleted",
        "expired",
        "unavailable",
        "expired",
        "unavailable",
        "unavailable",
      ]);
      for (const item of result.entries) {
        expect(item).toMatchObject({
          text: null,
          original_source_text: null,
          text_origin: null,
          draft: { text: null },
          queue_delivery_links: null,
        });
      }
    }));

  it("withdraws retained text when the broker clock is unusable or enrichment outlasts retention", async () =>
    withFixture(async (tokenFile) => {
      let time = 0;
      const nearExpiry = inlineEntry();
      const entry = {
        ...nearExpiry,
        queue_delivery_links: undefined,
        draft: { ...nearExpiry.draft, expires_at: "2026-10-02T00:00:01Z" },
        original_source_text: "original transcript",
      };
      const fetcher = vi.fn<typeof fetch>(async (url) => {
        if (String(url).includes("/recent?")) return Response.json(recent([entry]));
        time += 1000;
        return new Response(null, { status: 404 });
      });
      const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher, undefined, () => time);
      await expect(bridge.recent(principal)).resolves.toMatchObject({
        entries: [
          {
            text: null,
            text_state: "expired",
            original_source_text: null,
            text_origin: null,
            draft: { text: null },
            queue_delivery_omission: "text_retention",
          },
        ],
      });
      fetcher.mockResolvedValueOnce(Response.json({ ...recent([entry]), server_now: "unknown" }));
      await expect(bridge.recent(principal)).resolves.toMatchObject({
        entries: [{ text: null, text_state: "unavailable", original_source_text: null }],
      });
      expect(fetcher).toHaveBeenCalledTimes(3);
    }));

  it.each([
    ["list clock", impossibleTimestamp, draft.server_now, draft.expires_at],
    ["draft clock", draft.server_now, impossibleTimestamp, draft.expires_at],
    ["expiry", "2026-02-28T00:00:00Z", "2026-02-28T00:00:00Z", impossibleTimestamp],
  ])("redacts recent text with an impossible %s", (_field, listClock, draftClock, expiresAt) =>
    withFixture(async (tokenFile) => {
      const entry = inlineEntry();
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          ...recent([
            {
              ...entry,
              original_source_text: "original transcript",
              draft: { ...entry.draft, server_now: draftClock, expires_at: expiresAt },
            },
          ]),
          server_now: listClock,
        }),
      );
      await expect(
        makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal),
      ).resolves.toMatchObject({
        entries: [
          {
            text: null,
            text_state: "unavailable",
            original_source_text: null,
            text_origin: null,
            draft: { text: null },
            queue_delivery_omission: "text_retention",
          },
        ],
      });
      expect(fetcher).toHaveBeenCalledOnce();
    }),
  );

  it("degrades malformed inline receipt evidence to invalid_receipt without a legacy read", async () =>
    withFixture(async (tokenFile) => {
      const entry = inlineEntry();
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json(
          recent([
            {
              ...entry,
              queue_delivery_links: {
                ...inlineLinks,
                deliveries: [{ ...inlineLinks.deliveries[0], payload_sha256: "invalid" }],
              },
            },
          ]),
        ),
      );

      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(result.entries.map((item) => item.queue_delivery_links)).toEqual([
        { status: "unavailable", reason: "invalid_receipt", deliveries: [] },
      ]);
      expect(fetcher).toHaveBeenCalledTimes(1);
    }));

  it("deduplicates lookups, projects only explicit queue metadata and skips terminal entries", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        expect(init?.method).toBe("GET");
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer fixture-reviewer-token",
        );
        return Response.json(
          String(url).includes("/recent?")
            ? recent([
                recentEntry("command"),
                recentEntry("command"),
                recentEntry(null),
                recentEntry("deleted-command", "deleted"),
                recentEntry("expired-command", "expired"),
              ])
            : {
                ...command(),
                deliveries: [delivery, { ...delivery, id: "nonqueue", queue_request_id: null }],
              },
        );
      });
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher.mock.calls[1]?.[0]).toBe("http://127.0.0.1:7000/v1/commands/command");
      expect(result.entries[0]?.queue_delivery_links).toEqual({
        status: "ready",
        reason: null,
        unlinked_delivery_count: 1,
        deliveries: [
          {
            delivery_id: "delivery",
            queue_request_id: "queue-request",
            payload_sha256: "a".repeat(64),
            destination: delivery.destination,
          },
        ],
      });
      expect(result.entries[1]?.queue_delivery_links).toEqual(
        result.entries[0]?.queue_delivery_links,
      );
      expect(result.entries[2]?.queue_delivery_links).toBeNull();
      expect(result.entries[3]?.text).toBeNull();
      expect(result.entries[4]?.text).toBeNull();
      expect(JSON.stringify(result)).not.toContain("private");
    }));
  it("uses only the submitted queue digest and counts missing legacy digests as unlinked", async () =>
    withFixture(async (tokenFile) => {
      const { queue_payload_sha256: _digest, ...legacy } = delivery;
      const fetcher = vi.fn<typeof fetch>(async (url) =>
        Response.json(
          String(url).includes("/recent?")
            ? recent([recentEntry("command")])
            : {
                ...command(),
                deliveries: [
                  delivery,
                  { ...legacy, id: "legacy", payload_hash: delivery.queue_payload_sha256 },
                  { ...delivery, id: "missing", queue_payload_sha256: null },
                ],
              },
        ),
      );
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(result.entries[0]?.text).toBe("retained transcript");
      expect(result.entries[0]?.queue_delivery_links).toEqual({
        status: "ready",
        reason: null,
        unlinked_delivery_count: 2,
        deliveries: [
          {
            delivery_id: delivery.id,
            queue_request_id: delivery.queue_request_id,
            payload_sha256: delivery.queue_payload_sha256,
            destination: delivery.destination,
          },
        ],
      });
      expect(delivery.payload_hash).not.toBe(delivery.queue_payload_sha256);
    }));
  it("counts prepared and failed siblings without queue IDs while preserving explicit links", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async (url) =>
        Response.json(
          String(url).includes("/recent?")
            ? recent([recentEntry("command")])
            : {
                ...command(),
                deliveries: [
                  { ...delivery, status: "accepted" },
                  { ...delivery, id: "prepared", queue_request_id: null, status: "PREPARED" },
                  { ...delivery, id: "failed", queue_request_id: null, status: "FAILED" },
                ],
              },
        ),
      );
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(result.entries[0]?.queue_delivery_links).toEqual({
        status: "ready",
        reason: null,
        unlinked_delivery_count: 2,
        deliveries: [
          {
            delivery_id: "delivery",
            queue_request_id: "queue-request",
            payload_sha256: "a".repeat(64),
            destination: delivery.destination,
          },
        ],
      });
      expect(result.entries[0]?.text).toBe("retained transcript");
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(result)).not.toMatch(/private|PREPARED|FAILED/);
    }));
  it("preserves recent text and exposes source denial, invalid identity and malformed receipts", async () =>
    withFixture(async (tokenFile) => {
      const variants: readonly [() => Response, string][] = [
        [() => new Response("private", { status: 403 }), "forbidden"],
        [() => new Response("private", { status: 500 }), "source_unavailable"],
        [() => Response.json({ ...command(), source_id: "other" }), "invalid_receipt"],
        [() => Response.json(command("other")), "invalid_receipt"],
        [
          () =>
            Response.json({
              ...command(),
              deliveries: [{ ...delivery, queue_payload_sha256: "wrong" }],
            }),
          "invalid_receipt",
        ],
        [
          () =>
            Response.json({
              ...command(),
              deliveries: [{ ...delivery, queue_request_id: undefined }],
            }),
          "invalid_receipt",
        ],
        [() => new Response("not json"), "invalid_receipt"],
        [
          () =>
            Response.json({
              ...command(),
              deliveries: Array.from({ length: 201 }, () => ({ ...delivery })),
            }),
          "limit",
        ],
      ];
      for (const [response, reason] of variants) {
        const fetcher = vi.fn<typeof fetch>(async (url) =>
          String(url).includes("/recent?")
            ? Response.json(recent([recentEntry("command")]))
            : response(),
        );
        const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
        expect(result.entries[0]?.text).toBe("retained transcript");
        expect(result.entries[0]?.queue_delivery_links).toEqual({
          status: "unavailable",
          reason,
          deliveries: [],
        });
        expect(fetcher).toHaveBeenCalledTimes(2);
      }
    }));
  it("bounds distinct command lookups and concurrency while preserving every recent entry", async () =>
    withFixture(async (tokenFile) => {
      let active = 0;
      let peak = 0;
      let calls = 0;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fetcher: typeof fetch = async (url) => {
        if (String(url).includes("/recent?"))
          return Response.json(
            recent(Array.from({ length: 55 }, (_, i) => recentEntry(`command-${i}`))),
          );
        active++;
        calls++;
        peak = Math.max(peak, active);
        if (calls === 4) release();
        await gate;
        active--;
        return Response.json(command(String(url).split("/").at(-1)));
      };
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal, 100);
      expect(calls).toBe(50);
      expect(peak).toBe(4);
      expect(result.entries).toHaveLength(55);
      expect(
        result.entries
          .slice(0, 50)
          .every((entry) => entry.queue_delivery_links?.status === "ready"),
      ).toBe(true);
      expect(
        result.entries.slice(50).every((entry) => entry.queue_delivery_links?.reason === "limit"),
      ).toBe(true);
    }));
  it("reads and verifies the reviewer token file once across recent and receipt lookups", async () =>
    withFixture(async (tokenFile) => {
      const open = vi.spyOn(NodeFSP, "open");
      open.mockClear();
      try {
        const fetcher = vi.fn<typeof fetch>(async (url) =>
          String(url).includes("/recent?")
            ? Response.json(
                recent(Array.from({ length: 5 }, (_, i) => recentEntry(`command-${i}`))),
              )
            : Response.json(command(String(url).split("/").at(-1))),
        );
        const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
        expect(fetcher).toHaveBeenCalledTimes(6);
        expect(open).toHaveBeenCalledTimes(1);
        expect(result.entries).toHaveLength(5);
        expect(
          result.entries.every((entry) => entry.queue_delivery_links?.status === "ready"),
        ).toBe(true);
      } finally {
        open.mockRestore();
      }
    }));
  it("gives receipt lookups their own budget after a slow recent read", async () =>
    withFixture(async (tokenFile) => {
      let time = 0;
      const fetcher = vi.fn<typeof fetch>(async (url) => {
        if (String(url).includes("/recent?")) {
          time = 9_950;
          return Response.json(recent([recentEntry("command")]));
        }
        // The lookup itself takes a second, past the old shared 10 s deadline.
        time += 1_000;
        return Response.json(command());
      });
      const result = await makeVoiceReviewBridge(
        config(tokenFile),
        fetcher,
        undefined,
        () => time,
      ).recent(principal);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(result.entries[0]?.queue_delivery_links?.status).toBe("ready");
      expect(result.entries[0]?.text).toBe("retained transcript");
    }));
  const hangingLookups = (recentReadMs: number, time: { value: number }) => {
    const signals: AbortSignal[] = [];
    let started: () => void = () => undefined;
    const lookupStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const fetcher: typeof fetch = async (url, init) => {
      if (String(url).includes("/recent?")) {
        time.value = recentReadMs;
        return Response.json(recent([recentEntry("command")]));
      }
      if (init?.signal) signals.push(init.signal);
      started();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("deadline")), {
          once: true,
        });
      });
    };
    return { fetcher, signals, lookupStarted };
  };
  it("reports a timed-out lookup as source_unavailable", async () =>
    withFixture(async (tokenFile) => {
      vi.useFakeTimers();
      try {
        const time = { value: 0 };
        const { fetcher, signals, lookupStarted } = hangingLookups(0, time);
        const result = makeVoiceReviewBridge(
          config(tokenFile),
          fetcher,
          undefined,
          () => time.value,
        ).recent(principal);
        await lookupStarted;
        await vi.advanceTimersByTimeAsync(4_000);
        const [entry] = (await result).entries;
        expect(entry?.queue_delivery_links).toEqual({
          status: "unavailable",
          reason: "source_unavailable",
          deliveries: [],
        });
        expect(entry?.text).toBe("retained transcript");
        expect(signals.every((signal) => signal.aborted)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    }));
  it("finishes a recent read within 13 s when lookups never answer", async () =>
    withFixture(async (tokenFile) => {
      vi.useFakeTimers();
      try {
        const time = { value: 0 };
        const { fetcher, lookupStarted } = hangingLookups(10_000, time);
        let settled = false;
        const result = makeVoiceReviewBridge(
          config(tokenFile),
          fetcher,
          undefined,
          () => time.value,
        )
          .recent(principal)
          .finally(() => {
            settled = true;
          });
        await lookupStarted;
        await vi.advanceTimersByTimeAsync(2_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect((await result).entries[0]?.queue_delivery_links?.reason).toBe("source_unavailable");
      } finally {
        vi.useRealTimers();
      }
    }));
});

describe("voice review responses across broker versions", () => {
  const draftUrl = "http://127.0.0.1:7000/v1/prompt-review/drafts/capture";
  const entry = (overrides: Record<string, unknown> = {}) => ({
    draft: { ...draft, state: "released", command_id: "capture" },
    text: "retained transcript",
    original_source_text: null,
    text_state: "available",
    text_origin: "draft",
    command_id: "capture",
    workstream_refs: [],
    ...overrides,
  });
  const recent = (entries: unknown[]) => ({
    schema: "voice.recent-prompts/v1",
    server_now: draft.server_now,
    partial: false,
    unavailable: [],
    entries,
  });
  const readyLinks = {
    status: "ready",
    reason: null,
    deliveries: [
      {
        delivery_id: "delivery",
        queue_request_id: "queue-request",
        payload_sha256: "a".repeat(64),
        destination: { backend: "codex", instance: "worker", thread_id: null, project_id: null },
      },
    ],
    unlinked_delivery_count: 0,
  };
  const encodeRecent = Schema.encodeUnknownSync(VoiceReviewRecentList);

  it("decodes an unknown broker reason as absent instead of failing the draft", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json({ ...draft, reason: "rate_limited", routing_state: "superseded" }),
      );
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).get(
        principal,
        "capture",
      );
      expect(result.reason).toBeNull();
      expect("routing_state" in result).toBe(false);
    }));

  it("drops only a pending draft with an unknown state and counts it", async () =>
    withFixture(async (tokenFile) => {
      const second = { ...draft, id: "second" };
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json({
          server_now: draft.server_now,
          drafts: [draft, { ...draft, id: "archived", state: "archived" }, second],
        }),
      );
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).list(
        principal,
        "pending",
        50,
      );
      expect(result).toEqual({
        server_now: draft.server_now,
        drafts: [draft, second],
        omitted_draft_count: 1,
      });
    }));

  it("reports zero omitted drafts when every draft is readable", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json({ server_now: draft.server_now, drafts: [draft] }),
      );
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).list(
        principal,
        "pending",
        50,
      );
      expect(result.omitted_draft_count).toBe(0);
    }));

  it("drops one malformed recent entry and marks the list partial", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json(
          recent([
            entry({ command_id: null, draft: { ...draft, id: "first" } }),
            entry({ text: " \n " }),
            entry({ command_id: null, draft: { ...draft, id: "third", state: "archived" } }),
            entry({ command_id: null, draft: { ...draft, id: "fourth" } }),
          ]),
        ),
      );
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(result.partial).toBe(true);
      expect(result.unavailable).toEqual(["entries"]);
      expect(result.entries.map((item) => item.draft.id)).toEqual(["first", "fourth"]);
      expect(() => encodeRecent(result)).not.toThrow();
    }));

  it("keeps a readable recent list complete", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json(recent([entry({ command_id: null, draft })])),
      );
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(result.partial).toBe(false);
      expect(result.unavailable).toEqual([]);
    }));

  it("strips extra broker keys from links without letting them reach the client", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json(
          recent([
            entry({
              queue_delivery_links: {
                ...readyLinks,
                detail: "private link detail",
                deliveries: readyLinks.deliveries.map((delivery) => ({
                  ...delivery,
                  prompt: "private delivery prompt",
                  destination: { ...delivery.destination, secret: "private destination" },
                })),
              },
            }),
          ]),
        ),
      );
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(result.entries[0]?.queue_delivery_links).toEqual(readyLinks);
      expect(JSON.stringify(encodeRecent(result))).not.toContain("private");
    }));

  it("strips extra broker keys from send options and the reviewed-send result", async () =>
    withFixture(async (tokenFile) => {
      const options = {
        schema: "voice.reviewed-send/v1",
        workstream_ids: [],
        can_send_without_workstream: true,
      };
      const released = { ...draft, state: "released", revision: 2, command_id: "command" };
      const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        if (url === draftUrl) return Response.json(draft);
        if (url === `${draftUrl}/send-options`)
          return Response.json({ ...options, policy: "private option" });
        expect(init?.method).toBe("POST");
        return Response.json({ draft: released, edit_handle: null, receipt: "private receipt" });
      });
      const bridge = makeVoiceReviewBridge(config(tokenFile), fetcher);
      const sendOptions = await bridge.sendOptions(principal, "capture");
      expect(sendOptions).toEqual(options);
      const sent = await bridge.sendReviewed(principal, "capture", {
        expected_revision: 1,
        workstream_id: null,
      });
      expect(sent).toEqual({ draft: released, edit_handle: null });
      expect(JSON.stringify([sendOptions, sent])).not.toContain("private");
    }));

  it("reports why queue delivery links are withheld without changing retention", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json(
          recent([
            // Ready inline links hidden with unavailable text.
            entry({ text_state: "unavailable", queue_delivery_links: readyLinks }),
            // No command.
            entry({ command_id: null, draft: { ...draft, id: "uncommanded" } }),
            // Older broker without inline links, text unavailable.
            entry({
              text_state: "unavailable",
              draft: { ...draft, id: "legacy", state: "released", command_id: "capture" },
            }),
          ]),
        ),
      );
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(
        result.entries.map((item) => [item.queue_delivery_links, item.queue_delivery_omission]),
      ).toEqual([
        [null, "text_retention"],
        [null, "no_command"],
        [{ status: "unavailable", reason: "source_unavailable", deliveries: [] }, "text_retention"],
      ]);
      expect(() => encodeRecent(result)).not.toThrow();
    }));

  it("never forwards a broker omission value, including the decode-only fallback", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json(
          recent([
            entry({
              command_id: null,
              draft,
              queue_delivery_omission: "policy",
            }),
          ]),
        ),
      );
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      expect(result.entries[0]?.queue_delivery_omission).toBe("no_command");
    }));

  it("drops a broker omission before projection, so it never reaches encode as unknown", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json(
          recent([
            entry({ queue_delivery_omission: "brand_new", queue_delivery_links: readyLinks }),
            entry({ queue_delivery_omission: "brand_new", queue_delivery_links: null }),
          ]),
        ),
      );
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).recent(principal);
      const omissions = result.entries.map((item) => item.queue_delivery_omission);
      expect(omissions).toEqual(["none", "none"]);
      expect(omissions).not.toContain("unknown");
      expect(JSON.stringify(encodeRecent(result))).not.toContain("brand_new");
    }));

  it("returns diagnostics with the draft revision the server read", async () =>
    withFixture(async (tokenFile) => {
      const current = { ...draft, revision: 4 };
      const fetcher = vi.fn<typeof fetch>(async (url) =>
        url === draftUrl
          ? Response.json(current)
          : Response.json({
              schema: "voice.routing-diagnostics/v1",
              draft_id: "capture",
              source_id: "microphone",
              draft_revision: 3,
              routing_state: "proposed",
              jobs: [],
              unavailable: [],
            }),
      );
      const result = await makeVoiceReviewBridge(config(tokenFile), fetcher).diagnostics(
        principal,
        "capture",
      );
      expect(result).toMatchObject({ draft_revision: 3, current_draft_revision: 4 });
    }));

  const diagnosticsJob = (overrides: Record<string, unknown> = {}) => ({
    job_id: "job-1",
    state: "completed",
    input_digest: "sha256:digest",
    manifest: { attempt: 1, retried: false, deadline: null, model: "fixture-model" },
    requested_model: "fixture-model",
    observed_model: "fixture-model",
    requested_effort: null,
    observed_effort: null,
    validation_outcome: "accepted",
    void_reason: null,
    usage: { input_tokens: 12, output_tokens: 3 },
    ...overrides,
  });
  const diagnosticsBody = (jobs: unknown[], unavailable: string[] = []) => ({
    schema: "voice.routing-diagnostics/v1",
    draft_id: "capture",
    source_id: "microphone",
    draft_revision: 1,
    routing_state: "proposed",
    jobs,
    unavailable,
  });
  const readDiagnostics = (tokenFile: string, current: unknown, body: unknown) =>
    makeVoiceReviewBridge(config(tokenFile), async (url) =>
      url === draftUrl ? Response.json(current) : Response.json(body),
    ).diagnostics(principal, "capture");
  const sentinel = "SENTINEL private prompt excerpt";

  it("withholds diagnostics manifest text and digest after text retention ends", async () =>
    withFixture(async (tokenFile) => {
      const job = diagnosticsJob({ manifest: { attempt: 1, excerpt: sentinel, model: sentinel } });
      for (const current of [
        { ...draft, state: "expired" },
        { ...draft, state: "deleted" },
        { ...draft, server_now: draft.expires_at },
        { ...draft, server_now: "unknown" },
        { ...draft, expires_at: "unknown" },
        { ...draft, server_now: impossibleTimestamp },
        { ...draft, server_now: "2026-02-28T00:00:00Z", expires_at: impossibleTimestamp },
      ]) {
        const result = await readDiagnostics(tokenFile, current, diagnosticsBody([job]));
        expect(JSON.stringify(result)).not.toContain(sentinel);
        expect(JSON.stringify(result)).not.toContain("sha256:digest");
        expect(result.jobs[0]).toMatchObject({ manifest: {}, input_digest: "" });
        expect(result.unavailable).toContain("manifest");
      }
    }));

  it("withdraws the manifest when retention ends during the diagnostics read", async () =>
    withFixture(async (tokenFile) => {
      let time = 0;
      const bridge = makeVoiceReviewBridge(
        config(tokenFile),
        async (url) => {
          if (url === draftUrl)
            return Response.json({ ...draft, expires_at: "2026-10-02T00:00:01Z" });
          time += 1000;
          return Response.json(diagnosticsBody([diagnosticsJob()]));
        },
        undefined,
        () => time,
      );
      await expect(bridge.diagnostics(principal, draft.id)).resolves.toMatchObject({
        jobs: [{ manifest: {}, input_digest: "", usage: { input_tokens: 12 } }],
        unavailable: ["manifest"],
      });
    }));

  it("projects manifest and usage to scalar fields inside retention", async () =>
    withFixture(async (tokenFile) => {
      const result = await readDiagnostics(
        tokenFile,
        draft,
        diagnosticsBody([
          diagnosticsJob({
            manifest: {
              attempt: 1,
              retried: false,
              deadline: null,
              model: "fixture-model",
              excerpt: sentinel,
              nested: { text: sentinel },
              list: [sentinel],
              language: "x".repeat(257),
              count: "3",
            },
            usage: { input_tokens: 12, label: sentinel, nested: { tokens: 1 } },
          }),
        ]),
      );
      expect(JSON.stringify(result)).not.toContain(sentinel);
      expect(result.jobs[0]?.manifest).toEqual({
        attempt: 1,
        retried: false,
        deadline: null,
        model: "fixture-model",
      });
      expect(result.jobs[0]?.usage).toEqual({ input_tokens: 12 });
      expect(result.jobs[0]?.input_digest).toBe("sha256:digest");
      expect(result.unavailable).toEqual(["manifest_detail", "usage_detail"]);
    }));

  it("caps diagnostics jobs at 50 and reports the truncation", async () =>
    withFixture(async (tokenFile) => {
      const jobs = Array.from({ length: 60 }, (_, i) => diagnosticsJob({ job_id: `job-${i}` }));
      const result = await readDiagnostics(tokenFile, draft, diagnosticsBody(jobs));
      expect(result.jobs).toHaveLength(50);
      expect(result.jobs.at(-1)?.job_id).toBe("job-49");
      expect(result.unavailable).toEqual(["jobs"]);

      const mixed = await readDiagnostics(
        tokenFile,
        draft,
        diagnosticsBody([diagnosticsJob(), { job_id: 7 }], ["jobs"]),
      );
      expect(mixed.jobs.map((job) => job.job_id)).toEqual(["job-1"]);
      expect(mixed.unavailable).toEqual(["jobs"]);
    }));

  it("leaves a scalar-only diagnostics body unchanged", async () =>
    withFixture(async (tokenFile) => {
      const body = diagnosticsBody([diagnosticsJob(), diagnosticsJob({ job_id: "job-2" })]);
      const result = await readDiagnostics(tokenFile, draft, body);
      expect(result).toEqual({ ...body, current_draft_revision: 1 });
    }));

  it("refuses a diagnostics body over 2 MB", async () =>
    withFixture(async (tokenFile) => {
      const body = diagnosticsBody([diagnosticsJob({ state: "x".repeat(2_000_001) })]);
      await expect(readDiagnostics(tokenFile, draft, body)).rejects.toBeInstanceOf(
        VoiceReviewUnavailableError,
      );
    }));

  it("treats a diagnostics route missing on an older broker as unavailable", async () =>
    withFixture(async (tokenFile) => {
      const fetcher = vi.fn<typeof fetch>(async (url) =>
        url === draftUrl
          ? Response.json(draft)
          : Response.json({ detail: "Not Found" }, { status: 404 }),
      );
      await expect(
        makeVoiceReviewBridge(config(tokenFile), fetcher).diagnostics(principal, "capture"),
      ).rejects.toBeInstanceOf(VoiceReviewUnavailableError);
    }));

  it("maps a rejected read to unavailable rather than a draft conflict", async () =>
    withFixture(async (tokenFile) => {
      for (const status of [400, 422]) {
        const bridge = makeVoiceReviewBridge(
          config(tokenFile),
          async () => new Response("private detail", { status }),
        );
        await expect(bridge.get(principal, "capture")).rejects.toBeInstanceOf(
          VoiceReviewUnavailableError,
        );
        await expect(bridge.recent(principal)).rejects.toBeInstanceOf(VoiceReviewUnavailableError);
      }
      const conflicted = makeVoiceReviewBridge(config(tokenFile), async (_url, init) =>
        init?.method === "GET"
          ? Response.json(draft)
          : new Response("private detail", { status: 422 }),
      );
      await expect(
        conflicted.mutate(principal, "capture", "pause", { expected_revision: 1 }),
      ).rejects.toBeInstanceOf(VoiceReviewConflictError);
    }));
});
