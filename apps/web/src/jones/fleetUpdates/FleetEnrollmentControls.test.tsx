/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { act } from "../testing/nodeRenderer";
import { cloneElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FleetDesktopState, FleetHostStatus } from "@t3tools/contracts/jones/fleet-updates";

const h = vi.hoisted(() => ({
  state: null as FleetDesktopState | null,
  disablements: new Map<
    string,
    { enrollmentId: string; observedAt: string; status: FleetHostStatus }
  >(),
  host: vi.fn(),
  refresh: vi.fn(),
  disablement: vi.fn(),
  bridge: vi.fn(),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: string) =>
    atom === "fleet-state" ? h.state : atom === "fleet-disablements" ? h.disablements : null,
}));
vi.mock("gt-react", () => ({
  T: ({ children }: { children: ReactNode }) => <>{children}</>,
  Var: ({ children }: { children: ReactNode }) => <>{children}</>,
  useGT: () => (text: string) => text,
}));
vi.mock("./runtime", () => ({
  fleetDesktopState: "fleet-state",
  fleetStatusError: "fleet-error",
  fleetDisablements: "fleet-disablements",
  reconcileFleetDisablement: h.disablement,
  fleetHost: h.host,
  refreshFleetDesktopState: h.refresh,
}));
vi.mock("../../components/ui/button", () => ({
  Button: ({ children, ...props }: ComponentProps<"button">) => (
    <button {...props}>{children}</button>
  ),
}));
vi.mock("../../components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render, children }: { render: ReactElement; children: ReactNode }) =>
    cloneElement(render, {}, children),
  TooltipPopup: () => null,
}));
// Render the automatic-updates popover open so its controls are reachable.
vi.mock("../../components/ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ render, children }: { render: ReactElement; children: ReactNode }) =>
    cloneElement(render, {}, children),
  PopoverPopup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/switch", () => ({
  Switch: ({
    checked,
    onCheckedChange,
    ...props
  }: ComponentProps<"button"> & { checked: boolean; onCheckedChange: (next: boolean) => void }) => (
    <button
      {...props}
      role="switch"
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
    />
  ),
}));
vi.mock("../../components/ui/checkbox", () => ({
  Checkbox: () => <input type="checkbox" />,
}));
import { FleetEnrollmentControls } from "./FleetEnrollmentControls";
const environmentId = EnvironmentId.make("selected-service");
const status: FleetHostStatus = {
  environmentId,
  operationProtocol: 1,
  enrollment: null,
  operation: null,
  update: {
    source: "jones-actions",
    channel: "jones-main",
    phase: "no-new",
    environmentId,
    currentVersion: "preview",
    installedSource: {
      repository: "Jones-Systems/Jones-Code",
      sha: "a".repeat(40),
      tree: "b".repeat(40),
    },
    capability: { check: true, download: true, install: true },
  },
};
let tree: ReactTestRenderer | undefined;
beforeEach(() => {
  h.state = { schema: 1, enrollments: [], campaigns: [] };
  h.host.mockReset().mockResolvedValue(status);
  h.disablement.mockReset();
  h.disablements.clear();
  h.refresh.mockReset().mockImplementation(async () => h.state);
  h.bridge.mockReset().mockImplementation(async () => h.state);
  vi.stubGlobal("window", { desktopBridge: { fleetUpdates: h.bridge } });
});
afterEach(async () => {
  await act(() => tree?.unmount());
  tree = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function mount() {
  await act(async () => {
    tree = create(
      <FleetEnrollmentControls environmentId={environmentId} label="Selected service" />,
    );
  });
}
const button = (label: "Turn on" | "Turn off") =>
  tree!.root
    .findAllByType("button")
    .find(
      (node) => node.props["aria-label"] === `${label} automatic updates for Selected service`,
    )!;

describe("fleet enrollment settings", () => {
  it("does not enroll from pairing or discovery and requires actual operation protocol support", async () => {
    h.host.mockResolvedValue({ ...status, operationProtocol: null });
    await mount();
    expect(button("Turn on").props.disabled).toBe(true);
    expect(h.host.mock.calls.every(([, request]) => request.action === "status")).toBe(true);
    expect(h.bridge).not.toHaveBeenCalled();
    expect(JSON.stringify(tree!.toJSON())).toContain("host setup required");
    // The row shows one compact trigger; the switch and explanations live behind it.
    expect(
      tree!.root
        .findAllByType("button")
        .some(
          (node) =>
            node.props["aria-label"] ===
            "Automatic updates for Selected service: Off, host setup required",
        ),
    ).toBe(true);
  });
  it("reports an unreachable host as unavailable rather than as needing setup", async () => {
    h.host.mockRejectedValue(new Error("offline"));
    await mount();
    const text = JSON.stringify(tree!.toJSON());
    expect(text).toContain("host status unavailable");
    expect(text).not.toContain("host setup required");
    expect(button("Turn on").props.disabled).toBe(true);
    h.host.mockResolvedValue(status);
    await act(async () => {
      tree!.root
        .findAllByType("button")
        .find((node) => node.props["aria-label"]?.startsWith("Refresh"))!
        .props.onClick();
    });
    expect(JSON.stringify(tree!.toJSON())).not.toContain("host status unavailable");
    expect(button("Turn on").props.disabled).toBe(false);
  });
  it("enrolls only the selected service after an explicit click", async () => {
    h.host.mockImplementation(async (_id, request) =>
      request.action === "enroll" ? { ...status, enrollment: request.input.enrollment } : status,
    );
    await mount();
    expect(h.bridge).not.toHaveBeenCalled();
    await act(async () => {
      button("Turn on").props.onClick();
    });
    const call = h.host.mock.calls.find(([, request]) => request.action === "enroll")!;
    expect(call[0]).toBe(environmentId);
    expect(call[1].input.enrollment).toMatchObject({
      environmentId,
      enabled: true,
      continueRunningThreads: false,
    });
    expect(h.bridge).toHaveBeenCalledWith({
      action: "enroll",
      enrollment: call[1].input.enrollment,
    });
    expect(h.host.mock.calls.some(([, request]) => request.action === "activate")).toBe(false);
  });
  it("does not save an unconfirmed host enrollment and releases the busy state", async () => {
    await mount();
    await act(async () => {
      button("Turn on").props.onClick();
    });
    expect(h.host.mock.calls.some(([, request]) => request.action === "enroll")).toBe(true);
    expect(h.bridge).not.toHaveBeenCalled();
    expect(JSON.stringify(tree!.toJSON())).toContain("Enrollment wasn’t confirmed and saved");
    expect(button("Turn on").props.disabled).toBe(false);
  });

  it("stops native automatic dispatch before attempting to disable an offline host", async () => {
    const enrollment = {
      environmentId,
      enrollmentId: "11111111-1111-4111-8111-111111111111",
      enabled: true,
      continueRunningThreads: false,
    };
    h.state = { schema: 1, enrollments: [enrollment], campaigns: [] };
    h.host.mockResolvedValue({ ...status, enrollment });
    h.disablement.mockImplementation(async (disabled) => {
      expect(h.bridge).toHaveBeenCalledWith({ action: "enroll", enrollment: disabled });
      expect(disabled).toEqual({ ...enrollment, enabled: false });
      throw new Error("offline");
    });
    await mount();
    await act(async () => {
      button("Turn off").props.onClick();
    });
    expect(h.disablement).toHaveBeenCalledTimes(1);
  });

  it("clears an older host-unavailable state after background confirmation", async () => {
    vi.setSystemTime(new Date("2026-11-28T17:00:00.000Z"));
    const savedOff = {
      environmentId,
      enrollmentId: "11111111-1111-4111-8111-111111111111",
      enabled: false,
      continueRunningThreads: false,
    };
    h.state = { schema: 1, enrollments: [savedOff], campaigns: [] };
    h.host.mockRejectedValue(new Error("offline"));
    await mount();
    expect(JSON.stringify(tree!.toJSON())).toContain("host status unavailable");
    expect(button("Turn on").props.disabled).toBe(true);

    h.disablements.set(environmentId, {
      enrollmentId: savedOff.enrollmentId,
      observedAt: "2026-11-28T17:00:01.000Z",
      status: { ...status, enrollment: savedOff },
    });
    await act(async () => {
      tree!.update(
        <FleetEnrollmentControls environmentId={environmentId} label="Selected service" />,
      );
    });
    expect(JSON.stringify(tree!.toJSON())).not.toContain("host status unavailable");
    expect(button("Turn on").props.disabled).toBe(false);
  });

  it("shows a saved shutoff as pending after reopening and clears it on host readback", async () => {
    const savedOff = {
      environmentId,
      enrollmentId: "11111111-1111-4111-8111-111111111111",
      enabled: false,
      continueRunningThreads: false,
    };
    h.state = { schema: 1, enrollments: [savedOff], campaigns: [] };
    h.host.mockResolvedValue({ ...status, enrollment: { ...savedOff, enabled: true } });
    h.disablement.mockResolvedValue({ ...status, enrollment: savedOff });
    await mount();
    expect(JSON.stringify(tree!.toJSON())).toContain("Turning off");
    expect(button("Turn on").props.disabled).toBe(true);
    await act(async () => {
      tree!.root
        .findAllByType("button")
        .find((node) => node.props["aria-label"]?.startsWith("Refresh"))!
        .props.onClick();
    });
    expect(h.disablement).toHaveBeenCalledWith(savedOff);
    expect(JSON.stringify(tree!.toJSON())).not.toContain("Turning off");
    expect(button("Turn on").props.disabled).toBe(false);
  });
});
