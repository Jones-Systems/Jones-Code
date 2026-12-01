import { describe, expect, it } from "vite-plus/test";
import {
  assertControlProcessPlacement,
  assertServerProcessPlacement,
  helperIdentityArguments,
  placementArguments,
  placementCommand,
  readProcessPlacementBinding,
  validateProcessPlacementBinding,
  ProcessPlacementError,
  type ProcessPlacementBinding,
} from "./processPlacement.ts";

const binding: ProcessPlacementBinding = {
  version: 1,
  helperPath: "/opt/t3/process-placement",
  helperSha256: "a".repeat(64),
  helperDevice: "1",
  helperInode: "10",
  control: { path: "/sys/fs/cgroup/t3-test/control", device: "29", inode: "101" },
  workload: { path: "/sys/fs/cgroup/t3-test/workload", device: "29", inode: "102" },
};
const environment = (value: unknown) => ({ T3_PROCESS_PLACEMENT: JSON.stringify(value) });

describe("required process placement", () => {
  it.each(["darwin", "win32"] as const)(
    "honors the injected %s host and refuses Linux placement",
    (platform) => {
      expect(() => validateProcessPlacementBinding(binding, platform)).toThrow(
        "Linux cgroup v2 is required",
      );
    },
  );
  it("leaves disabled commands and arguments intact", () => {
    const args = ["argument with spaces", "$HOME", "--"];
    expect(readProcessPlacementBinding({})).toBeUndefined();
    expect(placementCommand("payload", args, "workload", undefined)).toEqual({
      command: "payload",
      args,
    });
  });
  it("rejects invalid control placement before checking server priority", () => {
    expect(() => assertControlProcessPlacement(binding, "darwin")).toThrow(
      "Linux cgroup v2 is required",
    );
    expect(() => assertServerProcessPlacement(binding, "darwin")).toThrow(
      "Linux cgroup v2 is required",
    );
  });
  it("decodes the versioned binding without exposing unrelated environment", () => {
    expect(readProcessPlacementBinding(environment(binding))).toEqual(binding);
    expect(
      readProcessPlacementBinding(
        environment({ ...binding, serverPriority: { nice: -15, resetOnFork: true } }),
      ),
    ).toEqual({ ...binding, serverPriority: { nice: -15, resetOnFork: true } });
  });
  it("decodes v2 and verifies workload descendants without changing control arguments", () => {
    const v2 = { ...binding, version: 2, workloadMode: "systemd-descendant" } as const;
    expect(readProcessPlacementBinding(environment(v2))).toEqual(v2);
    expect(placementArguments(v2, "workload").slice(-2)).toEqual(["--verify-descendant", "--"]);
    expect(placementArguments(v2, "control")).toEqual(placementArguments(binding, "control"));
    expect(placementArguments(binding, "workload")).not.toContain("--verify-descendant");
  });
  it.each([
    "",
    "null",
    "{}",
    JSON.stringify({ ...binding, version: 2 }),
    JSON.stringify({ ...binding, workloadMode: "systemd-descendant" }),
    JSON.stringify({ ...binding, version: 2, workloadMode: "move" }),
    JSON.stringify({ ...binding, helperPath: "helper" }),
    JSON.stringify({ ...binding, extra: true }),
    JSON.stringify({ ...binding, helperPath: "/opt/unsafe\nhelper" }),
    JSON.stringify({
      ...binding,
      workload: { ...binding.workload, device: "18446744073709551616" },
    }),
    JSON.stringify({ ...binding, workload: { ...binding.workload, inode: "1".repeat(21) } }),
    JSON.stringify({ ...binding, workload: { ...binding.workload, extra: true } }),
    JSON.stringify({ ...binding, serverPriority: { nice: -15, resetOnFork: true, extra: true } }),
    JSON.stringify({ ...binding, helperSha256: "bad" }),
    JSON.stringify({ ...binding, helperDevice: undefined }),
    JSON.stringify({ ...binding, helperInode: "0" }),
    JSON.stringify({ ...binding, helperDevice: "18446744073709551616" }),
    JSON.stringify({ ...binding, workload: binding.control }),
    JSON.stringify({
      ...binding,
      workload: { ...binding.workload, path: `${binding.control.path}/child` },
    }),
    JSON.stringify({
      ...binding,
      workload: { ...binding.workload, path: "/sys/fs/cgroup/a/../b" },
    }),
    JSON.stringify({ ...binding, serverPriority: { nice: -15, resetOnFork: false } }),
  ])("rejects malformed, unsupported, or overlapping required bindings", (text) => {
    expect(() => readProcessPlacementBinding({ T3_PROCESS_PLACEMENT: text })).toThrow(
      ProcessPlacementError,
    );
  });
  it("limits server priority to the actual server, not the launcher or telemetry", () => {
    const priority = { ...binding, serverPriority: { nice: -15, resetOnFork: true } } as const;
    expect(placementArguments(priority, "control")).not.toContain("--server-priority");
    expect(placementArguments(priority, "control", true)).toEqual([
      ...helperIdentityArguments(binding),
      "--role",
      "control",
      "--cgroup",
      binding.control.path,
      "--device",
      "29",
      "--inode",
      "101",
      "--server-priority",
      "-15",
      "--",
    ]);
    expect(placementArguments(priority, "workload")).not.toContain("--server-priority");
  });
  it("rejects unavailable placement before handing any executable to a spawner", () => {
    let executed = false;
    expect(() => {
      const command = placementCommand("sentinel", [], "workload", binding);
      executed = command.command === "sentinel";
    }).toThrow(ProcessPlacementError);
    expect(executed).toBe(false);
  });
});
