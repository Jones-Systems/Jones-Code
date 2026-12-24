import type { InstallCopiesStatus } from "@t3tools/contracts/jones/installCopies";
import { describe, expect, it } from "vite-plus/test";

import { describeOldDatabaseCopies } from "./oldDatabaseCopiesText";

const base: InstallCopiesStatus = {
  checkedAt: "2026-12-01T00:00:00.000Z",
  status: "proposed",
  removed: 0,
  removedBytes: 0,
};
const copies = {
  offered: 4,
  offeredBytes: 40_000_000_000,
  keptBytes: 10_000_000_000,
  uncovered: 0,
  uncoveredBytes: 0,
};
/** English source text, as the app shows it without a translation. */
const english = ((strings: TemplateStringsArray, ...values: ReadonlyArray<object>) =>
  strings.reduce(
    (text, part, index) =>
      text + part + (index < values.length ? String(Object.values(values[index]!)[0]) : ""),
    "",
  )) as unknown as Parameters<typeof describeOldDatabaseCopies>[2];
const text = (status: Partial<InstallCopiesStatus>, retire = false) =>
  describeOldDatabaseCopies({ ...base, ...status }, retire, english);

describe("describeOldDatabaseCopies", () => {
  it("says how many copies can go, their size and what stays", () => {
    expect(text({ copies })).toEqual({
      stuck: false,
      lines: [
        "4 old copies (40.0 GB) can be removed.",
        "Nothing is removed unless you choose Retire above.",
        "One copy stays (10.0 GB): the one that undoes the version you are running.",
      ],
    });
    expect(text({ copies: { ...copies, offered: 1 } }, true).lines.slice(0, 2)).toEqual([
      "1 old copy (40.0 GB) can be removed.",
      "Removal starts about a minute after Jones Code next starts.",
    ]);
  });

  it("says what the last cleanup removed and names copies it does not cover", () => {
    expect(
      text({
        status: "retired",
        removed: 4,
        removedBytes: 40_000_000_000,
        copies: {
          offered: 0,
          offeredBytes: 0,
          keptBytes: 0,
          uncovered: 2,
          uncoveredBytes: 20_000_000_000,
        },
      }).lines,
    ).toEqual([
      "The last cleanup removed 4 old copies (40.0 GB).",
      "There are no old copies to remove.",
      "Not part of this cleanup: 2 copies (20.0 GB) set aside by updates that were undone.",
    ]);
  });

  it.each([
    ["Unsettled database retirement; retention held.", "did not finish cleanly"],
    [`stale-attempt-selection:abc->missing:${"d".repeat(64)}`, "no longer on this computer"],
    ["Missing manual recovery generation; preserved.", "no longer on this computer"],
    ["Unknown install retention setting; preserved.", "does not recognize"],
  ])("explains a stuck cleanup in plain words: %s", (reason, words) => {
    const result = text({ status: "held", reason, heldBytes: 50_000_000_000 });
    expect(result.stuck).toBe(true);
    expect(result.lines[0]).toContain("Cleanup is stuck, so nothing is being removed.");
    expect(result.lines[0]).toContain(words);
    expect(result.lines[1]).toBe("About 50.0 GB of old copies is waiting.");
    expect(result.detail).not.toMatch(/[a-f0-9]{13}/);
  });

  it("tells the owner how an interrupted cleanup finishes", () => {
    const interrupted = {
      status: "held",
      reason: "database-retirement-pending:a",
      resumable: true,
    };
    expect(text(interrupted).lines[0]).toContain("Choose Retire above");
    expect(text(interrupted, true).lines[0]).toContain("each time it starts");
  });

  it("does not call a check that met a running install stuck", () => {
    for (const reason of [
      "busy",
      "An update is being installed; cleanup continues at the next start.",
    ])
      expect(text({ status: "held", reason })).toEqual({
        stuck: false,
        lines: [
          "An update or install was running during the last check. Jones Code checks again at its next start.",
        ],
      });
  });
});
