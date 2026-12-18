import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeTest from "node:test";

const workflow = NodeFS.readFileSync(
  new URL("../../../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);

NodeTest.test("CI avoids unconditional Chromium apt work and duplicate per-job apt updates", () => {
  NodeAssert.doesNotMatch(workflow, /install --with-deps --only-shell chromium/);
  for (const job of ["test", "test_desktop"]) {
    const packageJob = workflow.split(`\n  ${job}:\n`)[1].split(/\n  [\w-]+:\n/)[0];
    NodeAssert.equal(packageJob.match(/node scripts\/jones\/ci\/apt-setup\.mjs/g)?.length, 1, job);
    NodeAssert.match(
      packageJob,
      job === "test" ? /build-essential\n/ : /build-essential libsecret-1-dev pkg-config/,
    );
    NodeAssert.match(packageJob, /command -v cc/);
  }
});

const { ensureChromium, resolvePlaywright } = await import("./chromium-setup.mjs");

function scenario(failures, repairError) {
  const events = [];
  let launches = 0;
  return {
    events,
    options: {
      chromium: {
        async launch(options) {
          NodeAssert.deepEqual(options, { headless: true, timeout: 30_000 });
          events.push("launch");
          if (launches++ < failures) throw new Error("browser unavailable");
          return {
            async close() {
              events.push("close");
            },
          };
        },
      },
      async installDependencies() {
        events.push("install-deps");
        if (repairError) throw repairError;
      },
      report() {
        events.push("diagnostic");
      },
    },
  };
}

NodeTest.test("a working browser closes without installing system dependencies", async () => {
  const { events, options } = scenario(0);
  await ensureChromium(options);
  NodeAssert.deepEqual(events, ["launch", "close"]);
});

NodeTest.test("failed launch repairs once and verifies a real second launch", async () => {
  const { events, options } = scenario(1);
  await ensureChromium(options);
  NodeAssert.deepEqual(events, ["launch", "diagnostic", "install-deps", "launch", "close"]);
});

NodeTest.test("an unsuccessful repair remains a failure without looping", async () => {
  const { events, options } = scenario(2);
  await NodeAssert.rejects(ensureChromium(options), /browser unavailable/);
  NodeAssert.deepEqual(events, ["launch", "diagnostic", "install-deps", "launch"]);
});

NodeTest.test("installer failure is preserved without attempting another browser", async () => {
  const failure = new Error("installer failed");
  const { events, options } = scenario(1, failure);
  await NodeAssert.rejects(ensureChromium(options), (error) => error === failure);
  NodeAssert.deepEqual(events, ["launch", "diagnostic", "install-deps"]);
});

NodeTest.test("unsupported workspaces fail before loading a package", () => {
  NodeAssert.throws(() => resolvePlaywright("apps/other"), /Unsupported Chromium workspace/);
});

const { headlessShellPath, run } = await import("./chromium-setup.mjs");

function registry(path) {
  return {
    findExecutable(name) {
      NodeAssert.equal(name, "chromium-headless-shell");
      return path === null ? undefined : { executablePath: () => path };
    },
  };
}

NodeTest.test("path names the installed headless shell and refuses a missing one", () => {
  const shell = "/cache/ms-playwright/chromium_headless_shell-1/chrome-headless-shell";
  NodeAssert.equal(
    headlessShellPath(registry(shell), (path) => path === shell),
    shell,
  );
  NodeAssert.throws(() => headlessShellPath(registry(shell), () => false), /not installed at/);
  NodeAssert.throws(() => headlessShellPath(registry(null), () => true), /not installed\.$/);
  NodeAssert.throws(
    () => headlessShellPath(registry("relative/shell"), () => true),
    /not installed/,
  );
});

NodeTest.test("modes dispatch without launching a browser for version or path", async () => {
  // Any existing absolute file stands in for the installed shell.
  let shell = process.execPath;
  const lines = [];
  const playwright = {
    version: "1.2.3",
    chromium: {
      launch() {
        throw new Error("a query mode must not launch a browser");
      },
    },
    registry: () => registry(shell),
  };
  const resolve = (workspace) => {
    NodeAssert.equal(workspace, "apps/server");
    return playwright;
  };
  const log = (line) => lines.push(line);
  await run(["apps/server", "version"], { resolve, log });
  await run(["apps/server", "path"], { resolve, log });
  NodeAssert.deepEqual(lines, ["1.2.3", process.execPath]);
  shell = "/nonexistent/chrome-headless-shell";
  await NodeAssert.rejects(run(["apps/server", "path"], { resolve, log }), /not installed at/);
  await NodeAssert.rejects(
    run(["apps/server", "other"], { resolve, log }),
    /Unsupported Chromium setup mode: other/,
  );
  NodeAssert.deepEqual(lines, ["1.2.3", process.execPath]);
});
