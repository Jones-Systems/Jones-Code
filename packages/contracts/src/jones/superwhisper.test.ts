import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "../baseSchemas.ts";
import {
  SuperwhisperArmStatusSchema,
  getSuperwhisperTargetKey,
  isSuperwhisperKeyInThread,
  SuperwhisperArmRequestSchema,
  SuperwhisperDeliveryPayloadSchema,
  SuperwhisperRecordingCheckSchema,
  SuperwhisperStatusSchema,
  SuperwhisperTargetSchema,
  type SuperwhisperQuestionTarget,
} from "./superwhisper.ts";

const question = (overrides: Partial<SuperwhisperQuestionTarget> = {}) => ({
  kind: "question" as const,
  environmentId: EnvironmentId.make("env"),
  threadId: "thread",
  requestId: "request",
  questionId: "first",
  ...overrides,
});

const olderDelivery = {
  armId: "arm-1",
  deliveryId: "delivery-1",
  target: { kind: "thread", environmentId: "env", threadId: "thread" },
  folderId: "folder-1",
  text: "Hello.",
  rawText: "hello",
  usedLlmResult: true,
  modeName: null,
  languageModelName: null,
  durationMs: 250,
};
const decodeTarget = Schema.decodeUnknownSync(SuperwhisperTargetSchema);
const decodeStatus = Schema.decodeUnknownSync(SuperwhisperStatusSchema);
const decodeDelivery = Schema.decodeUnknownSync(SuperwhisperDeliveryPayloadSchema);
const encodeDelivery = Schema.encodeSync(SuperwhisperDeliveryPayloadSchema);
const decodeCheck = Schema.decodeUnknownSync(SuperwhisperRecordingCheckSchema);
const decodeArm = Schema.decodeUnknownSync(SuperwhisperArmRequestSchema);
const encodeCheck = Schema.encodeSync(SuperwhisperRecordingCheckSchema);
const encodeArm = Schema.encodeSync(SuperwhisperArmRequestSchema);
const { recordingIdentity: _checkIdentity, ...olderCheckFields } =
  SuperwhisperRecordingCheckSchema.fields;
const { recordingIdentity: _armIdentity, ...olderArmFields } = SuperwhisperArmRequestSchema.fields;
const decodeCheckAsOlderClient = Schema.decodeSync(Schema.Struct(olderCheckFields));
const decodeArmAsOlderDesktop = Schema.decodeSync(Schema.Struct(olderArmFields));
const {
  timeline: _timeline,
  recordingEndedAtMs: _recordingEndedAtMs,
  ...olderDeliveryFields
} = SuperwhisperDeliveryPayloadSchema.fields;
const decodeDeliveryAsOlderClient = Schema.decodeUnknownSync(Schema.Struct(olderDeliveryFields));
const { failureCode: _failureCode, ...olderArmStatusFields } = SuperwhisperArmStatusSchema.fields;
const decodeStatusOfArm = Schema.decodeUnknownSync(SuperwhisperArmStatusSchema);
const decodeStatusOfArmAsOlderClient = Schema.decodeUnknownSync(
  Schema.Struct(olderArmStatusFields),
);

const olderStatus = {
  supported: true,
  root: { status: "ready", recordingsDir: "/r", overrideDir: null, candidates: [], message: null },
  activeArms: [],
};

