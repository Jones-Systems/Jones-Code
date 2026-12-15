import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { cacheEnvironment } from "./server-result-manifest.mjs";

const workflow = NodeFS.readFileSync(
  NodePath.resolve(import.meta.dirname, "../../../.github/workflows/ci.yml"),
  "utf8",
);

function workflowJobs() {
  const jobs = workflow.slice(workflow.indexOf("\njobs:\n"));
  return Object.fromEntries(
    [...jobs.matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:\n|$(?![\s\S]))/gm)].map(
      ([, name, body]) => [name, body],
    ),
  );
}
const jobs = workflowJobs();
const permissions = (body) =>
  body
    .match(/^    permissions:\n((?: {6}[\w-]+: \w+\n)+)/m)?.[1]
    .trim()
    .split("\n")
    .map((line) => line.trim());
const R2_ENABLED = "vars.JONES_TASK_CACHE_URL != '' && vars.JONES_SERVER_R2_CACHE != 'off'";

NodeTest.test("test_server reads the repository and Actions only and never holds OIDC", () => {
  NodeAssert.deepEqual(permissions(jobs.test_server), ["contents: read", "actions: read"]);
  NodeAssert.doesNotMatch(jobs.test_server, /id-token/);
  NodeAssert.doesNotMatch(jobs.test_server, /ACTIONS_ID_TOKEN/);
});

NodeTest.test("only the Typecheck writer and the server publisher can mint OIDC tokens", () => {
  const granting = Object.entries(jobs)
    .filter(([, body]) => /id-token: write/.test(body))
    .map(([name]) => name)
    .sort();
  NodeAssert.deepEqual(granting, ["server_r2_publisher", "typecheck_writer"]);
  NodeAssert.deepEqual(permissions(jobs.server_r2_publisher), [
    "contents: read",
    "actions: read",
    "id-token: write",
  ]);
  // Phase 1 keeps its own grant, gate and mode.
  NodeAssert.deepEqual(permissions(jobs.typecheck_writer), ["contents: read", "id-token: write"]);
  NodeAssert.match(jobs.typecheck_writer, /mode: read-write/);
  NodeAssert.match(jobs.typecheck_writer, /uses: \.\/\.github\/actions\/jones-setup-task-cache/);
  NodeAssert.match(
    jobs.typecheck_writer,
    /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/,
  );
});

NodeTest.test("the publisher runs only for a canonical main push after fresh shards pass", () => {
  const publisher = jobs.server_r2_publisher;
  const condition = publisher
    .match(/^    if: >-\n([\s\S]*?)\n    runs-on:/m)?.[1]
    .replace(/\s+/g, " ");
  NodeAssert.ok(condition, "the publisher has a job-level condition");
  for (const required of [
    "needs.test_server.result == 'success'",
    "github.event_name == 'push'",
    "github.ref == 'refs/heads/main'",
    "github.repository == 'Jones-Systems/Jones-Code'",
    R2_ENABLED,
  ])
    NodeAssert.ok(condition.includes(required), required);
  NodeAssert.match(publisher, /^    needs: test_server$/m);
  NodeAssert.match(publisher, /^    name: Server Cache \(main R2 publisher\)$/m);
  // Advisory: a failure never fails main, and Check does not wait for it.
  NodeAssert.match(publisher, /^    continue-on-error: true$/m);
  const needed = jobs.check.match(/needs:\s*\[([\s\S]*?)\]/)[1];
  NodeAssert.doesNotMatch(needed, /server_r2_publisher/);
  // The shard receipts of this attempt are the only evidence, then the manifest, then the marker.
  NodeAssert.match(
    publisher,
    /pattern: test-cases-test_server-a\$\{\{ github\.run_attempt \}\}-s\*/,
  );
  NodeAssert.ok(
    publisher.indexOf("Download the fresh main shard receipts") <
      publisher.indexOf("Publish the server result manifest") &&
      publisher.indexOf("Publish the server result manifest") <
        publisher.indexOf("Upload the manifest marker"),
  );
  NodeAssert.match(publisher, /run: node scripts\/jones\/ci\/server-result-manifest\.mjs publish/);
  NodeAssert.match(publisher, /if: steps\.publish\.outputs\.published == 'true'/);
  NodeAssert.match(publisher, /name: \$\{\{ steps\.publish\.outputs\.marker_name \}\}/);
  NodeAssert.match(
    publisher,
    /- \*server_checkout\n\s+- \*pnpm_lockfile_verification\n\s+- \*server_setup_vp/,
  );
  NodeAssert.doesNotMatch(publisher, /T3_TASK_CACHE_READ_TOKEN|secrets\./);
});

