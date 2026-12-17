import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeTest from "node:test";
import { hostedServer } from "./server-hosted-lanes.mjs";

const hosted = {
  RUNNER_ENVIRONMENT: "github-hosted",
  RUNNER_OS: "Linux",
  ImageOS: "ubuntu24",
  GITHUB_JOB: "test_server",
};
const pullRequest = { ...hosted, GITHUB_EVENT_NAME: "pull_request" };
const canonicalMain = {
  ...hosted,
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: "Jones-Systems/Jones-Code",
};

NodeTest.test("a hosted pull request shard and a canonical main push shard run the lanes", () => {
  NodeAssert.equal(hostedServer(pullRequest), true);
  NodeAssert.equal(hostedServer(canonicalMain), true);
});

NodeTest.test("no other event, ref, repository or runner runs the hosted lanes", () => {
  const refused = {
    "a push to another branch": { ...canonicalMain, GITHUB_REF: "refs/heads/work/x" },
    "a push to a tag": { ...canonicalMain, GITHUB_REF: "refs/tags/main" },
    "a push to a look-alike ref": { ...canonicalMain, GITHUB_REF: "refs/heads/main2" },
    "a push with no ref": { ...canonicalMain, GITHUB_REF: undefined },
    "a fork's main": { ...canonicalMain, GITHUB_REPOSITORY: "someone/Jones-Code" },
    "a look-alike repository": {
      ...canonicalMain,
      GITHUB_REPOSITORY: "Jones-Systems/Jones-Code-fork",
    },
    "a push with no repository": { ...canonicalMain, GITHUB_REPOSITORY: undefined },
    "a manual run": { ...canonicalMain, GITHUB_EVENT_NAME: "workflow_dispatch" },
    "a scheduled run": { ...canonicalMain, GITHUB_EVENT_NAME: "schedule" },
    "no event": { ...canonicalMain, GITHUB_EVENT_NAME: undefined },
    "a self-hosted runner": { ...canonicalMain, RUNNER_ENVIRONMENT: "self-hosted" },
    "another operating system": { ...canonicalMain, RUNNER_OS: "macOS" },
    "another image": { ...canonicalMain, ImageOS: "ubuntu22" },
    "another job": { ...canonicalMain, GITHUB_JOB: "test_web" },
    "a pull request on a self-hosted runner": { ...pullRequest, RUNNER_ENVIRONMENT: "self-hosted" },
    "a pull request on another job": { ...pullRequest, GITHUB_JOB: "build" },
  };
  for (const [name, env] of Object.entries(refused))
    NodeAssert.equal(hostedServer(env), false, name);
  NodeAssert.equal(hostedServer({}), false);
});

// The workflow hands a shard the parallel command with this shell condition, and the lane runner
// refuses to start unless hostedServer agrees, so the two have to say yes to the same runs. The
// switches only the workflow knows (a serial control, the serial rollback) can only say no.
function workflowCondition() {
  const workflow = NodeFS.readFileSync(
    new URL("../../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  const branch = workflow.match(
    /elif (\[\[ "\$RUNNER_ENVIRONMENT" == github-hosted && "\$RUNNER_OS" == Linux && "\$\{ImageOS:-\}" == ubuntu24 &&\n[\s\S]*?\]\]); then/,
  )?.[1];
  NodeAssert.ok(branch, "the hosted lane branch of run_shard");
  return branch;
}

function shellAccepts(condition, env) {
  const environment = Object.fromEntries(
    Object.entries({
      PATH: process.env.PATH,
      JONES_SERVER_FRESH_CONTROL: "false",
      JONES_SERVER_MAIN_SERIAL: "false",
      ...env,
    }).filter(([, value]) => value !== undefined),
  );
  const run = NodeChildProcess.spawnSync(
    "bash",
    ["-c", `if ${condition}; then exit 0; else exit 3; fi`],
    {
      env: environment,
      encoding: "utf8",
    },
  );
  NodeAssert.ok(run.status === 0 || run.status === 3, run.stderr);
  return run.status === 0;
}

NodeTest.test("the workflow's parallel branch accepts exactly what the lane runner accepts", () => {
  const condition = workflowCondition();
  const environments = [
    pullRequest,
    canonicalMain,
    { ...canonicalMain, GITHUB_REF: "refs/heads/work/x" },
    { ...canonicalMain, GITHUB_REF: "refs/tags/main" },
    { ...canonicalMain, GITHUB_REF: "refs/heads/main2" },
    { ...canonicalMain, GITHUB_REF: undefined },
    { ...canonicalMain, GITHUB_REPOSITORY: "someone/Jones-Code" },
    { ...canonicalMain, GITHUB_REPOSITORY: "Jones-Systems/Jones-Code-fork" },
    { ...canonicalMain, GITHUB_REPOSITORY: undefined },
    { ...canonicalMain, GITHUB_EVENT_NAME: "workflow_dispatch" },
    { ...canonicalMain, GITHUB_EVENT_NAME: "schedule" },
    { ...canonicalMain, GITHUB_EVENT_NAME: undefined },
    { ...canonicalMain, RUNNER_ENVIRONMENT: "self-hosted" },
    { ...canonicalMain, RUNNER_OS: "macOS" },
    { ...canonicalMain, ImageOS: "ubuntu22" },
    { ...canonicalMain, ImageOS: undefined },
    { ...pullRequest, RUNNER_ENVIRONMENT: "self-hosted" },
    { ...pullRequest, ImageOS: "ubuntu22" },
    { ...pullRequest, GITHUB_REF: "refs/pull/7/merge", GITHUB_REPOSITORY: "fork/Jones-Code" },
  ];
  for (const env of environments)
    NodeAssert.equal(shellAccepts(condition, env), hostedServer(env), JSON.stringify(env));
  NodeAssert.equal(shellAccepts(condition, canonicalMain), true);
  NodeAssert.equal(shellAccepts(condition, pullRequest), true);

  // A serial control never takes the lanes; the serial rollback holds canonical main, and only
  // canonical main, on the serial shard.
  for (const env of [pullRequest, canonicalMain])
    NodeAssert.equal(
      shellAccepts(condition, { ...env, JONES_SERVER_FRESH_CONTROL: "true" }),
      false,
    );
  NodeAssert.equal(
    shellAccepts(condition, { ...canonicalMain, JONES_SERVER_MAIN_SERIAL: "true" }),
    false,
  );
  NodeAssert.equal(
    shellAccepts(condition, { ...pullRequest, JONES_SERVER_MAIN_SERIAL: "true" }),
    true,
  );
  for (const value of ["", "1", "TRUE", "yes"])
    NodeAssert.equal(
      shellAccepts(condition, { ...canonicalMain, JONES_SERVER_MAIN_SERIAL: value }),
      true,
      value,
    );
});
