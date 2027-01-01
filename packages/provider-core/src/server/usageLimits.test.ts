import { describe, expect, it } from "vite-plus/test";

import { applyUsageLimitsUpdate, resolveUsageLimitsAfterProbe } from "./usageLimits.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const;
const published = { checkedAt, windows: [session, weekly] };

describe("applyUsageLimitsUpdate", () => {
  it("keeps current streamed windows across empty unsupported probes until success or access loss", () => {
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    const stream = applyUsageLimitsUpdate({
      previous: unsupported,
      checkedAt,
      update: { windows: [session, weekly] },
    })!;
    expect(stream).toEqual({ ...unsupported, windows: [session, weekly] });
    const rejected = { ...session, usedPercent: 100 };
    const updated = applyUsageLimitsUpdate({
      previous: stream,
      checkedAt,
      update: { windows: [rejected] },
    })!;
    expect(updated.windows).toEqual([rejected, weekly]);
    expect(resolveUsageLimitsAfterProbe({ published: updated, probed: unsupported })).toEqual(
      updated,
    );
    expect(
      resolveUsageLimitsAfterProbe({
        published: updated,
        probed: { ...unsupported, checkedAt: session.resetsAt },
      })?.windows,
    ).toEqual([weekly]);
    expect(resolveUsageLimitsAfterProbe({ published: updated, probed: published })).toBe(published);
    const mixed = applyUsageLimitsUpdate({
      previous: published,
      checkedAt,
      update: { windows: [rejected] },
    })!;
    expect(resolveUsageLimitsAfterProbe({ published: mixed, probed: unsupported })).toEqual({
      ...unsupported,
      windows: [rejected],
    });
    const denied = { ...unsupported, needsUsageAccess: true as const };
    expect(resolveUsageLimitsAfterProbe({ published: updated, probed: denied })).toBe(denied);
    expect(
      applyUsageLimitsUpdate({ previous: denied, checkedAt, update: { windows: [session] } }),
    ).toBe(denied);
  });
  it("returns the published object itself when no window moved", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [
          { ...weekly },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
        ],
      },
    });
    expect(next).toBe(published);
    expect(
      applyUsageLimitsUpdate({
        previous: published,
        checkedAt,
        update: { windows: [{ ...weekly, overageAllowed: true }] },
      })?.windows.find((window) => window.id === weekly.id)?.overageAllowed,
    ).toBe(true);
    const scoped = { checkedAt, windows: [{ ...weekly, modelIds: ["opencode/a"] }] };
    const providerScoped = { checkedAt, windows: [{ ...weekly, providerIds: ["opencode"] }] };
    expect(
      applyUsageLimitsUpdate({
        previous: providerScoped,
        checkedAt,
        update: { windows: [{ ...weekly, providerIds: ["console-custom"] }] },
      })?.windows[0]?.providerIds,
    ).toEqual(["console-custom"]);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/a"] }] },
      }),
    ).toBe(scoped);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/b"] }] },
      })?.windows[0]?.modelIds,
    ).toEqual(["opencode/b"]);
  });

  it("upserts by id and keeps the reset a percent-only update omits", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 55 }],
      },
    });
    expect(next).not.toBe(published);
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
    });
  });

  it("drops a reset that has already passed when an update omits it", () => {
    const afterReset = "2026-09-03T14:05:00.000Z";
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: afterReset,
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 100 }],
      },
    });
    expect(next?.windows[0]).toEqual({
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 100,
      windowDurationMins: 300,
    });
  });
});

describe("resolveUsageLimitsAfterProbe", () => {
  it("uses read order for windows while taking metadata from the successful probe", () => {
    const live = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 95 },
        { ...weekly, usedPercent: 70 },
      ],
      resetCredits: { availableCount: 2 },
      externalUsage: { label: "Old dashboard", url: "https://example.com/old" },
    };
    const probed = {
      ...published,
      windows: [{ ...session, usedPercent: 0 }],
      resetCredits: { availableCount: 1 },
      externalUsage: { label: "Usage dashboard", url: "https://example.com/usage" },
    };

    expect(resolveUsageLimitsAfterProbe({ published: live, probed })).toEqual({
      ...probed,
      checkedAt: live.checkedAt,
      windows: live.windows,
    });

    const sameTime = { ...probed, checkedAt: live.checkedAt };
    const newer = { ...probed, checkedAt: "2026-09-03T12:00:06.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: sameTime })).toEqual(sameTime);
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: newer })).toEqual(newer);
  });

  it("keeps the last good windows or a bare unsupported through a failed probe", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toBe(published);
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
    expect(resolveUsageLimitsAfterProbe({ published: unsupported, probed: failed })).toBe(
      unsupported,
    );
    const signIn = {
      ...unsupported,
      unavailable: { ...unsupported.unavailable, message: "Sign in" },
    };
    expect(resolveUsageLimitsAfterProbe({ published: signIn, probed: failed })).toBe(failed);
  });
});
