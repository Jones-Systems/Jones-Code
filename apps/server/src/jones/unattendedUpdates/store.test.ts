// oxlint-disable effecttsgo/node-builtin-import -- The record is a private file under one owned fixture directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DEFAULT_UNATTENDED_UPDATES } from "@t3tools/contracts/jones/unattendedUpdates";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { onTestFinished } from "vite-plus/test";
import { formatUnattendedUpdates } from "./report.ts";
import { createUnattendedStore, readUnattendedRecord, unattendedRecordFile } from "./store.ts";

const MINUTE = 60_000;
const sha = "a".repeat(40);
const other = "b".repeat(40);
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const fixture = async () => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-unattended-"));
  onTestFinished(() => NodeFSP.rm(home, { recursive: true, force: true }));
  const open = () => createUnattendedStore(home, DEFAULT_UNATTENDED_UPDATES);
  return { home, open, store: open() };
};

describe("unattended update record", () => {
  it("gives a build one attempt, which a later process still sees", async () => {
    const { open, store } = await fixture();
    expect(await store.beginAttempt(sha, 0)).toBe(true);
    expect(await store.beginAttempt(sha, MINUTE)).toBe(false);
    await store.finishAttempt(sha, "not-installed", "The update was rolled back.");
    const later = open();
    expect(await later.beginAttempt(sha, 2 * MINUTE)).toBe(false);
    expect(await later.beginAttempt(other, 2 * MINUTE)).toBe(true);
    expect((await later.read()).attempts).toEqual([
      {
        sourceSha: sha,
        attemptedAt: iso(0),
        outcome: "not-installed",
        reason: "The update was rolled back.",
      },
      { sourceSha: other, attemptedAt: iso(2 * MINUTE), outcome: "started" },
    ]);
  });

  it("gives simultaneous callers one attempt between them", async () => {
    const { store } = await fixture();
    const started = await Promise.all([store.beginAttempt(sha, 0), store.beginAttempt(sha, 0)]);
    expect(started.toSorted()).toEqual([false, true]);
  });

  it("settles an open attempt from the build that came back", async () => {
    for (const [running, outcome] of [
      [sha, "installed"],
      [other, "not-installed"],
      [undefined, "not-installed"],
    ] as const) {
      const { store } = await fixture();
      await store.beginAttempt(sha, 0);
      await store.noteInstalled({ version: "2", sourceSha: running }, MINUTE);
      expect((await store.read()).attempts).toMatchObject([{ sourceSha: sha, outcome }]);
      expect(await store.beginAttempt(sha, 2 * MINUTE)).toBe(false);
    }
  });

  it("dates an install from the first start of that build", async () => {
    const { store } = await fixture();
    expect(await store.noteInstalled({ version: "1", sourceSha: sha }, 5)).toBe(5);
    expect(await store.noteInstalled({ version: "1", sourceSha: sha }, 9)).toBe(5);
    expect(await store.noteInstalled({ version: "2", sourceSha: other }, 12)).toBe(12);
  });

  it("keeps each reason of one window once, the latest last", async () => {
    const { store } = await fixture();
    const window = { startsAt: 0, endsAt: 240 * MINUTE };
    const note = (code: string, now: number) =>
      store.noteSkip(window, { code, reason: `${code} held` }, now);
    await note("recent-input", MINUTE);
    await note("recent-input", 2 * MINUTE);
    expect((await store.read()).window?.skips[0]?.lastAt).toBe(iso(MINUTE));
    await note("recent-input", 6 * MINUTE);
    await note("no-new-build", 7 * MINUTE);
    await note("recent-input", 8 * MINUTE);
    expect((await store.read()).window).toEqual({
      startsAt: iso(0),
      endsAt: iso(240 * MINUTE),
      skips: [
        {
          code: "no-new-build",
          reason: "no-new-build held",
          firstAt: iso(7 * MINUTE),
          lastAt: iso(7 * MINUTE),
        },
        {
          code: "recent-input",
          reason: "recent-input held",
          firstAt: iso(MINUTE),
          lastAt: iso(8 * MINUTE),
        },
      ],
    });
    const next = { startsAt: 1440 * MINUTE, endsAt: 1680 * MINUTE };
    await store.noteSkip(next, { code: "on-battery", reason: "On battery." }, 1441 * MINUTE);
    expect((await store.read()).window?.skips.map(({ code }) => code)).toEqual(["on-battery"]);
  });

  it("refuses to read a damaged record as an empty one", async () => {
    const { home, store } = await fixture();
    expect(await readUnattendedRecord(home)).toBeNull();
    await store.beginAttempt(sha, 0);
    await NodeFSP.writeFile(unattendedRecordFile(home), '{"schema":2}', { mode: 0o600 });
    await expect(store.beginAttempt(other, 0)).rejects.toThrow();
    await expect(readUnattendedRecord(home)).rejects.toThrow();
  });

  it("prints the setting, each skip and each attempt", async () => {
    const { store } = await fixture();
    await store.noteSettings({
      enabled: true,
      windowStart: "01:00",
      windowEnd: "05:00",
      timeZone: "America/Detroit",
    });
    await store.noteSkip(
      { startsAt: 0, endsAt: MINUTE },
      { code: "on-battery", reason: "The laptop was not on AC power." },
      1,
    );
    await store.beginAttempt(sha, 2);
    expect(formatUnattendedUpdates(await store.read())).toEqual([
      "Overnight installs: on · 01:00 to 05:00 · America/Detroit",
      `- Last window ${iso(0)} to ${iso(MINUTE)}`,
      `  - on-battery · ${iso(1)} to ${iso(1)} · The laptop was not on AC power.`,
      `- Attempt ${sha} · ${iso(2)} · started`,
    ]);
  });
});
