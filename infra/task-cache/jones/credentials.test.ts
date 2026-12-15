import { expect, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import {
  credentialSecrets,
  parseKeyRegistry,
  validateCredentialRegistries,
} from "./credentials.ts";

const reader = "a".repeat(64);
const developer = "b".repeat(64);
const workflow = "Jones-Systems/Jones-Code/.github/workflows/ci.yml@refs/heads/main";
const valid = {
  READER_KEYS: JSON.stringify({ "ci-reader": reader }),
  DEVELOPER_KEYS: "{}",
  ALLOWED_WRITER_WORKFLOW_REFS: workflow,
};

const load = (env: Record<string, string>) =>
  Config.Redacted("READER_KEYS").pipe(
    Effect.provide(
      Layer.provide(credentialSecrets, ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
    ),
  );

it("parses lowercase SHA-256 registries and nothing else", () => {
  expect(parseKeyRegistry("READER_KEYS", "{}")).toEqual({});
  expect(parseKeyRegistry("READER_KEYS", JSON.stringify({ "ci-reader": reader }))).toEqual({
    "ci-reader": reader,
  });
  for (const raw of [
    "",
    "[]",
    "null",
    '"x"',
    "{",
    JSON.stringify({ "CI-Reader": reader }),
    JSON.stringify({ "": reader }),
    JSON.stringify({ "ci-reader": reader.toUpperCase() }),
    JSON.stringify({ "ci-reader": "short" }),
    JSON.stringify({ "ci-reader": 1 }),
    JSON.stringify({ "ci-reader": `${reader}0` }),
  ])
    expect(() => parseKeyRegistry("READER_KEYS", raw), raw).toThrow(/READER_KEYS/);
});

it("accepts explicit OIDC-only credentials and rejects unsafe registries", () => {
  expect(
    validateCredentialRegistries({ readerKeys: valid.READER_KEYS, developerKeys: "{}" }),
  ).toEqual({ readers: { "ci-reader": reader }, developers: {} });
  const failures: ReadonlyArray<readonly [string, string]> = [
    ["{}", "{}"],
    [JSON.stringify({ other: reader }), "{}"],
    [valid.READER_KEYS, JSON.stringify({ "ci-reader": developer })],
    [valid.READER_KEYS, JSON.stringify({ maria: reader })],
    [valid.READER_KEYS, JSON.stringify({ maria: developer })],
    [
      JSON.stringify({ "ci-reader": reader, "other-reader": developer }),
      JSON.stringify({ maria: developer }),
    ],
  ];
  for (const [readerKeys, developerKeys] of failures)
    expect(() => validateCredentialRegistries({ readerKeys, developerKeys })).toThrow();
});

it.effect("requires every Jones credential input explicitly, with no local-file fallback", () =>
  Effect.gen(function* () {
    expect(Redacted.value(yield* load(valid))).toBe(valid.READER_KEYS);
    for (const missing of Object.keys(valid)) {
      const { [missing]: _removed, ...partial } = valid as Record<string, string>;
      const failure = yield* load(partial).pipe(Effect.flip);
      expect(failure).toMatchObject({
        _tag: "DeploymentProfileError",
        message: expect.stringContaining(missing),
      });
    }
  }),
);

it.effect("rejects invalid credentials during deployment config loading", () =>
  Effect.gen(function* () {
    for (const override of [
      { READER_KEYS: "not json" },
      { DEVELOPER_KEYS: "[]" },
      { DEVELOPER_KEYS: JSON.stringify({ "ci-reader": developer }) },
      { ALLOWED_WRITER_WORKFLOW_REFS: "other/repo/.github/workflows/ci.yml@refs/heads/main" },
      { ALLOWED_WRITER_WORKFLOW_REFS: "   " },
    ]) {
      const failure = yield* load({ ...valid, ...override }).pipe(Effect.flip);
      expect(failure).toMatchObject({ _tag: "DeploymentProfileError" });
    }
  }),
);

it.effect("rejects a well-formed, non-empty Jones developer registry", () =>
  Effect.gen(function* () {
    const failure = yield* load({
      ...valid,
      DEVELOPER_KEYS: JSON.stringify({ maria: developer }),
    }).pipe(Effect.flip);
    expect(failure).toMatchObject({
      _tag: "DeploymentProfileError",
      message: "DEVELOPER_KEYS must be an empty JSON object ({}) for OIDC-only Jones writes.",
    });
  }),
);
