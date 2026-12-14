import { describe, it } from "vite-plus/test";
import { libraryOpenCases } from "./open.cases.ts";
import { conversationStoreCases } from "./Store.cases.ts";

describe("conversation library store", () => {
  it.each(conversationStoreCases)("$name", ({ run }) => run());
});

describe("conversation library file ownership", () => {
  it.each(libraryOpenCases)("$name", ({ run }) => run());
});
