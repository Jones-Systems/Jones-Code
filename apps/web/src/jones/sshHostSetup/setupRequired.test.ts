import { describe, expect, it } from "vite-plus/test";

import { isSshHostSetupRequired } from "./setupRequired";

describe("isSshHostSetupRequired", () => {
  it("recognizes the host's setup-required answer through the desktop IPC wrapper", () => {
    expect(
      isSshHostSetupRequired(
        "Error invoking remote method 'desktop:ensure-ssh-environment': SshCommandError: Set up Jones Code on this host with its managed service before connecting: service state is missing.",
      ),
    ).toBe(true);
  });

  it("leaves not-ready and transport failures retryable", () => {
    for (const message of [
      "SshCommandError: Jones Code on this host is not ready yet; it may still be restarting after an update. Try again shortly: managed server port is invalid.",
      "ssh: connect to host devbox port 22: Connection refused",
      "descriptor unavailable",
    ]) {
      expect(isSshHostSetupRequired(message), message).toBe(false);
    }
  });
});
