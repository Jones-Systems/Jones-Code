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

  it("checks the unit and waits out a pending restart before suggesting a stop", () => {
    // The unit check matches by name, so a Jones host adopted under it can be refused too.
    assert.include(message, "or a Jones host adopted under that legacy name");
    assert.include(message, "first run `t3 jones host status --base-dir /home/me/.t3`");
    assert.include(
      message,
      "an update restart is pending, wait for the restart instead of stopping it",
    );
    assert.include(message, "Stop and disable only a confirmed upstream unit");
    assert.notInclude(message, "An upstream T3 Code background service");
  });

  it("never recommends running upstream CLI commands", () => {
    for (const command of ["try `t3 update`", "run `npx t3@latest`", "`t3 service install`"]) {
      assert.notInclude(message, command);
    }
    assert.include(message, "do not use them");
    assert.include(message, "t3 jones host setup");
  });
});
