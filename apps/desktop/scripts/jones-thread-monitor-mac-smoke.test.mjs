import * as NodeAssert from "node:assert/strict";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeVM from "node:vm";
import { createScenarioContext } from "./ui-evidence/scenario-api.mjs";
import {
  childEnvironment,
  describeSmokeFailure,
  privateBootLauncher,
  monitorRouteMatches,
  runOnboardingStep,
} from "./jones-thread-monitor-mac-smoke.mjs";
NodeTest.test(
  "native smoke child receives only private storage and an explicit environment allowlist",
  () => {
    const root = "/private/runner/jones-monitor-owned";
    const env = childEnvironment(root);
    NodeAssert.deepEqual(
      Object.keys(env).sort(),
      [
        "AGENT_CLI_CREDENTIAL_STORE",
        "HOME",
        "LANG",
        "OTEL_SDK_DISABLED",
        "PATH",
        "T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD",
        "T3CODE_DESKTOP_USER_DATA_DIR",
        "T3CODE_DEV_SEED",
        "T3CODE_DISABLE_AUTO_UPDATE",
        "T3CODE_HOME",
        "T3CODE_TELEMETRY_ENABLED",
        "TMPDIR",
        "TZ",
        "XDG_CACHE_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
      ].sort(),
    );
    for (const key of [
      "HOME",
      "TMPDIR",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
      "XDG_DATA_HOME",
      "T3CODE_HOME",
      "T3CODE_DESKTOP_USER_DATA_DIR",
    ]) {
      const relative = NodePath.relative(root, env[key]);
      NodeAssert.ok(relative && !relative.startsWith("..") && !NodePath.isAbsolute(relative), key);
    }
    NodeAssert.equal(env.T3CODE_DEV_SEED, "0");
    NodeAssert.equal(env.T3CODE_DISABLE_AUTO_UPDATE, "true");
    NodeAssert.equal(env.T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD, "false");
    NodeAssert.equal(env.AGENT_CLI_CREDENTIAL_STORE, "memory");
    NodeAssert.equal(env.GH_TOKEN, undefined);
    NodeAssert.equal(env.GITHUB_TOKEN, undefined);
    NodeAssert.equal(env.NODE_OPTIONS, undefined);
    NodeAssert.equal(env.SSH_AUTH_SOCK, undefined);
  },
);
NodeTest.test(
  "native smoke rejects relative state roots and keeps root configurations disjoint",
  () => {
    NodeAssert.throws(() => childEnvironment("relative-home"), /must be absolute/);
    const first = childEnvironment("/private/runner/smoke-a");
    const second = childEnvironment("/private/runner/smoke-b");
    for (const key of ["HOME", "TMPDIR", "T3CODE_HOME", "T3CODE_DESKTOP_USER_DATA_DIR"]) {
      NodeAssert.notEqual(first[key], second[key]);
    }
  },
);

NodeTest.test(
  "private Electron home and application path are set before compiled boot executes",
  () => {
    const boot = "/isolated/repo/apps/desktop/dist-electron/boot.cjs";
    const calls = [];
    NodeVM.runInNewContext(privateBootLauncher(boot), {
      process: { env: { HOME: "/isolated/smoke/home" } },
      require: (id) => {
        if (id === "electron")
          return {
            app: {
              setPath: (...args) => calls.push(["setPath", ...args]),
              setAppPath: (...args) => calls.push(["setAppPath", ...args]),
            },
          };
        calls.push(["boot", id]);
      },
    });
    NodeAssert.deepEqual(calls, [
      ["setPath", "home", "/isolated/smoke/home"],
      ["setAppPath", "/isolated/repo/apps/desktop/dist-electron"],
      ["boot", boot],
    ]);
    NodeAssert.throws(() => privateBootLauncher("relative/boot.cjs"), /must be absolute/);
  },
);

