import { expect, it } from "vite-plus/test";

import { shouldRecedeThreadRow } from "./thread-row-emphasis";

it.each(["working", "waiting"] as const)("keeps %s rows bright on the Working shelf", (status) => {
  expect(shouldRecedeThreadRow({ status, selected: false, inWorkingShelf: true })).toBe(false);
  expect(shouldRecedeThreadRow({ status, selected: false, inWorkingShelf: false })).toBe(true);
  expect(shouldRecedeThreadRow({ status, selected: true, inWorkingShelf: false })).toBe(false);
});
