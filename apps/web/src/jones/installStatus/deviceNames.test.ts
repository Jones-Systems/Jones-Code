import { describe, expect, it } from "vite-plus/test";
import { installDeviceName, installDeviceNames } from "./deviceNames";

describe("install device names", () => {
  it("shortens known machines to the sidebar pill names and keeps the full name", () => {
    expect(installDeviceName("MJones’s Mac mini")).toEqual({
      short: "Mini",
      full: "MJones’s Mac mini",
      known: true,
    });
    expect(installDeviceName("MJones's Mac mini (2)").short).toBe("Mini");
    expect(installDeviceName("Test Server").short).toBe("Test");
    expect(installDeviceName("vps").short).toBe("VPS");
    expect(installDeviceName("home").short).toBe("Laptop");
    expect(installDeviceName("Studio Box", "mac-mini").short).toBe("Mini");
  });

  it("passes unknown names through unchanged", () => {
    expect(installDeviceName("Studio")).toEqual({ short: "Studio", full: "Studio" });
    expect(installDeviceName("Mini")).toMatchObject({ short: "Mini", full: "Mini" });
  });

  it("keeps full names when two devices would share a short name", () => {
    const names = installDeviceNames([
      { key: "a", label: "MJones’s Mac mini" },
      { key: "b", label: "Mac mini" },
      { key: "c", label: "VPS" },
    ]);
    expect(names.get("a")?.short).toBe("MJones’s Mac mini");
    expect(names.get("b")?.short).toBe("Mac mini");
    expect(names.get("c")?.short).toBe("VPS");
  });

  it("uses a supplied full name when the label is already compact", () => {
    expect(
      installDeviceNames([{ key: 1, label: "Mini", fullLabel: "MJones’s Mac mini" }]).get(1),
    ).toEqual({ short: "Mini", full: "MJones’s Mac mini" });
  });
});
