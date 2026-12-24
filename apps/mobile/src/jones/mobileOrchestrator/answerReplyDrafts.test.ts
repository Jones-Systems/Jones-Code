/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import {
  CommandId,
  EnvironmentId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import {
  answerReplyDraftKey,
  orchestratorDraftKey,
  orchestratorRequest,
  readOrchestratorAnswerReply,
  type AnswerReply,
} from "./draft";

const files = vi.hoisted(() => new Map<string, string>());
const preferences = vi.hoisted(() => ({ json: null as string | null }));
vi.mock("react-native", () => ({}));
vi.mock("../../state/shell", () => ({ environmentShell: {} }));
vi.mock("expo-file-system", () => {
  class Directory {
    constructor(
      _root: string,
      readonly name: string,
    ) {}
    create() {}
    list() {
      const prefix = this.name + "/";
      return [...files.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => new File(this, key.slice(prefix.length)));
    }
  }
  class File {
    constructor(
      readonly parentDirectory: Directory,
      readonly name: string,
    ) {}
    get path() {
      return this.parentDirectory.name + "/" + this.name;
    }
    get exists() {
      return files.has(this.path);
    }
    create() {}
    async text() {
      const value = files.get(this.path);
      if (value === undefined) throw new Error("Missing " + this.path);
      return value;
    }
    write(value: string) {
      files.set(this.path, value);
    }
    moveSync(destination: File) {
      destination.write(files.get(this.path)!);
      this.delete();
    }
    delete() {
      files.delete(this.path);
    }
  }
  return { Directory, File, Paths: { document: "/documents" } };
});

vi.mock("expo-secure-store", () => ({}));
vi.mock("expo-sqlite", () => ({}));
vi.mock("../../lib/runtime", async () => {
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const Option = await import("effect/Option");
  const { MobileDatabase } = await import("../../persistence/mobile-database");
  const { MobileSecureStorage } = await import("../../persistence/mobile-secure-storage");
  const { layer } = await import("../../persistence/mobile-preferences");
  const database = Layer.mock(MobileDatabase, {
    loadPreferencesJson: Effect.sync(() =>
      Option.map(Option.fromNullOr(preferences.json), (payload) => ({ payload, updatedAt: 1 })),
    ),
    savePreferencesJson: (payload) =>
      Effect.sync(() => {
        preferences.json = payload;
      }),
  });
  const secureStorage = Layer.mock(MobileSecureStorage, {
    getItem: () => Effect.succeed(null),
  });
  return { layer: layer.pipe(Layer.provide([database, secureStorage])) };
});

async function boot() {
  vi.resetModules();
  const drafts = await import("../../state/use-composer-drafts");
  const { appAtomRegistry } = await import("../../state/atom-registry");
  const { threadOutboxManager } = await import("../../state/thread-outbox");
  const { removeThreadOutboxMessage } = await import("../../state/thread-outbox-removal");
  const replyDrafts = await import("./answerReplyDrafts");
  const submission = await import("./draftSubmission");
  const clarifications = await import("./clarificationReplyStore");
  await drafts.waitForComposerDraftsLoaded();
  await submission.reconcileOrchestratorDraftSubmissions(await threadOutboxManager.load());
  return {
    ...drafts,
    ...replyDrafts,
    ...submission,
    ...clarifications,
    removeThreadOutboxMessage,
    selectedDraftKey: () =>
      replyDrafts.selectedAnswerReplyDraftKey(appAtomRegistry.get(drafts.composerDraftsAtom)),
    queued: () =>
      Object.values(appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)).flat(),
  };
}

const scope = { environmentId: EnvironmentId.make("vps"), threadId: ThreadId.make("dispatcher") };
const answer: AnswerReply = {
  ...scope,
  requestId: "original-request",
  originTitle: "Research thread",
  origin: { environmentId: EnvironmentId.make("laptop"), threadId: ThreadId.make("research") },
  excerpt: "Found the latest build.",
};
const replyKey = answerReplyDraftKey(answer);
const ordinaryKey = orchestratorDraftKey(scope);
const followUp = "Find the matching logs.\n\nOnly include the failing jobs.";
const image = {
  id: "screenshot",
  type: "image" as const,
  name: "result.png",
  mimeType: "image/png",
  sizeBytes: 1,
  dataUrl: "data:image/png;base64,AA==",
  previewUri: "data:image/png;base64,AA==",
};

function message(routingId: string): QueuedThreadMessage {
  return {
    ...scope,
    messageId: MessageId.make(routingId + "-message"),
    commandId: CommandId.make(routingId),
    createdAt: "2026-12-05T17:24:00Z",
    attachments: [image],
    text: orchestratorRequest(followUp, routingId, undefined, answer),
    fromOrchestrator: true,
    dispatchMode: "queue",
  };
}

