// oxlint-disable effecttsgo/node-builtin-import -- Synchronous fixtures build real temporary homes and symlinks to exercise canonical path containment.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import {
  ALWAYS_REMOVED_VOICE_ENV_NAMES,
  applyVoiceQueueEnvPolicy,
  stripInheritedVoiceQueueEnv,
} from "./voiceQueueEnv.ts";

const VOICE_NAMES = [
  "T3CODE_VOICE_REVIEW_BROKER_URL",
  "T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE",
  "T3CODE_VOICE_REVIEW_SOURCE_ID",
] as const;
const QUEUE_NAMES = [
  "T3CODE_WORK_QUEUE_METADATA_PATH",
  "T3CODE_WORK_QUEUE_METADATA_QUEUE_ID",
  "T3CODE_WORK_QUEUE_METADATA_HOST_ID",
  "T3CODE_WORK_QUEUE_METADATA_ENVIRONMENT_REF",
  "T3CODE_WORK_QUEUE_METADATA_EXPORTER_INSTANCE_ID",
  "T3CODE_WORK_QUEUE_METADATA_MAX_AGE_MS",
] as const;
const LEGACY_NAMES = [
  "T3CODE_VOICE_REVIEW_NATIVE_BINDING",
  "T3CODE_VOICE_REVIEW_ALLOWED_SESSION_IDS",
  "T3CODE_VOICE_REVIEW_ALLOWED_DPOP_IDENTITIES",
] as const;
const ALL_NAMES = [...VOICE_NAMES, ...QUEUE_NAMES, ...LEGACY_NAMES];

// Every value below is synthetic; none resembles a live token, path or identity.
const SENTINEL = "synthetic-sentinel-value";

let root: string;
let homeCounter = 0;

beforeAll(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "voice-queue-env-test-"));
});
afterAll(() => {
  NodeFS.rmSync(root, { recursive: true });
});

/** A real home with `<home>/fixture/{reviewer-token,queue-metadata.json}`. */
function makeHome(): string {
  return makeHomeAt(NodePath.join(root, `home-${String((homeCounter += 1))}`));
}

