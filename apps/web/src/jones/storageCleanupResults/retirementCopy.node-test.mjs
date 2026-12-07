import * as NodeTest from "node:test";
import { pinStandaloneFormattingLocale } from "./standaloneFormattingLocale.mjs";

pinStandaloneFormattingLocale();
const { retirementCopyCases } = await import("./retirementCopy.testkit.ts");

for (const [name, run] of Object.entries(retirementCopyCases)) NodeTest.test(name, run);
