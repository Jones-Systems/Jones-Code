import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import {
  LiveCodexServiceTierInput,
  resolveMessageModelSelection,
} from "./threadSelfConfiguration.ts";
import { ProviderInstanceId } from "../providerInstance.ts";
import { OrchestrationV2Command } from "../orchestrationV2.ts";

const decodeCommand = Schema.decodeUnknownSync(OrchestrationV2Command);
const encodeCommand = Schema.encodeSync(OrchestrationV2Command);

describe("live Codex service-tier input", () => {
  const decode = Schema.decodeUnknownSync(LiveCodexServiceTierInput);
  const target = {
    threadId: "thread",
    runId: "run",
    attemptId: "attempt",
    runtimeGeneration: "codex-generation",
    expectedConfigurationRevision: 42,
    onUnsupported: "leave_running",
  };
  it.each(["default", "ultrafast"])("accepts an explicit %s tier", (serviceTier) => {
    expect(decode({ ...target, serviceTier })).toEqual({ ...target, serviceTier });
  });
  it("requires exact runtime evidence and an explicit fallback choice", () => {
    expect(() =>
      decode({ ...target, runtimeGeneration: undefined, serviceTier: "default" }),
    ).toThrow();
    expect(() => decode({ ...target, onUnsupported: undefined, serviceTier: "default" })).toThrow();
  });
});

describe("composer selection intent compatibility", () => {
  const message = {
    type: "message.dispatch",
    commandId: "ordinary-follow-up",
    threadId: "thread",
    messageId: "follow-up",
    text: "continue",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    modelSelection: { instanceId: "compatible-b", model: "gpt-6-astra" },
    deliveryIntent: "auto",
    dispatchMode: { type: "start_immediately" },
  };
  it.each([false, true, undefined])(
    "round-trips explicit intent %s without changing old messages",
    (explicit) => {
      const input = {
        ...message,
        ...(explicit === undefined ? {} : { modelSelectionExplicit: explicit }),
      };
      const decoded = decodeCommand(input);
      expect(encodeCommand(decoded)).toEqual(input);
    },
  );
  it("rejects malformed selection intent", () => {
    expect(() =>
      decodeCommand({
        ...message,
        modelSelectionExplicit: "false",
      }),
    ).toThrow();
  });
});

describe("inherited selection resolution", () => {
  const saved = { instanceId: ProviderInstanceId.make("compatible-b"), model: "saved" };
  const snapshot = { instanceId: ProviderInstanceId.make("old-a"), model: "snapshot" };
  it.each([true, undefined])("honors explicit and legacy commands %s", (explicit) => {
    expect(
      resolveMessageModelSelection(
        { modelSelection: snapshot, modelSelectionExplicit: explicit },
        saved,
      ),
    ).toEqual(snapshot);
  });
  it("uses saved defaults for an inherited snapshot and omitted selection", () => {
    expect(
      resolveMessageModelSelection(
        { modelSelection: snapshot, modelSelectionExplicit: false },
        saved,
      ),
    ).toEqual(saved);
    expect(resolveMessageModelSelection({}, saved)).toEqual(saved);
  });
});
