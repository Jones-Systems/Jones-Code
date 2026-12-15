import * as React from "react";
import { afterAll } from "vite-plus/test";

/**
 * Development React records an owner stack (an Error and a console.createTask) per element, up
 * to 10,000 a second; under Playwright's inspector that dominated these suites' browser CPU.
 * Pinning the count at React's own limit keeps its shared placeholder; rendering is unchanged.
 */
const internals = (React as unknown as Record<string, unknown>)
  .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE as Record<string, unknown>;
const OWNER_STACK_LIMIT = 10_000;
// A renamed counter would silently bring the cost back; fail loudly instead.
if (typeof internals?.recentlyCreatedOwnerStacks !== "number")
  throw new Error("React no longer exposes its owner-stack counter; remove this cap.");
Object.defineProperty(internals, "recentlyCreatedOwnerStacks", {
  configurable: true,
  get: () => OWNER_STACK_LIMIT,
  set: () => {},
});
afterAll(() => {
  Reflect.deleteProperty(internals, "recentlyCreatedOwnerStacks");
  internals.recentlyCreatedOwnerStacks = 0;
});
