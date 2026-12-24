import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyOrchestratorPreamble,
  orchestratorRequest,
  readOrchestratorAnswerReply,
  readOrchestratorRequest,
  recoverOrchestratorAnswerReply,
  recoverOrchestratorDraft,
} from "./draft";

const prefix =
  "Handle the following owner request as the Jones Code Orchestrator. \nJones mobile routing request v1: original-id\n";
const ownerText = "Explain what changed.\n\nKeep the links.";
const verified = { version: 1, revision: "abcdef0123456789abcdef0123456789abcdef01" } as const;

describe("mobile dispatcher envelope", () => {
  it("uses a shorter revision-pinned pointer when the guidance is verified", () => {
    const compact = orchestratorRequest(ownerText, "original-id", verified);
    const fallback = orchestratorRequest(ownerText, "original-id");
    expect(compact).toContain(
      `docs/design/mobile-dispatcher.md at verified revision ${verified.revision}`,
    );
    expect(compact).toContain("dispatcher guidance v1");
    expect(compact).toContain("hold dispatch");
    expect(compact.length).toBeLessThan(fallback.length / 2);
  });

  it("keeps self-contained routing and reconciliation when verification is absent or invalid", () => {
    const fallback = orchestratorRequest(ownerText, "original-id");
    expect(orchestratorRequest(ownerText, "original-id", { ...verified, revision: "main" })).toBe(
      fallback,
    );
    expect(fallback).not.toContain("docs/design/mobile-dispatcher.md");
    expect(fallback).toContain("dispatcher environment ID, thread ID, and owner message ID");
    expect(fallback).toContain("exact verified createdAt as expectedThreadCreatedAt");
    expect(fallback).toContain("when an independent job needs its own visible destination");
    expect(fallback).toContain("reconcile routing under the original request ID");
    expect(fallback).toContain("Use clientRequestId <request-id>:<action>");
    expect(fallback).toContain("[Jones Code message origin: ...]");
    expect(fallback).toContain("specifically from Jarvis");
    expect(fallback).toContain("channel=mobile_ui");
    expect(fallback).toContain("misrecording");
    expect(fallback).toContain("double-check via t3_request_user_response");
  });

  it.each([undefined, verified])("keeps the v1 envelope and answer protocol (%j)", (guidance) => {
    const request = orchestratorRequest(ownerText, "original-id", guidance);
    expect(request).toContain("Use t3_routing_index first");
    expect(request).toContain("at most one targeted t3_thread_read");
    expect(request.startsWith(prefix)).toBe(true);
    expect(request.slice(request.indexOf("\n\n"))).toBe(`\n\n${ownerText}`);
    expect(request).toContain("## Jones mobile answer v1: original-id");
    expect(request).toContain("short lead-in, then use concise Markdown bullet points");
    expect(request).toContain("explicit owner request for an answer");
    expect(request).toContain("route research to an independently owned destination");
    expect(request).toContain("Do not wait for workers or manage campaigns here");
    expect(request).not.toContain("awaitResult: true");
    expect(request).not.toContain("t3_thread_request_fulfill");
    expect(readOrchestratorRequest(request)).toEqual({ id: "original-id", text: ownerText });
    expect(recoverOrchestratorDraft(request)).toBe(ownerText);
  });

  it("reads already-queued envelopes without the answer protocol, including image-only requests", () => {
    const legacy = `${prefix}Verify the destination and permissions with Jones Code thread and Workstream tools.\n\n`;
    expect(classifyOrchestratorPreamble(legacy)).toBe("full");
    expect(readOrchestratorRequest(legacy)).toEqual({ id: "original-id", text: "" });
    expect(recoverOrchestratorDraft(legacy + ownerText)).toBe(ownerText);
    expect(readOrchestratorRequest(`> ${legacy}${ownerText}`)).toBeNull();
  });

  const reply = {
    environmentId: EnvironmentId.make("env"),
    threadId: ThreadId.make("dispatcher"),
    requestId: "previous-answer",
    originTitle: "Dispatcher",
    excerpt: "An excerpt\n\nwith paragraphs.",
  };
  it.each(["full", "short"] as const)(
    "keeps reply metadata and verbatim text in the %s format",
    (preamble) => {
      const request = orchestratorRequest(ownerText, "original-id", undefined, reply, preamble);
      expect(
        request.startsWith(
          `${prefix}Jones mobile answer reply v1: ${JSON.stringify(reply)}\nThe owner is following up`,
        ),
      ).toBe(true);
      expect(request.slice(request.indexOf("\n\n"))).toBe(`\n\n${ownerText}`);
      expect(classifyOrchestratorPreamble(request)).toBe(preamble);
      expect(request).toContain("Use t3_routing_index first");
      expect(request).toContain("at most one targeted t3_thread_read");
      expect(readOrchestratorAnswerReply(request)).toEqual(reply);
      expect(readOrchestratorRequest(request)).toEqual({ id: "original-id", text: ownerText });
      expect(request).toContain("## Jones mobile answer v1: original-id");
      expect(request).toContain("short lead-in, then use concise Markdown bullet points");
      expect(request).toContain("Do not wait for workers or manage campaigns here");
      expect(request).toContain("launch a standalone destination for an independent job");
    },
  );

  it.each(["original-id", "conflicting-id"])(
    "recovers the owner text behind nested envelope %s",
    (innerId) => {
      const inner = orchestratorRequest(ownerText, innerId, undefined, reply, "short");
      const outer = orchestratorRequest(inner, "original-id");
      expect(recoverOrchestratorDraft(outer)).toBe(ownerText);
      expect(readOrchestratorRequest(outer)).toEqual({ id: "original-id", text: ownerText });
      expect(recoverOrchestratorAnswerReply(outer)).toEqual(reply);
    },
  );

  it("leaves quoted markers and incomplete headers in ordinary text", () => {
    const quoted = `Look for "Jones mobile routing request v1: quoted".\n\n> ${prefix}`;
    expect(recoverOrchestratorDraft(quoted)).toBe(quoted);
    expect(recoverOrchestratorDraft(prefix)).toBe(prefix);
    expect(classifyOrchestratorPreamble(quoted)).toBeNull();
    expect(classifyOrchestratorPreamble(prefix)).toBeNull();
  });

  it("preserves multiline formatting when extracting the sent message", () => {
    const text =
      "Review both files.\n\n- First report\n  - Include the failing job\n- Second report";
    const wrapped = orchestratorRequest(text, "multiline");

    expect(readOrchestratorRequest(wrapped)).toEqual({ id: "multiline", text });
  });
});
