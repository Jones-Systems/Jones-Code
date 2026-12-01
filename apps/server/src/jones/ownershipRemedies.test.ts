import { assert, describe, it } from "@effect/vitest";

import { olderBootServiceMessage } from "./ownershipRemedies.ts";

describe("olderBootServiceMessage", () => {
  const message = olderBootServiceMessage("/home/me/.t3");

  it("names the upstream unit and the state directory, and promises no server was stopped", () => {
    assert.include(message, "t3code.service");
    assert.include(message, "com.t3tools.t3code.service");
    assert.include(message, "/home/me/.t3");
    assert.include(message, "No server was stopped");
  });

  it("never recommends running upstream CLI commands", () => {
    for (const command of ["try `t3 update`", "run `npx t3@latest`", "`t3 service install`"]) {
      assert.notInclude(message, command);
    }
    assert.include(message, "do not use them");
    assert.include(message, "t3 jones host setup");
  });
});
