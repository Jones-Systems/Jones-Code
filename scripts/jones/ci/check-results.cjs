const LINUX_GATES = {
  typecheck: "typecheck",
  typecheck_writer: "typecheck_writer",
  build: "build",
  test_swap_cli: "test_swap_cli",
  test_web: "test_web",
  test_web_install_rehearsal: "test_web_install_rehearsal",
  test_desktop: "test_desktop",
  test_mobile: "test_mobile",
  test_client_runtime: "test_client_runtime",
  test_server: "test_server",
  rust: "rust",
  release_smoke: "release_smoke",
};
const NATIVE_GATES = {
  mobile_native_static_analysis: "mobile",
  native_enrollment_qualification: "enrollment",
  native_enrollment_qualification_macos: "enrollment",
  jones_darwin_server_tests: "darwin_server",
};
const REQUIRED_JOBS = [
  "lint",
  "test",
  "linux_changes",
  "native_changes",
  ...Object.keys(LINUX_GATES),
  ...Object.keys(NATIVE_GATES),
];

// A main push or manual run selects every one of these Linux suites unless it replays the exact
// tree a pull request qualified. Test Web Install Rehearsal is selected only when the web shards
// are not, and Typecheck has its own main cache writer route, so neither belongs here.
const FULL_MAIN_GATES = new Set([
  "build",
  "test_swap_cli",
  "test_web",
  "test_server",
  "test_desktop",
  "test_mobile",
  "test_client_runtime",
  "rust",
  "release_smoke",
]);

/**
 * `event` is the workflow event when the caller knows it. Outside a pull request it removes the
 * classifier's authority to skip a full-qualification suite unless it declared a main tree replay,
 * which only a push may do.
 */
function failures(results, { event } = {}) {
  const failed = new Set(REQUIRED_JOBS.filter((name) => !results[name]));
  const replay = results.linux_changes?.outputs?.main_tree_replay;
  if (event && (!["true", "false"].includes(replay) || (replay === "true" && event !== "push"))) {
    failed.add("linux_changes");
  }
  const replayed = event === "push" && replay === "true";
  for (const [classifier, gates] of [
    ["linux_changes", LINUX_GATES],
    ["native_changes", NATIVE_GATES],
  ]) {
    if (
      Object.values(gates).some(
        (output) => !["true", "false"].includes(results[classifier]?.outputs?.[output]),
      )
    ) {
      failed.add(classifier);
    }
  }
  for (const [name, job] of Object.entries(results)) {
    if (job.result === "success") continue;
    const classifier = LINUX_GATES[name]
      ? "linux_changes"
      : NATIVE_GATES[name]
        ? "native_changes"
        : null;
    const output = LINUX_GATES[name] ?? NATIVE_GATES[name];
    const mustRun = event && event !== "pull_request" && FULL_MAIN_GATES.has(LINUX_GATES[name]);
    if (
      job.result === "skipped" &&
      (!mustRun || replayed) &&
      classifier &&
      results[classifier]?.result === "success" &&
      results[classifier]?.outputs?.[output] === "false" &&
      (name !== "native_enrollment_qualification" ||
        (results.linux_changes?.result === "success" &&
          results.linux_changes.outputs?.test_server === "false"))
    )
      continue;
    failed.add(name);
  }
  return [...failed];
}

function main() {
  const results = JSON.parse(process.env.RESULTS);
  for (const [name, job] of Object.entries(results)) console.log(`${name}: ${job.result}`);
  const failed = failures(results, { event: process.env.GITHUB_EVENT_NAME });
  if (failed.length) {
    console.error(`Required jobs did not pass: ${failed.join(", ")}`);
    process.exitCode = 1;
  }
}

module.exports = { failures, LINUX_GATES, NATIVE_GATES, REQUIRED_JOBS };
if (require.main === module) main();
