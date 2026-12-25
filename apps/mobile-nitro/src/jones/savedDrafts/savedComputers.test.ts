/* oxlint-disable t3code/no-mock-soup-in-tests -- Only the phone's Keychain is replaced; the saved connections are real. */
import { EMPTY_CONNECTION_CATALOG_DOCUMENT, Persistence } from "@t3tools/client-runtime/platform";
import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const keychain = vi.hoisted(() => ({ catalog: undefined as string | undefined, locked: false }));

vi.mock("../../platform/native.ts", () => ({
  randomUUID: () => "pairing",
  t3Platform: () => ({
    getSecureItem: () => {
      if (keychain.locked) throw new Error("The phone is locked.");
      return keychain.catalog;
    },
    setSecureItem: (_key: string, value: string) => {
      keychain.catalog = value;
    },
  }),
}));

const env = EnvironmentId.make("env");
const target = new BearerConnectionTarget({
  environmentId: env,
  label: "Mac",
  connectionId: "connection",
});

beforeEach(() => {
  vi.resetModules();
  keychain.locked = false;
  keychain.catalog = JSON.stringify({ ...EMPTY_CONNECTION_CATALOG_DOCUMENT, targets: [target] });
});

it("lists a computer until its removal is saved, also after a restart", async () => {
  const storage = await import("../../connection/storage.ts");
  expect(storage.readSavedComputers()).toEqual(new Set([env]));

  await Persistence.ConnectionRegistrationStore.pipe(
    Effect.flatMap((registrations) => registrations.remove(env)),
    Effect.provide(storage.layer),
    Effect.runPromise,
  );
  expect(storage.readSavedComputers()).toEqual(new Set());

  vi.resetModules();
  const restarted = await import("../../connection/storage.ts");
  expect(restarted.readSavedComputers()).toEqual(new Set());
});

it("does not count an unreadable or missing list as a removal", async () => {
  const storage = await import("../../connection/storage.ts");
  keychain.locked = true;
  expect(storage.readSavedComputers()).toBeNull();
  keychain.locked = false;
  const { catalog } = keychain;
  keychain.catalog = undefined;
  expect(storage.readSavedComputers()).toBeNull();
  keychain.catalog = catalog;
  expect(storage.readSavedComputers()).toEqual(new Set([env]));
});
