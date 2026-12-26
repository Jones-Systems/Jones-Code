import { expect, it, vi } from "vite-plus/test";

import { stubGlobal } from "../../test/render";
import { showBootError } from "./bootError";

function mountBootShell() {
  const bootShell = document.createElement("div");
  bootShell.id = "boot-shell";
  document.body.append(bootShell);
  return Object.assign(bootShell, { [Symbol.dispose]: () => bootShell.remove() });
}

it("offers Jones recovery help instead of an upstream download link on desktop", () => {
  using _consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  using bootShell = mountBootShell();
  using _bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "linux",
    cliCommand: { getState: () => Promise.reject(new Error("unavailable")) },
    onUpdateState: () => () => undefined,
    getUpdateState: () => new Promise(() => undefined),
  });

  showBootError(new Error("boom"));

  expect(bootShell.textContent).toContain(
    "To reinstall or recover Jones Code, follow docs/user/updating.md",
  );
  expect(bootShell.textContent).not.toContain("Download and reinstall");
  const hrefs = [...bootShell.querySelectorAll("a")].map((link) => link.href);
  expect(hrefs.some((href) => href.includes("t3.codes"))).toBe(false);
  expect(hrefs).toEqual([
    expect.stringContaining(
      "https://github.com/Jones-Systems/Jones-Code/issues/new?template=bug_report.yml",
    ),
  ]);
  expect(bootShell.querySelector("#boot-error-command code")?.textContent).toBe("t3 triage");
});
