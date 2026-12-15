import { expect, it } from "@effect/vitest";

import { formatHeadlessStartupOutput } from "./jones/startupAccessLogging.ts";

it("withholds startup credentials from headless output", () => {
  const output = formatHeadlessStartupOutput(
    "http://192.168.1.42:3773/pair#token=SYNTHETIC_STARTUP_CREDENTIAL",
  );

  expect(output).not.toContain("SYNTHETIC_STARTUP_CREDENTIAL");
  expect(output).not.toMatch(/Token:|Pairing URL:|#token=|[█▀▄]/);
  expect(output).toContain("Connection string: http://192.168.1.42:3773");
  expect(output).toContain("T3 Code server is ready.");
  expect(output).toContain("t3 pair");
  expect(output).toContain("--base-dir");
});