NodeTest.test(
  "the read token reaches only the hosted shard command of a trusted same-repository pull request",
  () => {
    const body = jobs.test_server;
    const names = ["JONES_SERVER_R2_READ_TOKEN", "JONES_SERVER_R2_GITHUB_TOKEN"];
    for (const name of names) {
      const expression = body.match(
        new RegExp(`^ +${name}: >-\\n([\\s\\S]*?)\\n {8}run: \\|`, "m"),
      )?.[1];
      NodeAssert.ok(expression, name);
      const flat = expression.replace(/\s+/g, " ");
      for (const required of [
        "github.repository == 'Jones-Systems/Jones-Code'",
        "github.event_name == 'pull_request'",
        "github.event.pull_request.head.repo.full_name == github.repository",
        "github.actor != 'dependabot[bot]'",
        "github.event.pull_request.user.login != 'dependabot[bot]'",
        R2_ENABLED,
      ])
        NodeAssert.ok(flat.includes(required), `${name}: ${required}`);
    }
    NodeAssert.equal(body.match(/secrets\.T3_TASK_CACHE_READ_TOKEN/g).length, 1);
    // The carriers are unset before any branch; only the hosted command maps them back.
    const run = body.slice(body.indexOf('r2_read_token="${JONES_SERVER_R2_READ_TOKEN:-}"'));
    NodeAssert.ok(
      run.indexOf("unset JONES_SERVER_R2_READ_TOKEN JONES_SERVER_R2_GITHUB_TOKEN") <
        run.indexOf("run_shard() {"),
    );
    const hosted = run.match(
      /T3_TASK_CACHE_READ_TOKEN="\$r2_read_token" GH_TOKEN="\$r2_github_token" \\\n +node scripts\/jones\/ci\/server-hosted-run\.mjs/,
    );
    NodeAssert.ok(hosted);
    NodeAssert.equal(body.match(/T3_TASK_CACHE_READ_TOKEN/g).length, 2);
    // The serial and legacy branches get neither carrier nor token.
    const branches = run.slice(0, run.indexOf("server-hosted-run.mjs"));
    NodeAssert.doesNotMatch(branches, /\$r2_|T3_TASK_CACHE_READ_TOKEN/);
    const fresh = run.slice(run.indexOf('echo "Running the server shard fresh."'));
    NodeAssert.match(
      fresh,
      /^echo "Running the server shard fresh\."\n +\$\{\{ env\.TEST_COMMAND \}\}/,
    );
    NodeAssert.doesNotMatch(
      fresh.slice(0, fresh.indexOf("fi\n")),
      /\$r2_|T3_TASK_CACHE_READ_TOKEN/,
    );
  },
);

NodeTest.test(
  "JONES_SERVER_R2_CACHE=off restores the archive path and disables every R2 step",
  () => {
    const prepare = jobs.test_server
      .match(/- name: Prepare server result cache\n[\s\S]*?\n {8}continue-on-error/)[0]
      .replace(/\s+/g, " ");
    NodeAssert.ok(prepare.includes(`!(${R2_ENABLED})`));
    NodeAssert.ok(prepare.includes("vars.JONES_SERVER_RESULT_CACHE == 'on'"));
    // Every later legacy step is gated on that step succeeding, so one condition disables the chain.
    for (const step of [
      "Restore PR shard or look up the main seed",
      "Check the restored shard or main lookup",
    ])
      NodeAssert.match(
        jobs.test_server,
        new RegExp(
          `name: ${step}\\n(?: .+\\n)*? +if: steps\\.result_(?:cache|restore)\\.outcome == 'success'`,
        ),
      );
    NodeAssert.match(
      jobs.test_server,
      /JONES_RESULT_CACHE_READY: >-\n\s+\$\{\{ github\.event_name == 'pull_request' && steps\.result_check\.outcome == 'success'/,
    );
    // The manual pilot keeps its own enrollment.
    NodeAssert.match(jobs.server_cache_cold, /inputs\.server_cache_pilot == true/);
    NodeAssert.match(jobs.server_cache_warm, /needs\.server_cache_cold\.result == 'success'/);
    // The runtime switch agrees with the workflow switch.
    const environment = {
      JONES_TASK_CACHE_URL: "https://cache.example/projects/t3code",
      T3_TASK_CACHE_READ_TOKEN: "x".repeat(40),
    };
    NodeAssert.equal(
      cacheEnvironment({ ...environment, JONES_SERVER_R2_CACHE: "off" }).reason,
      "disabled",
    );
    NodeAssert.notEqual(
      cacheEnvironment({ ...environment, JONES_SERVER_R2_CACHE: "" }).reason,
      "disabled",
    );
  },
);

NodeTest.test("main keeps its serial fresh shards and receipts that name the event", () => {
  NodeAssert.match(
    jobs.test_server,
    /TEST_COMMAND: vp run --filter t3 test --shard \$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\}/,
  );
  NodeAssert.match(jobs.test_server, /- \*test_receipt\n\s+- \*test_receipt_upload/);
  const evidence = NodeFS.readFileSync(
    NodePath.resolve(import.meta.dirname, "test-evidence.cjs"),
    "utf8",
  );
  NodeAssert.match(evidence, /event: process\.env\.GITHUB_EVENT_NAME/);
  NodeAssert.match(evidence, /ref: process\.env\.GITHUB_REF/);
});