describe("Superwhisper targets", () => {
  it("keys one capture per request, apart from the thread's own composer", () => {
    const key = getSuperwhisperTargetKey(question());
    expect(getSuperwhisperTargetKey(question({ questionId: "second" }))).toBe(key);
    expect(getSuperwhisperTargetKey(question({ requestId: "other" }))).not.toBe(key);
    expect(getSuperwhisperTargetKey({ ...question(), kind: "thread" })).toBe("thread:env:thread");
    // Ids that contain the separator stay distinct.
    expect(getSuperwhisperTargetKey(question({ threadId: "a:b", requestId: "c" }))).not.toBe(
      getSuperwhisperTargetKey(question({ threadId: "a", requestId: "b:c" })),
    );
  });

  it.each([
    { name: "its message box", target: { ...question(), kind: "thread" as const }, same: true },
    { name: "another question", target: question({ requestId: "other" }), same: true },
    { name: "a thread whose id begins alike", target: question({ threadId: "thr" }), same: false },
    { name: "a draft", target: { kind: "draft" as const, draftId: "thread" }, same: false },
  ])("counts a question and $name as one thread: $same", ({ target, same }) => {
    const [key, other] = [question(), target].map(getSuperwhisperTargetKey);
    expect(isSuperwhisperKeyInThread(key!, target)).toBe(same);
    expect(isSuperwhisperKeyInThread(other!, question())).toBe(same);
  });

  it("keeps a question id that is a whole question, spacing included", () => {
    const decoded = decodeTarget(question({ questionId: " Which one?\n" }));
    expect(decoded).toMatchObject({ questionId: " Which one?\n" });
  });
});

describe("Superwhisper compatibility", () => {
  it("keeps recording checks and arms compatible across desktop and renderer versions", () => {
    const olderCheck = { available: true, stopped: true, taken: false };
    const olderArm = {
      target: { kind: "draft", draftId: "draft-1" },
      modeProfile: "auto",
    } as const;
    const newerCheck = { ...olderCheck, recordingIdentity: "detected-recording" };
    const newerArm = { ...olderArm, recordingIdentity: newerCheck.recordingIdentity };
    expect(decodeCheck({ available: true })).toEqual({ available: true });
    expect(decodeCheck(olderCheck)).toEqual(olderCheck);
    expect(decodeArm(olderArm)).toEqual(olderArm);
    expect(encodeCheck(decodeCheck(newerCheck))).toEqual(newerCheck);
    expect(encodeArm(decodeArm(newerArm))).toEqual(newerArm);
    expect(decodeCheckAsOlderClient(newerCheck)).toEqual(olderCheck);
    expect(decodeArmAsOlderDesktop(newerArm)).toEqual(olderArm);
  });

  it("decodes an older desktop's status and delivery", () => {
    expect(decodeStatus(olderStatus).questionTargets).toBeUndefined();
    expect(decodeDelivery(olderDelivery).timeline).toBeUndefined();
  });

  it("keeps a newer desktop's payloads readable by a client that ignores the new fields", () => {
    const newer = encodeDelivery({
      ...decodeDelivery(olderDelivery),
      timeline: { recordingStartedAtMs: 1, segments: [{ text: "hello", startMs: 0, endMs: 200 }] },
      recordingEndedAtMs: 251,
    });
    expect(decodeDeliveryAsOlderClient(newer)).toEqual(olderDelivery);
  });

  it("lets an older window read why a newer desktop ended a capture, and the reverse", () => {
    const older = {
      armId: "arm-1",
      target: { kind: "draft", draftId: "draft-1" },
      state: "held",
      modeProfile: "auto",
      armedAt: "2027-01-01T00:00:00.000Z",
      boundFolderId: null,
      boundAt: null,
      modeName: null,
      languageModelName: null,
      deliveryId: null,
      reason: "It disappeared.",
    };
    const newer = { ...older, failureCode: "recording_folder_missing" };
    expect(decodeStatusOfArmAsOlderClient(newer)).toEqual(older);
    expect(decodeStatusOfArm(older)).toEqual(older);
    expect(decodeStatusOfArm(newer)).toEqual(newer);
  });

  it("accepts a null timeline and rejects one with impossible times", () => {
    expect(decodeDelivery({ ...olderDelivery, timeline: null }).timeline).toBeNull();
    expect(() =>
      decodeDelivery({
        ...olderDelivery,
        timeline: { recordingStartedAtMs: 1, segments: [{ text: "a", startMs: -1, endMs: 2 }] },
      }),
    ).toThrow();
  });
});
