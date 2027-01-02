/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { expect, it, vi } from "vite-plus/test";

// Supplementary import check only; emitted scan and runtime evidence remain separate.
vi.mock("electron", () => {
  throw new Error("Forbidden core dependency: electron");
});
vi.mock("electron-updater", () => {
  throw new Error("Forbidden core dependency: updater");
});
vi.mock("@clerk/electron", () => {
  throw new Error("Forbidden core dependency: Clerk");
});
vi.mock("@clerk/electron/preload", () => {
  throw new Error("Forbidden core dependency: Clerk preload");
});
vi.mock("@t3tools/client-runtime/jones/updates", () => {
  throw new Error("Forbidden core dependency: live update client");
});
vi.mock("./jonesMacStaging.ts", () => {
  throw new Error("Forbidden core dependency: jonesMacStaging");
});
vi.mock("./stagingJobs.ts", () => {
  throw new Error("Forbidden core dependency: stagingJobs");
});
it("imports the core without Electron, updater, Clerk, native staging, the live update client or application startup", async () => {
  const core = await import("./pickerVerificationCore.ts");
  expect(typeof core.createPickerVerificationCore).toBe("function");
});
