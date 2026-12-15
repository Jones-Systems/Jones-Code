import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";

import { PreviewEvent, PreviewSessionSnapshot } from "../preview.ts";
import {
  PreviewAutomationHost,
  PreviewAutomationRuntimeIdentity,
  PreviewAutomationStatus,
} from "../previewAutomation.ts";

const decodeSessionSnapshot = Schema.decodeUnknownSync(PreviewSessionSnapshot);
const decodePreviewEvent = Schema.decodeUnknownSync(PreviewEvent);
const decodeAutomationHost = Schema.decodeUnknownSync(PreviewAutomationHost);
const decodeAutomationStatus = Schema.decodeUnknownSync(PreviewAutomationStatus);
const decodeRuntimeIdentity = Schema.decodeUnknownSync(PreviewAutomationRuntimeIdentity);

describe("PreviewSessionSnapshot headless compatibility", () => {
  const legacy = {
    threadId: "thread",
    tabId: "tab",
    runtime: "server",
    navStatus: { _tag: "Idle" },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-11-03T00:00:00.000Z",
  };
  it.each([undefined, false, true])("decodes headless=%s in snapshots and events", (headless) => {
    const snapshot = { ...legacy, ...(headless === undefined ? {} : { headless }) };
    expect(decodeSessionSnapshot(snapshot)).toEqual(snapshot);
    const event = {
      type: "resized",
      threadId: "thread",
      tabId: "tab",
      createdAt: legacy.updatedAt,
      serverEpoch: "server-epoch",
      revision: 1,
      snapshot,
    };
    expect(decodePreviewEvent(event)).toEqual(event);
  });
});

describe("PreviewAutomationHost runtime identity", () => {
  it("accepts a versioned runtime descriptor and rejects incompatible versions", () => {
    const runtimeIdentity = {
      schemaVersion: 1,
      runtimeKind: "electron",
      runtimeInstanceId: "runtime-1",
      appVersion: "0.1.0",
      buildCommit: "a".repeat(40),
    };
    expect(decodeRuntimeIdentity(runtimeIdentity)).toEqual(runtimeIdentity);
    expect(
      decodeAutomationHost({ clientId: "current", environmentId: "environment-1", runtimeIdentity })
        .runtimeIdentity,
    ).toEqual(runtimeIdentity);
    expect(() => decodeRuntimeIdentity({ ...runtimeIdentity, schemaVersion: 2 })).toThrow();
    expect(() => decodeRuntimeIdentity({ ...runtimeIdentity, runtimeKind: "browser" })).toThrow();
    expect(() =>
      decodeRuntimeIdentity({ ...runtimeIdentity, buildCommit: "a".repeat(39) }),
    ).toThrow();
    expect(decodeRuntimeIdentity({ ...runtimeIdentity, buildCommit: null }).buildCommit).toBeNull();
  });
});

describe("PreviewAutomationStatus selected client", () => {
  it("accepts an optional broker-selected client receipt with a legacy null descriptor", () => {
    const status = {
      available: true,
      visible: false,
      tabId: null,
      url: null,
      title: null,
      loading: false,
      selectedClient: {
        clientId: "legacy",
        connectionId: "connection-1",
        requestId: "preview-0",
        completedAt: "2026-09-27T00:00:00.000Z",
        runtimeIdentity: null,
      },
    };
    expect(decodeAutomationStatus(status)).toEqual(status);
  });
});