describe("answer reply draft persistence", () => {
  beforeEach(() => files.clear());

  it("preserves the binding before and after offline enqueue and Move to draft", async () => {
    let app = await boot();
    app.setComposerDraftText(ordinaryKey, "Ordinary dispatcher draft");
    app.selectAnswerReplyDraft(answer);
    app.setComposerDraftText(replyKey, followUp);
    app.appendComposerDraftAttachments(replyKey, [image]);
    await app.flushComposerDrafts();
    app = await boot();
    expect(app.selectedDraftKey()).toBe(replyKey);
    expect(app.getComposerDraftSnapshot(replyKey)).toMatchObject({
      text: followUp,
      attachments: [image],
      orchestratorAnswerReply: { binding: answer, selected: true },
    });

    const queued = message("fresh-routing-id");
    await expect(
      app.storeOrchestratorRequest(replyKey, followUp, {
        ...queued,
        threadId: ThreadId.make("wrong-dispatcher"),
      }),
    ).rejects.toThrow("different request");
    expect(app.selectedDraftKey()).toBe(replyKey);
    expect(app.queued()).toEqual([]);
    await app.storeOrchestratorRequest(replyKey, followUp, queued);
    expect(app.selectedDraftKey()).toBeUndefined();

    app = await boot();
    const [saved] = app.queued();
    expect(saved).toMatchObject({
      ...scope,
      fromOrchestrator: true,
      attachments: [image],
      commandId: "fresh-routing-id",
    });
    expect(readOrchestratorAnswerReply(saved!.text)).toEqual(answer);
    expect(app.getComposerDraftSnapshot(replyKey).text).toBe("");
    expect(await app.editSavedOrchestratorRequest(saved!)).toEqual(answer);
    expect(app.queued()).toEqual([]);
    app = await boot();
    expect(app.getComposerDraftSnapshot(replyKey)).toMatchObject({
      text: followUp,
      attachments: [image],
      orchestratorAnswerReply: { binding: answer },
    });
    expect(app.getComposerDraftSnapshot(ordinaryKey).text).toBe("Ordinary dispatcher draft");
  });

  it("recovers a rejected request after restart without taking over another answer draft", async () => {
    let app = await boot();
    app.selectAnswerReplyDraft(answer);
    app.setComposerDraftText(replyKey, followUp);
    app.appendComposerDraftAttachments(replyKey, [image]);
    await app.storeOrchestratorRequest(replyKey, followUp, message("rejected"));
    const answerB = { ...answer, requestId: "original-request-b" };
    const bKey = answerReplyDraftKey(answerB);
    app.selectAnswerReplyDraft(answerB);
    app.setComposerDraftText(bKey, "Draft B");
    await app.flushComposerDrafts();
    app = await boot();
    const [saved] = app.queued();
    app.recoverRejectedOrchestratorRequest(saved!, "Dispatcher rejected the turn");
    await app.flushComposerDrafts();

    app = await boot();
    const [retry] = app.queued();
    app.recoverRejectedOrchestratorRequest(retry!, "Dispatcher rejected the turn");
    expect(await app.removeThreadOutboxMessage(retry!)).toBe(true);
    expect(app.getComposerDraftSnapshot(replyKey)).toMatchObject({
      text: followUp,
      attachments: [image],
      orchestratorAnswerReply: { binding: answer },
      orchestratorFailure: { reason: "Dispatcher rejected the turn", messageId: saved!.messageId },
    });
    expect(app.selectedDraftKey()).toBe(bKey);
    expect(app.getComposerDraftSnapshot(bKey).text).toBe("Draft B");
  });

  it("retains new editor contents and their binding when an earlier snapshot becomes durable", async () => {
    let app = await boot();
    app.selectAnswerReplyDraft(answer);
    app.setComposerDraftText(replyKey, followUp);
    app.appendComposerDraftAttachments(replyKey, [image]);

    const sending = app.storeOrchestratorRequest(replyKey, followUp, message("first-submit"));
    app.setComposerDraftText(replyKey, "Another follow-up");
    await sending;

    app = await boot();
    expect(app.selectedDraftKey()).toBe(replyKey);
    expect(app.getComposerDraftSnapshot(replyKey)).toMatchObject({
      text: "Another follow-up",
      attachments: [],
      orchestratorAnswerReply: { binding: answer, selected: true },
    });
    expect(app.queued()).toHaveLength(1);
  });
});

describe("a clarification reply whose question is gone", () => {
  beforeEach(() => {
    files.clear();
    preferences.json = null;
  });

  it("returns to the dispatcher draft when its notice is dismissed", async () => {
    let app = await boot();
    const reply = {
      ...scope,
      requestId: RuntimeRequestId.make("question"),
      questionId: "which-logs",
      originalMessageId: MessageId.make("original"),
      routingRequestId: "routing",
      text: followUp,
      commandId: CommandId.make("answer"),
      state: "queued" as const,
    };
    app.setComposerDraftText(ordinaryKey, "Ordinary dispatcher draft");
    await app.flushComposerDrafts();
    await app.saveClarificationReply(reply);
    const unavailable = await app.advanceClarificationReply(reply, "unavailable");

    await app.dismissClarificationReply(unavailable!);

    app = await boot();
    expect(preferences.json).not.toContain(reply.requestId);
    const draft = app.getComposerDraftSnapshot(ordinaryKey).text;
    expect(draft).toContain("Ordinary dispatcher draft");
    expect(draft).toContain(followUp);
  });
});
