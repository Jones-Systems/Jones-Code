import { describe, expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { PreviewAutomationEvaluateInput, PreviewAutomationStatus } from "./previewAutomation.ts";

describe("PreviewAutomationEvaluateInput", () => {
  const decode = Schema.decodeUnknownExit(PreviewAutomationEvaluateInput);

  it("trims edge whitespace from the expression", () => {
    expect(decode({ expression: "1+1 " })).toEqual(Exit.succeed({ expression: "1+1" }));
    expect(decode({ expression: "\n1+1\n" })).toEqual(Exit.succeed({ expression: "1+1" }));
  });

  it("rejects a blank expression", () => {
    expect(Exit.isFailure(decode({ expression: " \n " }))).toBe(true);
  });
});

it("older decoders ignore the extra status fields and current decoders accept older hosts", () => {
  const {
    health: _health,
    goneReason: _gone,
    reloaded: _reloaded,
    ...previous
  } = PreviewAutomationStatus.fields;
  const legacy = Schema.decodeUnknownSync(Schema.Struct(previous));
  const current = Schema.decodeUnknownSync(PreviewAutomationStatus);
  const status = {
    available: true,
    visible: false,
    tabId: "tab_1",
    url: null,
    title: null,
    loading: false,
  };
  expect(current(status)).toEqual(status);
  expect(legacy(current({ ...status, health: "ok", reloaded: true }))).toEqual(status);
  const missing = { ...status, tabId: null };
  expect(
    legacy(current({ ...missing, goneReason: "browserExited", health: "browserUnavailable" })),
  ).toEqual(missing);
});
