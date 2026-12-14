import { expect, it } from "vite-plus/test";

import { opensUpstreamWelcome } from "./welcomeIdentity";

it("keeps the T3 Welcome out of the Jones TestFlight build only", () => {
  expect(opensUpstreamWelcome("jones-testflight")).toBe(false);
  for (const variant of ["development", "preview", "production", undefined]) {
    expect(opensUpstreamWelcome(variant)).toBe(true);
  }
});