NodeTest.test("native route readback matches exact hash/browser routes, not stray IDs", () => {
  for (const href of [
    "t3code://app/#/env%3Aone/thread%3Atwo",
    "t3code://app/#/env%3Aone/thread%3Atwo?panel=files",
    "http://127.0.0.1:3773/env%3Aone/thread%3Atwo",
  ])
    NodeAssert.equal(monitorRouteMatches(href, "env:one", "thread:two"), true);
  for (const href of [
    "t3code://app/#/env%3Aother/thread%3Atwo",
    "t3code://app/#/env%3Aone/thread%3Aother",
    "t3code://app/#/settings?environment=env%3Aone&thread=thread%3Atwo",
    "http://127.0.0.1:3773/settings#env:one/thread:two",
  ])
    NodeAssert.equal(monitorRouteMatches(href, "env:one", "thread:two"), false);
});

function onboardingFixture({ failAt, signIn = false, browserRoute = false, importChecked } = {}) {
  const error = new Error("private page text https://example.invalid/?token=synthetic thread:123");
  error.name = "SmokeFailure";
  const calls = [];
  function read(operation, result) {
    calls.push(operation);
    if (operation === failAt) throw error;
    return result;
  }
  const endpoint = {
    id: "primary",
    httpBaseUrl: "http://127.0.0.1:3773",
    wsBaseUrl: "ws://127.0.0.1:3773",
  };
  const agentReady = importChecked !== undefined;
  const base = browserRoute ? "http://127.0.0.1:3773" : "t3code://app/#";
  const welcome = `${base}/welcome`;
  const landing = `${base}/`;
  let url = welcome;
  const button = (name, enabled, click) => ({ role: "button", name, enabled, click });
  const skip = button("Skip for now", true, () => {
    read("skip");
    signIn = false;
  });
  const finish = (name) => {
    read("click");
    calls.push(name);
    url = landing;
  };
  const checkbox = {
    role: "checkbox",
    click: () => {
      read("opt-out");
      importChecked = false;
    },
  };
  const visibleControls = () =>
    signIn
      ? [skip]
      : [
          ...(!agentReady
            ? [button("Start without an agent", true, () => finish("Start without an agent"))]
            : [checkbox]),
          button(importChecked ? "Import 1 project and start" : "Start", agentReady, () =>
            finish("Start"),
          ),
        ];
  function control(matches) {
    const visible = () => visibleControls().filter(matches);
    return {
      matches,
      and: (other) => control((entry) => matches(entry) && other.matches(entry)),
      or: (other) => control((entry) => matches(entry) || other.matches(entry)),
      first: () => ({
        waitFor: async () => {
          read("controls");
          NodeAssert.ok(visible().length > 0);
        },
      }),
      isVisible: async () => visible().length > 0,
      count: async () => read("count", visible().length),
      isChecked: async () => importChecked,
      click: async () => {
        const entries = visible();
        NodeAssert.equal(entries.length, 1);
        entries[0].click();
      },
    };
  }
  const page = {
    url: () => url,
    getByRole: (role, { name }) =>
      control(
        (entry) =>
          entry.role === role &&
          (typeof name === "string" ? name === entry.name : name.test(entry.name)),
      ),
    locator: (selector, options) =>
      selector === "button:enabled"
        ? control((entry) => entry.role === "button" && entry.enabled)
        : {
            getByRole: (role) =>
              control((entry) => {
                const label = importChecked
                  ? "Import 1 project and its threads"
                  : "Import projects and their threads";
                return selector === "label" && entry.role === role && options.hasText.test(label);
              }),
          },
    waitForURL: async (matches) => {
      const ready = calls.length === 0;
      read(ready ? "ready" : "navigate");
      NodeAssert.equal(matches(new URL(url)), true);
      NodeAssert.equal(matches(new URL(ready ? landing : welcome)), false);
    },
    evaluate: async (_, base) =>
      base ? read("fetch", "synthetic-environment") : read("bridge", [endpoint]),
  };
  const progress = {};
  const options = {
    main: page,
    ctx: createScenarioContext({ page }),
    root: "/synthetic/private",
    stat: async () => read("stat", { isFile: () => true, ino: 123 }),
    onStage: (stage) => {
      progress.stage = stage;
    },
    step: async (phase, _expected, action) => {
      progress.phase = phase;
      await action();
      read("dock");
    },
  };
  return { options, progress, checkbox, calls, endpoint, error };
}

