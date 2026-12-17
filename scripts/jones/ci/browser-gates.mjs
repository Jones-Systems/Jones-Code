import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const root = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const companion = "apps/server/src/jones/previewCompanion/CompanionSimulator.test.ts";
const html = "apps/server/src/htmlRender/HtmlRender.test.ts";

export const requiredCases = [
  [
    companion,
    "mounts through the authenticated uplink and real CDP relay, drives and streams the companion page",
  ],
  [html, "matches preview media queries and text colors to the requested appearance"],
  [html, "uses the viewing client's palette for a preview of its thread"],
  [html, "keeps every local file but the page itself out of the browser"],
  [html, "keeps the page off this machine's local network"],
];

export function verifyBrowserCases(report) {
  if (!Array.isArray(report?.testResults)) throw new Error("Missing browser test report modules");
  const failures = [];
  for (const [file, title] of requiredCases) {
    const matches = report.testResults.flatMap((module) =>
      module.assertionResults
        .filter((assertion) => assertion.title === title)
        .map((assertion) => ({
          file: NodePath.resolve(root, module.name),
          status: assertion.status,
        })),
    );
    const [match] = matches;
    if (
      matches.length !== 1 ||
      match.file !== NodePath.resolve(root, file) ||
      match.status !== "passed"
    ) {
      const found = matches.map(({ file, status }) => `${file} (${status})`).join(", ");
      failures.push(
        `${file}: "${title}" must pass exactly once, found ${found || "no matching case"}`,
      );
    }
  }
  if (failures.length) throw new Error(failures.join("\n"));
}

async function main() {
  const executable = NodeChildProcess.execFileSync(
    process.execPath,
    ["scripts/jones/ci/chromium-setup.mjs", "apps/server", "path"],
    { cwd: root, encoding: "utf8" },
  ).trim();
  using scratch = NodeFS.mkdtempDisposableSync(
    NodePath.join(
      process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? NodePath.join(root, "node_modules"),
      "browser-gates-",
    ),
  );
  const output = NodePath.join(scratch.path, "test-results.json");
  const child = NodeChildProcess.spawn(
    "vp",
    [
      "test",
      "run",
      companion,
      html,
      "--maxWorkers=1",
      "--no-file-parallelism",
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${output}`,
    ],
    {
      cwd: root,
      detached: true,
      stdio: "inherit",
      env: {
        ...process.env,
        TMPDIR: scratch.path,
        TMP: scratch.path,
        TEMP: scratch.path,
        T3CODE_SERVER_BROWSER_SANDBOX: "1",
        T3CODE_TEST_HEADLESS_SHELL: executable,
        JONES_PREVIEW_COMPANION_CHROMIUM: executable,
        JONES_PREVIEW_COMPANION_SCRATCH: scratch.path,
      },
    },
  );
  // Forward CI cancellation to the owned Vitest process group, then clean up after it closes.
  let interrupted;
  const cancel = (signal) => {
    interrupted = signal;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  };
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    await new Promise((done, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        if (code === 0 && !interrupted) done();
        else
          reject(
            new Error(
              `Sandboxed server browser tests exited with ${interrupted ?? signal ?? code}`,
            ),
          );
      });
    });
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
  verifyBrowserCases(JSON.parse(NodeFS.readFileSync(output, "utf8")));
  console.log(`All ${requiredCases.length} required sandboxed server browser cases passed.`);
}

if (
  process.argv[1] &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  await main();
}
