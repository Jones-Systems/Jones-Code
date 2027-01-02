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
import {
  beginAttachmentAddition,
  endAttachmentAddition,
  insertInAddedOrder,
} from "@t3tools/client-runtime/state/attachments";
import { startQueuedEditPictureNumbers } from "@t3tools/client-runtime/jones/picture-numbers";
import type { DraftComposerAttachment } from "../../lib/composerImages";
import {
  numberChangedDrafts,
  numberWaitingDrafts,
  sentDraftContext,
} from "../pictureNumbers/draftPictureNumbers";

const prefix =
  "Handle the following owner request as the Jones Code Orchestrator. \nJones mobile routing request v1: original-id\n";
const ownerText = "Explain what changed.\n\nKeep the links.";
// Preambles sent by phone builds before the server owned routing. Stored messages keep them.
const storedPreambles = {
  full: "Use t3_routing_index first and avoid broad thread listings. Before asking about a nontrivial design or approach tradeoff, get independent recommendations from the Three-provider Council.\nReuse the visible thread that owns the work.\nFor an explicit owner request for an answer, answer quick questions directly.\n- **Client request ID:** The operation's key",
  short:
    "Dispatcher message for this established Jones Code Orchestrator thread. Use t3_routing_index first and avoid broad thread listings. Use earlier full guidance for settings, verification, and receipts.",
} as const;

