import * as NodeTest from "node:test";
import { pinStandaloneFormattingLocale } from "./standaloneFormattingLocale.mjs";

pinStandaloneFormattingLocale();
const { runStatusCases } = await import("./runStatus.testkit.ts");

for (const [name, run] of Object.entries(runStatusCases)) NodeTest.test(name, run);
