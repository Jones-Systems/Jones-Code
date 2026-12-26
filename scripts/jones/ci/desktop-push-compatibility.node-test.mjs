import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import * as NodeZlib from "node:zlib";
import { PROFILES } from "../ci-native-gate/native-gate.mjs";
import {
  nightlyDecision,
  scheduledPickerDecision,
  verifyScheduledSelection,
} from "./nightly-mac-artifact.mjs";

const workflow = await NodeFSP.readFile(
  new URL("../../../.github/workflows/artifact-desktop-mac.yml", import.meta.url),
  "utf8",
);
const repository = "Jones-Systems/Jones-Code";
const root = `repos/${repository}`;
const source = "b".repeat(40),
  installed = "a".repeat(40),
  tree = "c".repeat(40);
const workflowPath = ".github/workflows/artifact-desktop-mac.yml";
const version = "0.1.2-preview.20261002.101.2";
const payloadName = `T3-Code-${version}-arm64.dmg`;
const hash = (bytes) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const expression = (text, github, bindings) =>
  NodeVM.runInNewContext(text, { github, ...bindings }, { timeout: 1000 });
const context = (event_name, ref = "refs/heads/main", pr) => ({
  repository,
  event_name,
  ref,
  event: { pull_request: pr ?? { head: { repo: {} } } },
});

NodeTest.test("the DMG installs the frozen workspace closure used by its PR gate", () => {
  const sharedRequire = NodeModule.createRequire(
    new URL("../../../packages/shared/package.json", import.meta.url),
  );
  const { parse } = sharedRequire("yaml");
  const { steps } = parse(workflow).jobs.build;
  const setup = steps.find((step) => step.uses?.startsWith("voidzero-dev/setup-vp@"));
  NodeAssert.equal(setup.with.cache, false);
  const filters = PROFILES["desktop-artifact"].lockfileImporters.map((dir) => {
    const { name } = sharedRequire(`../../${dir}/package.json`);
    return `--filter=${name}...`;
  });
  const install = setup.with["run-install"];
  NodeAssert.equal(typeof install, "string", "setup-vp must receive a filtered install");
  NodeAssert.deepEqual(parse(install).args.toSorted(), ["--frozen-lockfile", ...filters].sort());
});

NodeTest.test("every canonical main push publishes a genuine compatibility artifact", () => {
  const triggers = workflow.split("\non:\n")[1].split("\npermissions:")[0];
  const push = triggers.match(/\n  push:\n([\s\S]*?)(?=\n  \w|$)/)?.[1];
  NodeAssert.ok(push, "push-only installed clients need ongoing main-push publication");
  NodeAssert.match(push, /^    branches: \[main\]\s*$/);
  NodeAssert.doesNotMatch(
    push,
    /paths(?:-ignore)?:/,
    "all qualifying main sources must be discoverable",
  );
  for (const route of ["schedule", "workflow_dispatch", "pull_request"])
    NodeAssert.match(triggers, new RegExp(`\\n  ${route}:`));
  const condition = workflow.match(/\n    if: >-\n([\s\S]*?)\n    runs-on:/)[1].trim();
  const evaluate = (condition, github, result = "skipped", duplicate = "", cancelled = false) =>
    expression(condition, github, {
      cancelled: () => cancelled,
      needs: { nightly_preflight: { result, outputs: { duplicate } } },
    });
  for (const event of ["push", "workflow_dispatch"]) {
    NodeAssert.equal(evaluate(condition, context(event)), true);
    NodeAssert.equal(evaluate(condition, context(event), "success", "true"), true);
  }
  NodeAssert.equal(evaluate(condition, context("push", "refs/heads/other")), false);
  NodeAssert.equal(evaluate(condition, context("schedule"), "success", "true"), false);
  NodeAssert.equal(evaluate(condition, context("schedule"), "success"), true);
  NodeAssert.equal(evaluate(condition, context("schedule"), "failure", "true"), true);
  NodeAssert.equal(evaluate(condition, context("schedule"), "cancelled"), true);
  NodeAssert.equal(evaluate(condition, context("schedule"), "success", "", true), false);
  NodeAssert.equal(
    evaluate(
      condition,
      context("pull_request", "refs/pull/12/merge", {
        number: 12,
        head: { repo: { full_name: repository } },
      }),
    ),
    true,
  );
  NodeAssert.equal(
    evaluate(
      condition,
      context("pull_request", "refs/pull/12/merge", {
        number: 12,
        head: { repo: { full_name: "other/fork" } },
      }),
    ),
    false,
  );
  NodeAssert.equal(evaluate(condition, { ...context("push"), repository: "other/fork" }), false);
  NodeAssert.match(workflow, /SOURCE_COMMIT: \$\{\{ github.sha \}\}/);
  NodeAssert.match(workflow, /event: process.env.GITHUB_EVENT_NAME, ref: process.env.GITHUB_REF/);
  NodeAssert.match(
    workflow,
    /name: desktop-mac-arm64-\$\{\{ github.run_id \}\}-\$\{\{ github.run_attempt \}\}--\$\{\{ steps.version.outputs.value \}\}/,
  );
  const upload = workflow
    .split("      - name: Upload DMG and checksum\n")[1]
    .split("\n      - name:")[0];
  NodeAssert.match(upload, /retention-days: 7/);
});