describe("mobile dispatcher envelope", () => {
  it.each(["full", "short"] as const)(
    "carries only the phone's contract and the old-server fallback in the %s format",
    (preamble) => {
      const request = orchestratorRequest(ownerText, "original-id", undefined, preamble);
      expect(request.startsWith(prefix)).toBe(true);
      expect(request.slice(request.indexOf("\n\n"))).toBe(`\n\n${ownerText}`);
      // Enough to route safely on a server that sends no note with phone requests.
      expect(request).toContain("Follow the server's [Jones Code Dispatcher routing: ...] note");
      expect(request).toContain("use t3_routing_index first");
      expect(request).toContain("at most one targeted t3_thread_read");
      expect(request).toContain("verified createdAt as expectedThreadCreatedAt");
      expect(request).toContain("Do not wait for workers");
      expect(request).toContain(
        "For an unknown delivery, uncertain resend or continuation, reconcile routing under the original request ID before acting or retrying",
      );
      // The phone's own contract.
      expect(request).toContain("Use clientRequestId <request-id>:<action>");
      expect(request).toContain("## Jones mobile answer v1: original-id");
      expect(request).toContain("short lead-in, then use concise Markdown bullet points");
      // Rules the server note or the destination thread owns.
      for (const moved of [
        "Council",
        "Fable",
        "Gemini",
        "Jarvis",
        "Workstream",
        "Always Show",
        "awaitResult",
        "mobile-dispatcher.md",
      ]) {
        expect(request).not.toContain(moved);
      }
      expect(classifyOrchestratorPreamble(request)).toBe(preamble);
      expect(readOrchestratorRequest(request)).toEqual({ id: "original-id", text: ownerText });
      expect(recoverOrchestratorDraft(request)).toBe(ownerText);
    },
  );

  it("sends the receipt format and image handover in full messages only", () => {
    const full = orchestratorRequest(ownerText, "original-id");
    const short = orchestratorRequest(ownerText, "original-id", undefined, "short");
    for (const part of [
      "- **Dispatch receipt:**",
      "dispatcher environment ID, thread ID, and owner message ID",
    ]) {
      expect(full).toContain(part);
      expect(short).not.toContain(part);
    }
    expect(short).toContain("Use the earlier full message for the receipt format");
  });

  it.each(["full", "short"] as const)("still reads a stored %s message", (preamble) => {
    const stored = `${prefix}${storedPreambles[preamble]}\n\n${ownerText}`;
    expect(classifyOrchestratorPreamble(stored)).toBe(preamble);
    expect(readOrchestratorRequest(stored)).toEqual({ id: "original-id", text: ownerText });
    expect(recoverOrchestratorDraft(stored)).toBe(ownerText);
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
      const request = orchestratorRequest(ownerText, "original-id", reply, preamble);
      expect(
        request.startsWith(
          `${prefix}Jones mobile answer reply v1: ${JSON.stringify(reply)}\nThe owner is following up`,
        ),
      ).toBe(true);
      expect(request.slice(request.indexOf("\n\n"))).toBe(`\n\n${ownerText}`);
      expect(classifyOrchestratorPreamble(request)).toBe(preamble);
      expect(readOrchestratorAnswerReply(request)).toEqual(reply);
      expect(readOrchestratorRequest(request)).toEqual({ id: "original-id", text: ownerText });
    },
  );

  it.each(["original-id", "conflicting-id"])(
    "recovers the owner text behind nested envelope %s",
    (innerId) => {
      const inner = orchestratorRequest(ownerText, innerId, reply, "short");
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

describe("draft picture numbers", () => {
  interface Draft {
    readonly text: string;
    readonly attachments: ReadonlyArray<DraftComposerAttachment>;
    readonly lastPictureNumber?: number | undefined;
  }

  const picture = (id: string): DraftComposerAttachment => ({
    id,
    type: "image",
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 1,
    previewUri: `file:///${id}.png`,
    fileUri: `file:///${id}.png`,
  });
  const file = (id: string, name: string, mimeType: string): DraftComposerAttachment => ({
    id,
    type: "file",
    name,
    mimeType,
    sizeBytes: 1,
    fileUri: `file:///${name}`,
  });

  function makeDrafts(key = "thread") {
    let drafts: Record<string, Draft> = {};
    const update = (next: Partial<Draft>) => {
      const before = drafts[key] ?? { text: "", attachments: [] };
      drafts = numberChangedDrafts(drafts, { ...drafts, [key]: { ...before, ...next } });
    };
    return {
      update,
      add: (...added: DraftComposerAttachment[]) =>
        update({ attachments: [...(drafts[key]?.attachments ?? []), ...added] }),
      remove: (id: string) =>
        update({ attachments: drafts[key]!.attachments.filter((item) => item.id !== id) }),
      settle: () => void (drafts = numberWaitingDrafts(drafts)),
      draft: () => drafts[key]!,
      numbers: () =>
        drafts[key]!.attachments.map((item) => [
          item.id,
          "pictureNumber" in item ? item.pictureNumber : undefined,
        ]),
    };
  }

  it("numbers pictures only, including one the file picker gave as a file", () => {
    const app = makeDrafts();
    app.add(
      picture("a"),
      file("notes", "notes.txt", "text/plain"),
      file("scan", "scan.jpg", "image/jpeg"),
    );
    expect(app.numbers()).toEqual([
      ["a", 1],
      ["notes", undefined],
      ["scan", 2],
    ]);
  });

  it("leaves a gap for a removed picture and starts again once the box is empty", () => {
    const app = makeDrafts();
    app.update({ text: "Use screenshot 3" });
    app.add(picture("a"), picture("b"), picture("c"));
    app.remove("b");
    expect(app.numbers()).toEqual([
      ["a", 1],
      ["c", 3],
    ]);
    expect(sentDraftContext(app.draft())).toBeUndefined();
    app.remove("c");
    // The message says 3 was used, so editing it while queued never gives 3 to another picture.
    expect(sentDraftContext(app.draft())).toMatchObject({ lastPictureNumber: 3 });
    app.add(picture("d"));
    expect(app.numbers()).toEqual([
      ["a", 1],
      ["d", 4],
    ]);
    app.update({ text: "", attachments: [] });
    app.add(picture("e"));
    expect(app.numbers()).toEqual([["e", 1]]);
  });

  it("numbers a slow picture before the faster one added after it", () => {
    const app = makeDrafts();
    const slow = beginAttachmentAddition();
    const fast = beginAttachmentAddition();
    app.update({ attachments: insertInAddedOrder([], [picture("fast")], fast) });
    endAttachmentAddition(fast);
    app.update({
      attachments: insertInAddedOrder(app.draft().attachments, [picture("slow")], slow),
    });
    endAttachmentAddition(slow);
    app.settle();
    expect(app.numbers()).toEqual([
      ["slow", 1],
      ["fast", 2],
    ]);
  });

  it("counts on from the pictures of the queued message being edited", () => {
    const app = makeDrafts("thread~edit");
    startQueuedEditPictureNumbers("thread~edit", 3);
    app.add(picture("new"));
    expect(app.numbers()).toEqual([["new", 4]]);
  });
});
