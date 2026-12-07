import { expect, it } from "vite-plus/test";

import { shouldFadeThreadRow } from "./thread-row-emphasis";

it.each(["preparing", "working", "waiting"] as const)(
  "keeps %s rows bright on the Working shelf",
  (status) => {
    expect(shouldFadeThreadRow({ status, selected: false, inWorkingShelf: true })).toBe(false);
    expect(shouldFadeThreadRow({ status, selected: false, inWorkingShelf: false })).toBe(true);
    expect(shouldFadeThreadRow({ status, selected: true, inWorkingShelf: false })).toBe(false);
  },
);
