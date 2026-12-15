import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { validateModelOptions } from "../../mcp/OrchestratorMcpService.ts";
import {
  selectionWithBooleanOptionValues,
  withBooleanOptionValues,
} from "./booleanOptionValues.ts";

const descriptors: ReadonlyArray<ProviderOptionDescriptor> = [
  { id: "fastMode", label: "Fast", type: "boolean" },
  { id: "ultracode", label: "Ultracode", type: "boolean" },
  {
    id: "effort",
    label: "Effort",
    type: "select",
    options: [
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra high" },
    ],
  },
  // A select whose choices happen to read as booleans keeps its text.
  {
    id: "verbose",
    label: "Verbose",
    type: "select",
    options: [
      { id: "true", label: "On" },
      { id: "false", label: "Off" },
    ],
  },
];

const instanceId = ProviderInstanceId.make("claudeAgent");
const model = "claude-opus-5-5";
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-15T00:00:00.000Z",
  models: [
    {
      slug: model,
      name: "Claude Opus",
      isCustom: false,
      capabilities: { optionDescriptors: descriptors },
    },
  ],
  slashCommands: [],
  skills: [],
};

describe("withBooleanOptionValues", () => {
  it("reads exactly true and false text as booleans for boolean options", () => {
    assert.deepEqual(
      withBooleanOptionValues(descriptors, [
        { id: "fastMode", value: "false" },
        { id: "ultracode", value: "true" },
        { id: "effort", value: "high" },
      ]),
      [
        { id: "fastMode", value: false },
        { id: "ultracode", value: true },
        { id: "effort", value: "high" },
      ],
    );
  });

  it("returns selections it has nothing to read as they came", () => {
    const booleans = [
      { id: "fastMode", value: true },
      { id: "ultracode", value: false },
    ];
    assert.strictEqual(withBooleanOptionValues(descriptors, booleans), booleans);
    for (const value of ["maybe", "yes", "1", "True", "FALSE"]) {
      const selections = [{ id: "fastMode", value }];
      assert.strictEqual(withBooleanOptionValues(descriptors, selections), selections, value);
    }
    const selectText = [{ id: "verbose", value: "true" }];
    assert.strictEqual(withBooleanOptionValues(descriptors, selectText), selectText);
    const undeclared = [{ id: "fastMode", value: "true" }];
    assert.strictEqual(withBooleanOptionValues(undefined, undeclared), undeclared);
    assert.strictEqual(withBooleanOptionValues([], undeclared), undeclared);
    assert.strictEqual(withBooleanOptionValues(descriptors, undefined), undefined);
    assert.strictEqual(withBooleanOptionValues(descriptors, null), null);
  });

  it("reads a whole selection by its provider's declared options", () => {
    const selection = { instanceId, model, options: [{ id: "fastMode", value: "true" }] };
    assert.deepEqual(selectionWithBooleanOptionValues(provider, selection), {
      instanceId,
      model,
      options: [{ id: "fastMode", value: true }],
    });
    assert.strictEqual(selectionWithBooleanOptionValues(undefined, selection), selection);
    const unchanged = { instanceId, model, options: [{ id: "fastMode", value: false }] };
    assert.strictEqual(selectionWithBooleanOptionValues(provider, unchanged), unchanged);
  });
});

describe("validateModelOptions with boolean options", () => {
  const validate = (options: ReadonlyArray<{ id: string; value: string | boolean }>) =>
    validateModelOptions(provider, model, options);

  it.effect("accepts JSON booleans as they came", () =>
    Effect.gen(function* () {
      for (const [fastMode, ultracode] of [
        [true, false],
        [false, true],
      ] as const) {
        assert.deepEqual(
          yield* validate([
            { id: "fastMode", value: fastMode },
            { id: "ultracode", value: ultracode },
          ]),
          [
            { id: "fastMode", value: fastMode },
            { id: "ultracode", value: ultracode },
          ],
        );
      }
    }),
  );

  it.effect("normalizes true and false text to booleans instead of refusing it", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* validate([
          { id: "fastMode", value: "false" },
          { id: "ultracode", value: "true" },
        ]),
        [
          { id: "fastMode", value: false },
          { id: "ultracode", value: true },
        ],
      );
      // The legacy ultracode effort still maps when the toggle arrives as text.
      assert.deepEqual(
        yield* validate([
          { id: "effort", value: "ultracode" },
          { id: "ultracode", value: "false" },
        ]),
        [
          { id: "effort", value: "xhigh" },
          { id: "ultracode", value: false },
        ],
      );
    }),
  );

  it.effect("still refuses any other text for a boolean option", () =>
    Effect.gen(function* () {
      for (const value of ["maybe", "yes", "1", "True"]) {
        const error = yield* validate([{ id: "fastMode", value }]).pipe(Effect.flip);
        assert.equal(error.code, "invalid_request", value);
        assert.equal(
          error.message,
          `Model ${model} on provider ${instanceId} rejected options: Option fastMode expects a boolean value.`,
        );
      }
    }),
  );
});