function makeHomeAt(home: string): string {
  NodeFS.mkdirSync(NodePath.join(home, "fixture"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(home, "fixture", "reviewer-token"), "synthetic\n");
  NodeFS.writeFileSync(NodePath.join(home, "fixture", "queue-metadata.json"), "{}");
  return home;
}

function fixtureEnv(home: string): Record<string, string | undefined> {
  const dir = NodePath.join(home, "fixture");
  return {
    T3CODE_VOICE_REVIEW_BROKER_URL: "http://127.0.0.1:43111",
    T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE: NodePath.join(dir, "reviewer-token"),
    T3CODE_VOICE_REVIEW_SOURCE_ID: "fixture-voice",
    T3CODE_WORK_QUEUE_METADATA_PATH: NodePath.join(dir, "queue-metadata.json"),
    T3CODE_WORK_QUEUE_METADATA_QUEUE_ID: "fixture-queue",
    T3CODE_WORK_QUEUE_METADATA_HOST_ID: "fixture-host",
    T3CODE_WORK_QUEUE_METADATA_ENVIRONMENT_REF: "fixture-environment",
    T3CODE_WORK_QUEUE_METADATA_EXPORTER_INSTANCE_ID: "fixture-exporter",
    T3CODE_WORK_QUEUE_METADATA_MAX_AGE_MS: "15000",
  };
}

const survivors = (env: Record<string, string | undefined>) =>
  ALL_NAMES.filter((name) => env[name] !== undefined);

describe("stripInheritedVoiceQueueEnv", () => {
  it("removes inherited live voice and queue variables", () => {
    const env: Record<string, string | undefined> = { UNRELATED: "kept" };
    for (const name of ALL_NAMES) env[name] = SENTINEL;
    env.T3CODE_VOICE_REVIEW_BROKER_URL = "https://broker.example.invalid";

    const removed = stripInheritedVoiceQueueEnv(env, undefined);

    expect(survivors(env)).toEqual([]);
    expect(removed).toHaveLength(12);
    expect(env.UNRELATED).toBe("kept");
  });

  it("keeps fixture variables under the dev home's fixture directory", () => {
    const home = makeHome();
    const env = { ...fixtureEnv(home) } as Record<string, string | undefined>;
    for (const name of LEGACY_NAMES) env[name] = SENTINEL;

    const removed = stripInheritedVoiceQueueEnv(env, home);

    expect(survivors(env).toSorted()).toEqual([...VOICE_NAMES, ...QUEUE_NAMES].toSorted());
    expect(removed).toEqual([...LEGACY_NAMES].toSorted());
    expect(env.T3CODE_WORK_QUEUE_METADATA_MAX_AGE_MS).toBe("15000");
  });

  it("removes fixture-looking variables that belong to another home", () => {
    const home = makeHome();
    const otherHome = makeHome();
    const env = fixtureEnv(otherHome);

    stripInheritedVoiceQueueEnv(env, home);

    expect(survivors(env)).toEqual([]);
  });

  it("removes them when no fixture home is passed", () => {
    const home = makeHome();
    // createDevRunnerEnv passes a home only for a non-live --home-dir; its tests in
    // scripts/dev-runner.test.ts prove that implicit and live homes arrive as `undefined`.
    const implicit = fixtureEnv(home);
    stripInheritedVoiceQueueEnv(implicit, undefined);
    const blank = fixtureEnv(home);
    stripInheritedVoiceQueueEnv(blank, "  ");

    expect(survivors(implicit)).toEqual([]);
    expect(survivors(blank)).toEqual([]);
  });

  it("treats the voice and queue families independently", () => {
    const home = makeHome();
    const elsewhere = makeHome();

    const voiceOnly = fixtureEnv(home);
    voiceOnly.T3CODE_WORK_QUEUE_METADATA_PATH = NodePath.join(elsewhere, "fixture", "queue.json");
    stripInheritedVoiceQueueEnv(voiceOnly, home);
    expect(survivors(voiceOnly).toSorted()).toEqual([...VOICE_NAMES].toSorted());

    const queueOnly = fixtureEnv(home);
    queueOnly.T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE = NodePath.join(
      elsewhere,
      "fixture",
      "reviewer-token",
    );
    stripInheritedVoiceQueueEnv(queueOnly, home);
    expect(survivors(queueOnly).toSorted()).toEqual([...QUEUE_NAMES].toSorted());
  });

  it("rejects a token path that escapes through .. or a sibling prefix", () => {
    const home = makeHome();
    NodeFS.mkdirSync(NodePath.join(home, "fixture-evil"));
    NodeFS.writeFileSync(NodePath.join(home, "fixture-evil", "reviewer-token"), "synthetic\n");
    const outside = NodePath.join(root, `outside-${String((homeCounter += 1))}`);
    NodeFS.mkdirSync(outside);
    NodeFS.writeFileSync(NodePath.join(outside, "reviewer-token"), "synthetic\n");
    NodeFS.symlinkSync(
      NodePath.join(outside, "reviewer-token"),
      NodePath.join(home, "fixture", "linked-token"),
    );
    // Dangling links: their targets do not exist yet, so they would otherwise resolve lexically
    // to a path inside fixture/ and later read whatever appears at the outside target.
    NodeFS.symlinkSync(
      NodePath.join(outside, "later-token"),
      NodePath.join(home, "fixture", "dangling-token"),
    );
    NodeFS.symlinkSync(
      NodePath.join(outside, "later-directory"),
      NodePath.join(home, "fixture", "dangling-directory"),
    );

    const tokens = [
      NodePath.join(home, "fixture", "..", "reviewer-token"),
      NodePath.join(home, "fixture", "..", "fixture-evil", "reviewer-token"),
      NodePath.join(home, "fixture-evil", "reviewer-token"),
      NodePath.join(home, "fixture"),
      // A link inside fixture/ that resolves outside it.
      NodePath.join(home, "fixture", "linked-token"),
      NodePath.join(home, "fixture", "dangling-token"),
      NodePath.join(home, "fixture", "dangling-directory", "reviewer-token"),
    ];
    for (const token of tokens) {
      const env = fixtureEnv(home);
      env.T3CODE_VOICE_REVIEW_REVIEWER_TOKEN_FILE = token;
      env.T3CODE_WORK_QUEUE_METADATA_PATH = token;
      stripInheritedVoiceQueueEnv(env, home);
      expect(survivors(env), token).toEqual([]);
    }
  });

  it("removes voice variables when the broker URL is not loopback", () => {
    const home = makeHome();
    const urls = [
      "https://127.0.0.1:43111",
      "http://broker.example.invalid:43111",
      "http://192.0.2.10:43111",
      "http://127.0.0.1.example.invalid",
      // The server accepts only 127.0.0.1 and [::1] over http, with nothing after the port.
      "http://localhost:43111",
      "http://127.0.0.2:43111",
      "http://[::ffff:127.0.0.1]:43111",
      "http://user@127.0.0.1:43111",
      "http://127.0.0.1:43111/path",
      "http://127.0.0.1:43111/?query=1",
      "http://127.0.0.1:43111/#fragment",
      "not a url",
      "",
    ];
    for (const url of urls) {
      const env = fixtureEnv(home);
      env.T3CODE_VOICE_REVIEW_BROKER_URL = url;
      stripInheritedVoiceQueueEnv(env, home);
      expect(
        survivors(env).filter((name) => name.startsWith("T3CODE_VOICE_REVIEW_")),
        url,
      ).toEqual([]);
      // The queue family does not depend on the broker.
      expect(env.T3CODE_WORK_QUEUE_METADATA_PATH, url).toBeDefined();
    }
    for (const url of [
      "http://127.0.0.1:1",
      "http://127.0.0.1",
      "http://[::1]:1",
      "http://[::1]/",
    ]) {
      const env = fixtureEnv(home);
      env.T3CODE_VOICE_REVIEW_BROKER_URL = url;
      stripInheritedVoiceQueueEnv(env, home);
      expect(env.T3CODE_VOICE_REVIEW_BROKER_URL, url).toBe(url);
    }
  });

  it("accepts a fixture directory reached through a symlinked home", () => {
    const realHome = makeHome();
    const linkedHome = NodePath.join(root, `linked-home-${String((homeCounter += 1))}`);
    NodeFS.symlinkSync(realHome, linkedHome);
    // The fixture CLI realpaths its home, so its values name the real directory; the dev
    // runner receives whichever spelling the developer passed.
    for (const [valuesHome, runnerHome] of [
      [realHome, linkedHome],
      [linkedHome, realHome],
      [linkedHome, linkedHome],
    ] as const) {
      const env = fixtureEnv(valuesHome);
      stripInheritedVoiceQueueEnv(env, runnerHome);
      expect(survivors(env).toSorted(), `${valuesHome} via ${runnerHome}`).toEqual(
        [...VOICE_NAMES, ...QUEUE_NAMES].toSorted(),
      );
    }
  });

  it("rejects the live ~/.t3 by file identity, including through a symlinked alias", () => {
    // A synthetic account home whose .t3 has a complete fixture layout, standing in for live.
    const account = NodePath.join(root, `account-${String((homeCounter += 1))}`);
    const liveHome = makeHomeAt(NodePath.join(account, ".t3"));
    const alias = NodePath.join(root, `live-alias-${String((homeCounter += 1))}`);
    NodeFS.symlinkSync(liveHome, alias);
    const accountAlias = NodePath.join(root, `account-alias-${String((homeCounter += 1))}`);
    NodeFS.symlinkSync(account, accountAlias);
    const userdataHome = makeHomeAt(NodePath.join(liveHome, "userdata", "nested"));
    const devHome = makeHomeAt(NodePath.join(liveHome, "dev"));
    // An account whose ~/.t3 does not exist yet: no inode to compare, so only the path matches.
    const freshAccount = NodePath.join(root, `fresh-account-${String((homeCounter += 1))}`);
    NodeFS.mkdirSync(freshAccount);
    const freshLiveHome = NodePath.join(freshAccount, ".t3");

    for (const [home, accounts] of [
      [liveHome, [account]],
      [alias, [account]],
      [liveHome, [accountAlias]],
      [alias, ["/nonexistent-account", accountAlias]],
      [userdataHome, [account]],
      [freshLiveHome, [freshAccount]],
    ] as const) {
      const env = fixtureEnv(home);
      stripInheritedVoiceQueueEnv(env, home, accounts);
      expect(survivors(env), `${home} with ${accounts.join(",")}`).toEqual([]);
    }

    // A sibling under ~/.t3, such as the default dev home, is not the live home.
    const dev = fixtureEnv(devHome);
    stripInheritedVoiceQueueEnv(dev, devHome, [account]);
    expect(survivors(dev).toSorted()).toEqual([...VOICE_NAMES, ...QUEUE_NAMES].toSorted());
  });

  it("removes them when the fixture home itself is a dangling link", () => {
    const home = NodePath.join(root, `dangling-home-${String((homeCounter += 1))}`);
    NodeFS.symlinkSync(NodePath.join(root, "missing-home-target"), home);
    const env = fixtureEnv(home);
    stripInheritedVoiceQueueEnv(env, home);
    expect(survivors(env)).toEqual([]);
  });

  it("always removes the identity bindings and logs names only", () => {
    const home = makeHome();
    const env = fixtureEnv(home);
    for (const name of ALWAYS_REMOVED_VOICE_ENV_NAMES) env[name] = SENTINEL;
    env.T3CODE_VOICE_REVIEW_BROKER_URL = "http://127.0.0.1:43111";

    const line = applyVoiceQueueEnvPolicy(env, home);

    expect(line).toBeDefined();
    for (const name of ALWAYS_REMOVED_VOICE_ENV_NAMES) {
      expect(env[name]).toBeUndefined();
      expect(line).toContain(name);
    }
    expect(line).not.toContain(SENTINEL);
    expect(line).not.toContain("127.0.0.1");
    expect(line).not.toContain(home);
    expect(applyVoiceQueueEnvPolicy({ UNRELATED: "x" }, home)).toBeUndefined();
  });
});
