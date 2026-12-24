import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  THREAD_HISTORY_MIRROR_VERSION,
  type HistoryMirrorSubscription,
} from "@t3tools/contracts/jones/historyMirror";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  historyMirrorDisplayState,
  historyMirrorLease,
  historyMirrorStalenessSeconds,
  parseHistoryMirrorRetentionDays,
  supportsHistoryMirror,
} from "./model.ts";

const now = Date.parse("2026-12-07T12:00:00.000Z");
const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const secondsAgo = (seconds: number) => isoAt(now - seconds * 1000);

const subscription = (
  patch: Partial<HistoryMirrorSubscription> = {},
): HistoryMirrorSubscription => ({
  sourceEnvironmentId: EnvironmentId.make("vps"),
  enabled: true,
  maxBytes: 2 * 1024 * 1024 * 1024,
  pollIntervalSeconds: 240,
  lastSyncedAt: secondsAgo(30),
  lastAttemptAt: secondsAgo(30),
  lastError: null,
  syncState: "fresh",
  grantRevision: 1,
  leaseExpiresAt: null,
  evictedThreadCount: 0,
  storedBytes: 0,
  threadCount: 0,
  ...patch,
});

describe("supportsHistoryMirror", () => {
  it("requires the exact mirror version", () => {
    expect(
      supportsHistoryMirror({ threadHistoryMirrorVersion: THREAD_HISTORY_MIRROR_VERSION }),
    ).toBe(true);
    expect(supportsHistoryMirror({})).toBe(false);
    expect(
      supportsHistoryMirror({ threadHistoryMirrorVersion: "jones.thread-history-mirror/v0" }),
    ).toBe(false);
  });
});

describe("historyMirrorDisplayState", () => {
  it.each([
    ["a recent good sync", subscription(), "fresh"],
    [
      "a sync right at two poll intervals",
      subscription({ lastSyncedAt: secondsAgo(480) }),
      "fresh",
    ],
    [
      "a sync older than two poll intervals",
      subscription({ lastSyncedAt: secondsAgo(481) }),
      "stale",
    ],
    [
      "an unreachable source",
      subscription({ syncState: "offline_source", lastSyncedAt: secondsAgo(86_400) }),
      "offline_source",
    ],
    [
      "a failed sync after a good one",
      subscription({ syncState: "error", lastError: "boom" }),
      "partial",
    ],
    [
      "a failed first sync",
      subscription({ syncState: "error", lastSyncedAt: null, lastError: "boom" }),
      "error",
    ],
    ["a sync in progress", subscription({ syncState: "syncing" }), "syncing"],
    ["a revoked grant", subscription({ syncState: "revoked", lastSyncedAt: null }), "revoked"],
    [
      "a source without mirror support",
      subscription({ syncState: "unsupported", lastSyncedAt: null }),
      "unsupported",
    ],
    [
      "a subscription never synced",
      subscription({ syncState: "idle", lastSyncedAt: null }),
      "idle",
    ],
    [
      "a disabled subscription, whatever it last said",
      subscription({ enabled: false, syncState: "fresh" }),
      "idle",
    ],
  ] as const)("reads %s as %s", (_name, input, expected) => {
    expect(historyMirrorDisplayState(input, now)).toBe(expected);
  });
});

describe("historyMirrorStalenessSeconds", () => {
  it("counts whole seconds since the last sync", () => {
    expect(historyMirrorStalenessSeconds(subscription({ lastSyncedAt: secondsAgo(90) }), now)).toBe(
      90,
    );
  });

  it("never reads negative when the sync is stamped ahead of this clock", () => {
    expect(
      historyMirrorStalenessSeconds(subscription({ lastSyncedAt: secondsAgo(-30) }), now),
    ).toBe(0);
  });

  it("has no staleness before the first sync or for an unreadable stamp", () => {
    expect(historyMirrorStalenessSeconds(subscription({ lastSyncedAt: null }), now)).toBeNull();
    expect(
      historyMirrorStalenessSeconds(subscription({ lastSyncedAt: "not a date" }), now),
    ).toBeNull();
  });
});

describe("historyMirrorLease", () => {
  it("is absent before the source grants one", () => {
    expect(historyMirrorLease(subscription({ leaseExpiresAt: null }), now)).toEqual({
      kind: "none",
    });
  });

  it("is active until it expires, then expired", () => {
    const later = isoAt(now + 1000);
    const earlier = isoAt(now - 1000);
    expect(historyMirrorLease(subscription({ leaseExpiresAt: later }), now)).toEqual({
      kind: "active",
      expiresAt: later,
    });
    expect(historyMirrorLease(subscription({ leaseExpiresAt: earlier }), now)).toEqual({
      kind: "expired",
      expiresAt: earlier,
    });
    expect(historyMirrorLease(subscription({ leaseExpiresAt: isoAt(now) }), now)).toEqual({
      kind: "expired",
      expiresAt: isoAt(now),
    });
  });

  it("ignores an unreadable stamp", () => {
    expect(historyMirrorLease(subscription({ leaseExpiresAt: "soon" }), now)).toEqual({
      kind: "none",
    });
  });
});

describe("parseHistoryMirrorRetentionDays", () => {
  it.each([
    ["1", 1],
    ["7", 7],
    [" 30 ", 30],
    ["0", null],
    ["31", null],
    ["", null],
    ["2.5", null],
    ["-3", null],
    ["1e1", null],
    ["ten", null],
  ] as const)("reads %j as %j", (text, expected) => {
    expect(parseHistoryMirrorRetentionDays(text)).toBe(expected);
  });
});
