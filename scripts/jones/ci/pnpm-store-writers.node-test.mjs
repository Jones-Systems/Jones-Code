// One pnpm store is about 2 GB of the repository's 10 GB Actions cache, and a store saved outside
// main is readable only from its own ref. Pull requests and manual branch runs therefore restore
// main's store and never save one. This scans every workflow, through local composite actions.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const ROOT = NodePath.resolve(import.meta.dirname, "../../..");
const { parse } = NodeModule.createRequire(NodePath.join(ROOT, "packages/shared/package.json"))(
  "yaml",
);

const ON_MAIN = "github.ref == 'refs/heads/main'";
// Not implied by ON_MAIN: a merged pull request's `closed` event carries the base ref.
const NOT_PULL_REQUEST = "github.event_name != 'pull_request'";
const SETUP_ACTION = /^(?:voidzero-dev\/setup-vp|actions\/setup-node|pnpm\/action-setup)@/;
const CACHE_ACTION = /^[^/]+\/cache(?:\/save)?@/;
const STORE_PATH = /pm cache dir|pnpm store path|pnpm\/store|\.pnpm-store/;

const readRepository = (file) => NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8");

/** Terms that must all hold. A top-level `||` guarantees none of them. */
function requiredTerms(condition) {
  const expression = String(condition ?? "")
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, "$1");
  const terms = [""];
  let depth = 0;
  for (const token of expression.split(/(&&|\|\||[()])/)) {
    if (token === "(") depth += 1;
    if (token === ")") depth -= 1;
    if (depth === 0 && token === "||") return [];
    if (depth === 0 && token === "&&") terms.push("");
    else terms[terms.length - 1] += token;
  }
  return terms.map((term) => term.trim().replace(/\s+/g, " "));
}

function savesStore(step, steps) {
  const uses = step.uses ?? "";
  if (SETUP_ACTION.test(uses)) {
    return !["", "false"].includes(String(step.with?.cache ?? ""));
  }
  if (!CACHE_ACTION.test(uses)) return false;
  const path = String(step.with?.path).replace(
    /\$\{\{\s*steps\.([\w-]+)\.outputs\.[\w-]+\s*\}\}/g,
    (_, id) => steps.find((candidate) => candidate.id === id)?.run ?? "",
  );
  return STORE_PATH.test(path) || /-pnpm-/.test(String(step.with?.key));
}

/** Every step that can save a pnpm store, with the conditions that must hold when it does. */
function storeWriters(steps, inherited, where, readAction) {
  return steps.flatMap((step) => {
    const terms = [...inherited, ...requiredTerms(step.if)];
    const name = `${where} > ${step.name ?? step.uses}`;
    if (step.uses?.startsWith("./")) {
      const action = parse(readAction(`${step.uses.slice(2)}/action.yml`));
      return storeWriters(action.runs.steps ?? [], terms, name, readAction);
    }
    if (!savesStore(step, steps)) return [];
    return [{ name, terms: [...terms, ...requiredTerms(step.with?.cache)] }];
  });
}

function workflowStoreWriters(file, text, readAction = readRepository) {
  const workflow = parse(text);
  const triggers =
    typeof workflow.on === "string"
      ? [workflow.on]
      : Array.isArray(workflow.on)
        ? workflow.on
        : Object.keys(workflow.on);
  // A called workflow sees its caller's event, which can be a pull request.
  const seesPullRequest = triggers.some((name) => /^(?:pull_request|workflow_call)$/.test(name));
  return Object.entries(workflow.jobs).flatMap(([id, job]) =>
    storeWriters(job.steps ?? [], requiredTerms(job.if), `${file} > ${id}`, readAction).map(
      ({ name, terms }) => ({
        name,
        mainOnly:
          terms.includes(ON_MAIN) &&
          (!seesPullRequest || terms.includes(NOT_PULL_REQUEST)) &&
          // Runs on main's ref with a pull request's inputs, so no ref check covers it.
          !triggers.includes("pull_request_target"),
      }),
    ),
  );
}

const outsideMain = (writers) =>
  writers.filter((writer) => !writer.mainOnly).map((writer) => writer.name);

NodeTest.test("the scanner reports each way a run outside main can save the store", () => {
  const scan = (steps, { on = "pull_request", job = "", action } = {}) =>
    workflowStoreWriters(
      "x.yml",
      `on: ${on}\njobs:\n  build:\n    runs-on: ubuntu-24.04\n${job}    steps:\n${steps}`,
      () => action,
    ).map((writer) => writer.mainOnly);
  const setup = (cache) =>
    `      - uses: voidzero-dev/setup-vp@v1\n        with:\n          cache: ${cache}\n`;
  const guard = `${NOT_PULL_REQUEST} && ${ON_MAIN}`;

  NodeAssert.deepEqual(scan(setup("false")), []);
  NodeAssert.deepEqual(scan("      - uses: voidzero-dev/setup-vp@v1\n"), []);
  NodeAssert.deepEqual(scan(setup(`\${{ runner.os != 'macOS' && ${guard} }}`)), [true]);
  NodeAssert.deepEqual(scan(setup("true"), { job: `    if: ${guard}\n` }), [true]);

  NodeAssert.deepEqual(scan(setup("true")), [false]);
  NodeAssert.deepEqual(scan(setup("true"), { on: "workflow_dispatch" }), [false]);
  NodeAssert.deepEqual(scan(setup("${{ runner.os != 'macOS' }}")), [false]);
  NodeAssert.deepEqual(scan(setup(`\${{ ${ON_MAIN} }}`)), [false]);
  NodeAssert.deepEqual(scan(setup(`\${{ runner.os == 'Linux' || ${guard} }}`)), [false]);
  NodeAssert.deepEqual(scan(setup(`\${{ !(${guard}) }}`)), [false]);
  NodeAssert.deepEqual(scan(setup(`\${{ ${guard} }}`), { on: "pull_request_target" }), [false]);

  const cacheStep = (action, path) =>
    `      - id: store\n        run: echo "path=$(vp pm cache dir)" >> "$GITHUB_OUTPUT"\n` +
    `      - uses: ${action}@v6\n        with:\n          path: ${path}\n          key: x\n`;
  const storePath = "${{ steps.store.outputs.path }}";
  NodeAssert.deepEqual(scan(cacheStep("actions/cache", storePath)), [false]);
  NodeAssert.deepEqual(scan(cacheStep("actions/cache/save", storePath)), [false]);
  NodeAssert.deepEqual(scan(cacheStep("actions/cache/restore", storePath)), []);
  NodeAssert.deepEqual(scan(cacheStep("actions/cache", "~/.cache/electron")), []);

  const action = `runs:\n  using: composite\n  steps:\n${setup("true")}`;
  const local = "      - uses: ./.github/actions/local\n";
  NodeAssert.deepEqual(scan(local, { action }), [false]);
  NodeAssert.deepEqual(scan(`${local}        if: ${guard}\n`, { action }), [true]);
});

NodeTest.test("only runs on main can save the pnpm store", () => {
  const directory = ".github/workflows";
  const writers = NodeFS.readdirSync(NodePath.join(ROOT, directory))
    .filter((name) => /\.ya?ml$/.test(name))
    .flatMap((name) => workflowStoreWriters(name, readRepository(`${directory}/${name}`)));
  NodeAssert.deepEqual(
    outsideMain(writers),
    [],
    "set up through ./.github/actions/jones-setup-vp, which restores main's store and saves only there",
  );
  // The only arm64 install on main. Without its save, no pull request has an arm64 store to restore.
  NodeAssert.ok(writers.some((writer) => writer.name.startsWith("artifact-cli-linux.yml > ")));
});
