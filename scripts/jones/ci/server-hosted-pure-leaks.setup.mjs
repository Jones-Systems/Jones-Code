import * as NodeAssert from "node:assert/strict";
import * as NodeProcess from "node:process";
import { afterAll } from "vite-plus/test";

// Take a new baseline before each file is collected, including its imports.
const ownKeys = Reflect.ownKeys;
const descriptors = Object.getOwnPropertyDescriptors;
const prototypeOf = Object.getPrototypeOf;
const isExtensible = Object.isExtensible;
const sameValue = Object.is;
const hostProcess = NodeProcess.default;
const originalCwd = hostProcess.cwd;
const getCwd = originalCwd.bind(hostProcess);
const env = hostProcess.env;
const variables = { ...env };
const cwd = getCwd();

const prototypes = new Map();
function capture(name, prototype) {
  if (!prototype || prototypes.has(prototype)) return;
  prototypes.set(prototype, {
    name,
    parent: prototypeOf(prototype),
    extensible: isExtensible(prototype),
    properties: descriptors(prototype),
  });
  capture(name + " parent", prototypeOf(prototype));
}

// Include intrinsic prototypes that have no constructor on globalThis.
for (const [name, { value }] of Object.entries(descriptors(globalThis))) {
  if (typeof value === "function")
    capture(name + ".prototype", descriptors(value).prototype?.value);
}
capture("Array Iterator", prototypeOf([][Symbol.iterator]()));
capture("Map Iterator", prototypeOf(new Map().entries()));
capture("Set Iterator", prototypeOf(new Set().values()));
capture("String Iterator", prototypeOf(""[Symbol.iterator]()));
capture(
  "AsyncFunction",
  prototypeOf(async function () {}),
);
capture(
  "GeneratorFunction",
  prototypeOf(function* () {}),
);
capture(
  "AsyncGeneratorFunction",
  prototypeOf(async function* () {}),
);
capture("Generator", prototypeOf((function* () {})()));
capture("AsyncGenerator", prototypeOf((async function* () {})()));

// Node materializes lazy web APIs (including Undici globals) when the guard
// reads their descriptors. Sample keys after building the guard and before
// Vitest collects the file. The assertion still compares every own key.
const globals = ownKeys(globalThis);

// Stack ordering runs this root afterAll after the test file's own teardown.
afterAll(() => {
  const changed = [];
  if (hostProcess.env !== env) changed.push("process.env identity");
  try {
    NodeAssert.deepStrictEqual({ ...hostProcess.env }, variables);
  } catch {
    // Environment values may contain credentials. Report only the surface.
    changed.push("process.env entries");
  }
  const currentGlobals = ownKeys(globalThis);
  const added = currentGlobals.filter((key) => !globals.includes(key)).map(String);
  const removed = globals.filter((key) => !currentGlobals.includes(key)).map(String);
  if (added.length || removed.length)
    changed.push(
      `globalThis own keys (added: ${added.join(", ")}; removed: ${removed.join(", ")})`,
    );
  if (getCwd() !== cwd || hostProcess.cwd !== originalCwd) changed.push("process.cwd()");
  for (const [prototype, { name, parent, extensible, properties }] of prototypes) {
    const current = descriptors(prototype);
    const keys = ownKeys(properties);
    if (
      prototypeOf(prototype) !== parent ||
      isExtensible(prototype) !== extensible ||
      ownKeys(current).length !== keys.length ||
      keys.some((key) => {
        const before = properties[key];
        const after = current[key];
        const fields = ownKeys(before);
        return (
          !after ||
          ownKeys(after).length !== fields.length ||
          fields.some((field) => !sameValue(before[field], after[field]))
        );
      })
    )
      changed.push(name);
  }
  if (changed.length)
    throw new Error("Pure server test leaked worker state: " + changed.join(", "));
});