NodeTest.test(
  "onboarding failures disclose only the active fixed stage and bounded reason",
  async () => {
    const phase = "Provider-free onboarding";
    const reason =
      "Failed during Provider-free onboarding; prerequisite/behavior not proved (raw error suppressed)";
    for (const [operation, stage] of [
      ["ready", "renderer-readiness"],
      ["controls", "welcome-controls"],
      ["skip", "skip-sign-in"],
      ["count", "project-import-opt-out"],
      ["click", "start-action"],
      ["navigate", "welcome-route-exit"],
      ["bridge", "backend-topology"],
      ["fetch", "environment-descriptor"],
      ["stat", "database-file"],
      ["dock", "dock-presence"],
    ]) {
      const { options, progress, error, calls } = onboardingFixture({
        failAt: operation,
        signIn: true,
      });
      await NodeAssert.rejects(runOnboardingStep(options), (failure) => failure === error);
      NodeAssert.equal(calls.at(-1), operation);
      NodeAssert.deepEqual(describeSmokeFailure(progress.phase, error, progress.stage), {
        phase,
        stage,
        reason,
      });
    }
    const { error } = onboardingFixture();
    NodeAssert.deepEqual(describeSmokeFailure(phase, error, error.message), { phase, reason });
    NodeAssert.deepEqual(describeSmokeFailure("prerequisites", error, "start-action"), {
      phase: "prerequisites",
      reason:
        "Failed during prerequisites; prerequisite/behavior not proved (raw error suppressed)",
    });
  },
);

NodeTest.test("onboarding still enforces loopback and private database prerequisites", async () => {
  const remote = onboardingFixture();
  remote.endpoint.httpBaseUrl = "https://example.invalid";
  await NodeAssert.rejects(runOnboardingStep(remote.options), /private loopback/);
  NodeAssert.equal(remote.progress.stage, "backend-topology");

  const { options, progress } = onboardingFixture();
  options.stat = async () => ({ isFile: () => false });
  await NodeAssert.rejects(runOnboardingStep(options), (error) => {
    NodeAssert.deepEqual(describeSmokeFailure(progress.phase, error, progress.stage), {
      phase: "Provider-free onboarding",
      stage: "database-file",
      reason: "Private synthetic database was not created at the documented server path",
    });
    return true;
  });
});

NodeTest.test(
  "fresh-profile smoke requires the first-run helper to complete onboarding",
  async () => {
    const { options, calls } = onboardingFixture();
    options.ctx.completeOnboarding = async () => false;
    await NodeAssert.rejects(runOnboardingStep(options), /First-run onboarding did not complete/);
    NodeAssert.equal(calls.includes("bridge"), false);
  },
);

NodeTest.test(
  "callers without diagnostics still require the project import to be declined",
  async () => {
    const { options, checkbox, calls } = onboardingFixture({ importChecked: true });
    checkbox.click = () => {};
    await NodeAssert.rejects(
      options.ctx.completeOnboarding(),
      /First-run project import was declined/,
    );
    NodeAssert.equal(calls.includes("click"), false);
  },
);

NodeTest.test(
  "fresh-profile smoke completes browser and Electron welcome routes with the available actions",
  async () => {
    for (const fixture of [
      { browserRoute: true, actions: ["Start without an agent"] },
      { signIn: true, actions: ["skip", "Start without an agent"] },
      { signIn: true, importChecked: true, actions: ["skip", "opt-out", "Start"] },
    ]) {
      const { options, progress, calls } = onboardingFixture(fixture);
      NodeAssert.equal(await runOnboardingStep(options), "synthetic-environment");
      NodeAssert.deepEqual(
        calls.filter((call) =>
          ["skip", "opt-out", "Start", "Start without an agent"].includes(call),
        ),
        fixture.actions,
      );
      NodeAssert.equal(progress.stage, undefined);
    }
  },
);

NodeTest.test("shared onboarding helper permits an already-open workspace", async () => {
  const { options, calls } = onboardingFixture();
  options.main.url = () => "t3code://app/#/";
  NodeAssert.equal(await options.ctx.completeOnboarding(), false);
  NodeAssert.deepEqual(calls, []);
});