NodeTest.test("schedule and manual builds cannot cancel the sole compatibility push", () => {
  const group = workflow.match(/\n  group: (.*)\n/)[1];
  const evaluate = (github) =>
    group.replace(/\$\{\{(.*?)\}\}/g, (_, text) => expression(text, github));
  const push = evaluate(context("push"));
  NodeAssert.notEqual(push, evaluate(context("schedule")));
  NodeAssert.notEqual(push, evaluate(context("workflow_dispatch")));
  NodeAssert.equal(
    push,
    evaluate(context("push")),
    "new main pushes share one concurrency group so pending merges collapse to latest",
  );
  const cancelInProgress = workflow.match(/\n  cancel-in-progress: \$\{\{(.*)\}\}\n/)?.[1];
  NodeAssert.ok(cancelInProgress, "cancel-in-progress must be an event-gated expression");
  NodeAssert.equal(
    expression(cancelInProgress, context("push")),
    false,
    "in-flight main push builds must finish instead of starving on consecutive merges",
  );
  for (const event of ["pull_request", "schedule", "workflow_dispatch"]) {
    NodeAssert.equal(expression(cancelInProgress, context(event)), true, event);
  }
});

// Git-object snapshots keep CI independent of shallow history and future consumer changes.
// Only module specifiers change for loading; qualification and staging execute verbatim.
const frozen = JSON.parse(
  await NodeFSP.readFile(new URL("./fixtures/pre590/consumer.json", import.meta.url)),
);
NodeAssert.equal(frozen.revision, "e85e058eb7435cab22ba4486c263067755dd098f");
NodeAssert.equal(frozen.repository, repository);
NodeAssert.equal(
  frozen.files["packages/shared/src/jones/jonesActions.ts"].blob,
  "f380879eaaa50a1bf9939ff546a0ebfbbcb9cc9b",
);
const require = NodeModule.createRequire(new URL("../../package.json", import.meta.url));
const modules = new Map();
function frozenModule(file) {
  if (modules.has(file)) return modules.get(file);
  const entry = frozen.files[file];
  NodeAssert.equal(hash(entry.source), entry.sha256, file);
  NodeAssert.equal(
    NodeCrypto.createHash("sha1")
      .update(`blob ${Buffer.byteLength(entry.source)}\0`)
      .update(entry.source)
      .digest("hex"),
    entry.blob,
    file,
  );
  const js = NodeModule.stripTypeScriptTypes(entry.source).replace(
    /(from\s+)(["'])([^"']+)\2/g,
    (_, prefix, quote, specifier) => {
      const resolved = specifier.startsWith(".")
        ? frozenModule(NodePath.posix.join(NodePath.posix.dirname(file), specifier))
        : specifier === "@t3tools/contracts/jones/fleet-updates"
          ? frozenModule("packages/contracts/src/jones/fleetUpdates/source.ts")
          : specifier.startsWith("node:")
            ? specifier
            : NodeURL.pathToFileURL(require.resolve(specifier)).href;
      return `${prefix}${quote}${resolved}${quote}`;
    },
  );
  const url = `data:text/javascript;base64,${Buffer.from(js).toString("base64")}`;
  modules.set(file, url);
  return url;
}
const { JonesActionsClient } = await import(
  frozenModule("packages/shared/src/jones/jonesActions.ts")
);

// Real stored ZIP records exercise the old authenticated envelope and receipt decoder.
function zip(entries) {
  const locals = [],
    centrals = [];
  let offset = 0;
  for (const [filename, text] of entries) {
    const name = Buffer.from(filename),
      data = Buffer.from(text);
    const local = Buffer.alloc(30),
      central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(NodeZlib.crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(NodeZlib.crc32(data), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100600 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(centrals),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function fixture(options = {}) {
  const payload = "synthetic DMG bytes; never mounted or executed";
  const receipt = {
    schema: 1,
    repository,
    source,
    tree,
    workflow: workflowPath,
    event: "push",
    ref: "refs/heads/main",
    runId: "101",
    runAttempt: "2",
    version,
    platform: "darwin",
    architecture: "arm64",
    artifact: payloadName,
    sha256: hash(payload),
    ...options.receipt,
  };
  const envelope = zip([
    ["ARTIFACT.json", JSON.stringify(receipt)],
    ["SOURCE_COMMIT", source],
    [`${payloadName}.sha256`, `${hash(payload)}  ${payloadName}\n`],
    [payloadName, payload],
  ]);
  const run = {
    path: workflowPath,
    id: 101,
    workflow_id: 5,
    run_attempt: 2,
    head_sha: source,
    head_branch: "main",
    event: "push",
    status: "completed",
    conclusion: "success",
    repository: { id: 77, full_name: repository },
    head_repository: { id: 77, full_name: repository },
  };
  const ci = { ...run, id: 99, path: ".github/workflows/ci.yml", ...options.ci };
  const artifact = {
    id: 301,
    name: `desktop-mac-arm64-101-2--${version}`,
    size_in_bytes: envelope.length,
    expired: false,
    expires_at: "2026-10-09T12:00:00Z",
    digest: `sha256:${hash(envelope)}`,
    workflow_run: {
      id: 101,
      repository_id: 77,
      head_repository_id: 77,
      head_branch: "main",
      head_sha: source,
    },
    ...options.artifact,
  };
  const calls = [];
  const client = new JonesActionsClient({
    now: () => Date.parse("2026-10-02T12:00:00Z"),
    transport: {
      async api(endpoint) {
        calls.push(endpoint);
        if (endpoint === `${root}/commits/main`) return { sha: source };
        if (endpoint === `${root}/git/commits/${source}`)
          return { sha: source, tree: { sha: tree } };
        if (endpoint === `${root}/compare/${installed}...${source}?per_page=1`)
          return { status: "ahead", merge_base_commit: { sha: installed } };
        if (endpoint.startsWith(`${root}/actions/workflows/artifact-desktop-mac.yml/runs?`)) {
          NodeAssert.equal(new URLSearchParams(endpoint.split("?")[1]).get("event"), "push");
          return { workflow_runs: [{ ...run, ...options.listed }] };
        }
        if (endpoint.startsWith(`${root}/actions/workflows/ci.yml/runs?`))
          return { workflow_runs: [ci] };
        if (endpoint === `${root}/actions/runs/101`) return { ...run, ...options.live };
        if (endpoint === `${root}/actions/runs/99`) return ci;
        if (endpoint === `${root}/actions/runs/101/artifacts?per_page=100&page=1`)
          return { artifacts: [artifact] };
        if (endpoint === `${root}/actions/artifacts/301`) return artifact;
        throw new Error(`Unexpected synthetic endpoint: ${endpoint}`);
      },
      async download(id, destination) {
        NodeAssert.equal(id, 301);
        await NodeFSP.writeFile(destination, options.corrupt ? Buffer.from("corrupt") : envelope, {
          flag: "wx",
        });
      },
    },
  });
  return { client, calls };
}
const check = (client) =>
  client.check({ installedSource: installed, platform: "darwin", architecture: "arm64" });
async function withCache(run) {
  const cache = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "desktop-push-compatibility-"),
  );
  try {
    await run(cache);
  } finally {
    await NodeFSP.rm(cache, { recursive: true, force: true });
    await NodeAssert.rejects(NodeFSP.lstat(cache), { code: "ENOENT" });
  }
}

NodeTest.test(
  "the frozen pre-590 consumer discovers and stages a genuine push with exact-source CI",
  async () => {
    const { client, calls } = fixture();
    const result = await check(client);
    NodeAssert.equal(result.state, "available");
    NodeAssert.equal(result.candidate.source, source);
    NodeAssert.equal(result.candidate.ciRunId, 99);
    await withCache(async (cache) => {
      const staged = await client.stage(result.candidate, cache);
      NodeAssert.equal(staged.candidate.source, source);
    });
    NodeAssert.ok(
      calls.some((call) => call.includes(`ci.yml/runs?branch=main&event=push&head_sha=${source}`)),
    );
  },
);

NodeTest.test(
  "the frozen consumer rejects scheduled discovery, changed live events, and mismatched CI/source",
  async () => {
    const blocked = { state: "blocked", reason: "unavailable", retryAfterMs: 240000 };
    const building = { state: "building", retryAfterMs: 240000 };
    for (const [options, expected] of [
      [{ listed: { event: "schedule" } }, blocked],
      [{ live: { event: "schedule" } }, blocked],
      [{ ci: { event: "schedule" } }, building],
      [{ ci: { conclusion: "failure" } }, blocked],
      [{ ci: { head_sha: "d".repeat(40) } }, building],
      [
        {
          artifact: {
            workflow_run: {
              id: 101,
              repository_id: 77,
              head_repository_id: 77,
              head_branch: "main",
              head_sha: installed,
            },
          },
        },
        blocked,
      ],
    ]) {
      const result = await check(fixture(options).client);
      NodeAssert.deepEqual(result, expected, JSON.stringify(options));
    }
  },
);

NodeTest.test(
  "the frozen consumer rejects relabelled receipts, source mismatches, and unauthenticated bytes",
  async () => {
    for (const options of [
      { receipt: { event: "schedule" } },
      { receipt: { event: "workflow_dispatch" } },
      { receipt: { source: installed } },
      { corrupt: true },
    ]) {
      const { client } = fixture(options);
      const result = await check(client);
      NodeAssert.equal(result.state, "available");
      await withCache(async (cache) => {
        await NodeAssert.rejects(client.stage(result.candidate, cache), {
          reason: options.corrupt ? "integrity" : "unqualified",
        });
      });
    }
  },
);

const identity = { id: 1394424242, full_name: repository };
const now = Date.parse("2026-11-28T17:48:35Z");
const anchor = "2026-11-28T17:48:33Z";
const pickerPath = ".github/workflows/jones-packaged-picker.yml";
const pickerWorkflow = await NodeFSP.readFile(
  new URL(`../../../${pickerPath}`, import.meta.url),
  "utf8",
);
const pushId = 46171687590;
const nightlyId = 46172446676;
const pickerId = 46172398688;
const nightlyInput = {
  event: "schedule",
  ref: "refs/heads/main",
  repo: repository,
  sha: source,
  id: nightlyId,
  run_attempt: 1,
};

function apiFixture() {
  const run = {
    id: pushId,
    run_attempt: 1,
    workflow_id: 369852145,
    path: workflowPath,
    event: "push",
    display_title: "Main source",
    repository: identity,
    head_repository: identity,
    head_sha: source,
    head_branch: "main",
    status: "completed",
    conclusion: "success",
    run_started_at: "2026-11-28T17:30:00Z",
    updated_at: "2026-11-28T17:37:59Z",
  };
  const nightly = {
    ...run,
    id: nightlyId,
    event: "schedule",
    run_started_at: anchor,
  };
  const picker = {
    ...run,
    id: pickerId,
    workflow_id: 420551288,
    path: pickerPath,
    event: "workflow_run",
    display_title: `Jones packaged picker · push ${pushId}/1`,
    run_started_at: "2026-11-28T17:38:01Z",
    updated_at: "2026-11-28T17:42:33Z",
  };
  const artifact = {
    id: 15273927553,
    name: `desktop-mac-arm64-${pushId}-1--0.1.12-preview.20261128.${pushId}.1`,
    size_in_bytes: 243109575,
    digest: `sha256:${"c".repeat(64)}`,
    expired: false,
    created_at: "2026-11-28T17:37:55Z",
    expires_at: "2026-12-05T17:37:51Z",
    workflow_run: {
      id: pushId,
      head_sha: source,
      head_branch: "main",
      repository_id: identity.id,
      head_repository_id: identity.id,
    },
  };
  const nativeJob = {
    run_id: pickerId,
    run_attempt: 1,
    head_sha: source,
    name: "Native packaged picker (diagnostic)",
    status: "completed",
    conclusion: "success",
    started_at: "2026-11-28T17:39:31Z",
    completed_at: "2026-11-28T17:42:33Z",
  };
  const replies = {
    [`actions/runs/${nightlyId}/attempts/1`]: nightly,
    [`actions/workflows/artifact-desktop-mac.yml/runs?branch=main&event=push&head_sha=${source}&per_page=100`]:
      { total_count: 1, workflow_runs: [run] },
    [`actions/runs/${pushId}/artifacts?per_page=100`]: {
      total_count: 1,
      artifacts: [artifact],
    },
    [`actions/workflows/jones-packaged-picker.yml/runs?branch=main&event=workflow_run&head_sha=${source}&per_page=100`]:
      { total_count: 1, workflow_runs: [picker] },
    [`actions/runs/${pickerId}/attempts/1/jobs?per_page=100`]: {
      total_count: 1,
      jobs: [nativeJob],
    },
    [`actions/runs/${pickerId}/attempts/1`]: { ...picker },
    [`actions/runs/${pickerId}`]: { ...picker },
    [`actions/runs/${pushId}/attempts/1`]: { ...run },
    [`actions/runs/${pushId}`]: { ...run },
  };
  return {
    run,
    nightly,
    artifact,
    picker,
    nativeJob,
    replies,
    api: async (path) => {
      NodeAssert.ok(Object.hasOwn(replies, path), path);
      return replies[path];
    },
  };
}

NodeTest.test(
  "nightly skips only with the exact push attempt, DMG and completed native picker",
  async () => {
    const { api } = apiFixture();
    NodeAssert.deepEqual(await nightlyDecision(nightlyInput, api, now), {
      skip: true,
      reason: `Push ${pushId}/1, DMG 15273927553, picker ${pickerId}/1`,
    });
    for (const event of ["push", "pull_request", "workflow_dispatch"]) {
      let lookup = false;
      const result = await nightlyDecision(
        { ...nightlyInput, event },
        async () => {
          lookup = true;
        },
        now,
      );
      NodeAssert.equal(result.skip, false, event);
      NodeAssert.equal(lookup, false, event);
    }
  },
);

NodeTest.test(
  "nightly falls back for absent, ambiguous, stale, mismatched or failed proof",
  async () => {
    const pushList = `actions/workflows/artifact-desktop-mac.yml/runs?branch=main&event=push&head_sha=${source}&per_page=100`;
    const dmgList = `actions/runs/${pushId}/artifacts?per_page=100`;
    const cases = {
      "absent push": ({ replies }) => (replies[pushList] = { total_count: 0, workflow_runs: [] }),
      "ambiguous pushes": ({ replies, run }) =>
        (replies[pushList] = {
          total_count: 2,
          workflow_runs: [run, { ...run, id: pushId + 1 }],
        }),
      "incomplete list": ({ replies }) => (replies[pushList].total_count = 2),
      "stale push": ({ run }) => (run.run_started_at = "2026-11-27T17:48:34Z"),
      "different SHA": ({ run }) => (run.head_sha = "d".repeat(40)),
      "different workflow": ({ run }) => (run.workflow_id += 1),
      "different event": ({ run }) => (run.event = "schedule"),
      "different head repository": ({ run }) => (run.head_repository = { ...identity, id: 1 }),
      "failed producer": ({ run }) => (run.conclusion = "failure"),
      "producer rerun": ({ replies }) => (replies[`actions/runs/${pushId}`].run_attempt = 2),
      "attempt mismatch": ({ replies }) => (replies[`actions/runs/${pushId}/attempts/1`].id += 1),
      "no DMG": ({ replies }) => (replies[dmgList] = { total_count: 0, artifacts: [] }),
      "ambiguous DMG": ({ replies, artifact }) =>
        (replies[dmgList] = {
          total_count: 2,
          artifacts: [artifact, { ...artifact, id: artifact.id + 1 }],
        }),
      "expired DMG": ({ artifact }) => (artifact.expired = true),
      "short retention": ({ artifact }) => (artifact.expires_at = "2026-11-29T18:48:35Z"),
      "malformed expiry": ({ artifact }) => (artifact.expires_at = "2026-11-31T18:48:35Z"),
      "wrong version attempt": ({ artifact }) =>
        (artifact.name = artifact.name.replace(/\.1$/, ".2")),
      "wrong DMG SHA": ({ artifact }) => (artifact.workflow_run.head_sha = "d".repeat(40)),
      "wrong DMG run": ({ artifact }) => (artifact.workflow_run.id += 1),
      "wrong digest": ({ artifact }) => (artifact.digest = "unavailable"),
      "picker lacks trigger binding": ({ picker }) =>
        (picker.display_title = "Jones packaged picker"),
      "picker still running at cutoff": ({ picker }) =>
        (picker.updated_at = "2026-11-28T17:49:30Z"),
      "picker native skipped": ({ nativeJob }) => (nativeJob.conclusion = "skipped"),
      "picker rerun": ({ replies }) => (replies[`actions/runs/${pickerId}`].run_attempt = 2),
    };
    for (const [label, corrupt] of Object.entries(cases)) {
      const fixture = apiFixture();
      corrupt(fixture);
      NodeAssert.equal((await nightlyDecision(nightlyInput, fixture.api, now)).skip, false, label);
    }
    const fixture = apiFixture();
    for (const failingPath of Object.keys(fixture.replies)) {
      const result = await nightlyDecision(
        nightlyInput,
        async (path) => {
          if (path === failingPath) throw new Error("API unavailable");
          return fixture.api(path);
        },
        now,
      );
      NodeAssert.equal(result.skip, false, failingPath);
    }
  },
);

NodeTest.test(
  "scheduled picker recognizes only an explicit skip for the triggering attempt",
  async () => {
    const { nightly } = apiFixture();
    const job = {
      run_id: nightlyId,
      run_attempt: 1,
      head_sha: source,
      status: "completed",
      conclusion: "success",
    };
    const build = { ...job, name: "Unsigned Apple Silicon DMG" };
    const marker = { name: "Record duplicate nightly", status: "completed", conclusion: "success" };
    const preflight = { ...job, name: "Check for a qualified push DMG", steps: [marker] };
    const api = async (path) => {
      NodeAssert.equal(path, `actions/runs/${nightlyId}/attempts/1/jobs?per_page=100`);
      return { total_count: 2, jobs: [build, preflight] };
    };
    NodeAssert.equal(await scheduledPickerDecision(nightly, api), "locate");
    build.conclusion = "skipped";
    NodeAssert.equal(await scheduledPickerDecision(nightly, api), "skip");
    marker.conclusion = "skipped";
    await NodeAssert.rejects(scheduledPickerDecision(nightly, api), /skip is unproved/);
    verifyScheduledSelection(nightly, { run: nightly });
    NodeAssert.throws(
      () => verifyScheduledSelection(nightly, { run: { ...nightly, run_attempt: 2 } }),
      /triggering scheduled attempt/,
    );
  },
);

NodeTest.test(
  "deduped nightly picker cannot enter the push concurrency group or native path",
  () => {
    const group = pickerWorkflow.match(/\n  group: (.*)\n/)[1];
    const evaluate = (event) =>
      group.replace(/\$\{\{(.*?)\}\}/g, (_, text) =>
        expression(text, {
          event_name: "workflow_run",
          event: { pull_request: {}, workflow_run: { event, head_sha: source } },
        }),
      );
    NodeAssert.equal(evaluate("push"), `jones-packaged-picker-workflow_run-${source}`);
    NodeAssert.notEqual(evaluate("push"), evaluate("schedule"));
    NodeAssert.match(
      pickerWorkflow,
      /format\('Jones packaged picker · push \{0\}\/\{1\}', github\.event\.workflow_run\.id, github\.event\.workflow_run\.run_attempt\)/,
    );
    const locate = pickerWorkflow.split("  locate:\n")[1].split("\n  picker:\n")[0];
    const steps = locate.split("      - name: ");
    for (const name of [
      "Setup Vite+",
      "Locate producer within a finite budget",
      "Preserve producer selection",
    ]) {
      const step = steps.find((part) => part.startsWith(name));
      const condition = step.match(/\n        if: (.*)\n/)[1];
      const canRun = (duplicate) =>
        expression(condition, {}, { steps: { nightly: { outputs: { duplicate } } } });
      NodeAssert.equal(canRun("true"), false, name);
      NodeAssert.equal(canRun(""), true, name);
    }
    NodeAssert.match(locate, /applicable: \$\{\{ steps\.producer\.outputs\.applicable \}\}/);
  },
);

NodeTest.test("native picker requires a successful selection even when the PR gate skips", () => {
  const picker = pickerWorkflow.split("\n  picker:\n")[1];
  NodeAssert.match(picker, /^    needs: locate$/m);
  const condition = picker.match(/\n    if: (?:>-\n)?([\s\S]*?)\n    runs-on:/)[1].trim();
  const hasStatusCheck = /\b(?:success|failure|cancelled|always)\(\)/.test(condition);
  const canRun = (gate, result, applicable, cancelled = false) => {
    // Actions applies implicit success() across the entire needs chain without a status check.
    if (!hasStatusCheck && (gate !== "success" || result !== "success")) return false;
    return expression(
      condition,
      {},
      {
        cancelled: () => cancelled,
        needs: { locate: { result, outputs: { applicable } } },
      },
    );
  };
  NodeAssert.equal(canRun("skipped", "success", "true"), true, "push or scheduled DMG");
  NodeAssert.equal(canRun("success", "success", "true"), true, "eligible PR");
  NodeAssert.equal(canRun("success", "skipped", ""), false, "PR gate declined the build");
  NodeAssert.equal(canRun("success", "success", "false"), false, "inapplicable PR");
  NodeAssert.equal(canRun("skipped", "success", ""), false, "duplicate nightly or missing output");
  NodeAssert.equal(canRun("skipped", "failure", ""), false, "no DMG");
  for (const result of ["failure", "cancelled", "skipped"]) {
    NodeAssert.equal(canRun("skipped", result, "true"), false, result);
  }
  NodeAssert.equal(canRun("skipped", "success", "true", true), false, "workflow cancelled");
});
