import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ReactNode } from "react";
import { act, createContext, useReducer } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { WorktreeTexts } from "./useWorktreeTexts";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    worktree: { texts: null as WorktreeTexts | null },
    selects: new Map<string, (id: string) => void>(),
    updateSettings: vi.fn(),
    config: {},
    alert: vi.fn(),
    targets: [] as ReturnType<typeof environment>[],
    /** Known computers a write cannot reach: offline, or connected without their settings yet. */
    unreachable: [] as ReturnType<typeof unreachable>[],
    selectedIds: null as ReadonlySet<string> | null,
    projectMembers: null as readonly string[] | null,
    /** Renders the mounted page again, as a connection change does. */
    connectionsChanged: () => {},
    readOnly: new Set<string>(),
    projectSelected: false,
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Alert: { alert: mocks.alert },
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress: () => void;
    accessibilityLabel?: string;
  }) => (
    <button disabled={disabled} onClick={onPress} aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (atom === mocks.config ? null : AsyncResult.success({})),
  useAtomSet: () => () => {},
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
vi.mock("./components/AutoSettleDaysField", () => ({ AutoSettleDaysField: () => null }));
vi.mock("./components/IssueTrackerList", () => ({ IssueTrackerList: () => null }));
vi.mock("./components/SourceControlAccounts", () => ({ ProjectAccountSection: () => null }));
vi.mock("./components/VersionControlSection", () => ({ VersionControlSection: () => null }));
vi.mock("./components/SourceControlProviderList", () => ({
  SourceControlProviderList: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () =>
    new Set(
      mocks.targets
        .map((target) => target.environmentId)
        .filter((environmentId) => !mocks.readOnly.has(environmentId)),
    ),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateSettings: {},
    configValueAtom: () => mocks.config,
    settingsValueAtom: () => null,
  },
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: () => null } }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: [...mocks.targets, ...mocks.unreachable] }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.updateSettings,
}));
vi.mock("../threads/thread-settings-options", () => ({
  RUNTIME_MODE_CHOICES: [],
  withManagedRuntimeModeLimits: (choices: readonly unknown[]) => choices,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: Children,
  ScreenScrollViewBottomInset: createContext(0),
}));
vi.mock("../../components/ui/Toast", () => ({
  Toast: ({ message, onDismiss }: { message: string; onDismiss: () => void }) => (
    <button aria-label="Dismiss message" onClick={onDismiss}>
      {message}
    </button>
  ),
}));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Notice", () => ({ Notice: () => null }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({
    title: "Filter",
    icon: "line.3.horizontal.decrease.circle",
    items: [],
  }),
}));
vi.mock("./components/SourceControlWritingSections", () => ({
  SourceControlWritingSections: () => null,
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: mocks.alert }));
vi.mock("./components/SettingsSelectRow", () => ({ SettingsSelectRow: () => null }));
vi.mock("./InstructionsSheet", () => ({ InstructionsSheet: () => null }));
vi.mock("./components/DatabaseStorageNotice", () => ({ DatabaseStorageNotice: () => null }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
vi.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({
    label,
    value,
    disabled,
    onValueChange,
  }: {
    label: string;
    value: boolean | null;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-checked={value ?? "mixed"}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    >
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/ScopedSwitchRow", () => ({
  ScopedSwitchRow: (props: {
    label: string;
    state: { disabled: boolean; value: boolean; mixed: boolean };
    onChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-checked={props.state.mixed ? "mixed" : props.state.value}
      disabled={props.state.disabled}
      onClick={() => props.onChange(!props.state.value)}
    >
      {props.label}
    </button>
  ),
}));
vi.mock("./ModelSetting", () => ({ ModelSettingRow: () => null }));
vi.mock("./TextSetting", () => ({ TextSettingRow: () => null, TextSettingSheet: () => null }));
vi.mock("./WorktreeSettings", () => ({
  BRANCH_NAMING_CHOICES: [{ mode: "custom", label: "Custom", description: "" }],
  BranchNamesSection: (props: { children: ReactNode; texts: WorktreeTexts }) => {
    mocks.worktree.texts = props.texts;
    return props.children;
  },
  WorktreeCleanupSection: () => null,
  WorktreeLocationRow: () => null,
}));
vi.mock("./components/SettingsSelectRow", () => ({
  SettingsSelectRow: (props: { label: string; onSelect: (id: string) => void }) => {
    mocks.selects.set(props.label, props.onSelect);
    return null;
  },
}));
vi.mock("./components/SettingsRow", () => ({ SettingsRow: () => null }));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => {
    const [, rerender] = useReducer((count: number) => count + 1, 0);
    mocks.connectionsChanged = rerender;
    return {
      selectedTargets: mocks.targets,
      selectedIds: mocks.selectedIds,
      projectGroups: [
        {
          key: "project",
          label: "Project",
          members: (
            mocks.projectMembers ?? mocks.targets.map(({ environmentId }) => environmentId)
          ).flatMap((environmentId) =>
            ["project", "second-checkout"].map((id) => ({
              project: { environmentId, id, workspaceRoot: `/work/${id}` },
            })),
          ),
        },
      ],
      selectedProjectKey: mocks.projectSelected ? "project" : null,
    };
  },
}));

import {
  SettingsEnvironmentSourceControlRouteScreen,
  SettingsThreadsRouteScreen,
  SettingsWorktreesRouteScreen,
} from "./SettingsServerControlsRouteScreen";

function environment(environmentId: string, label: string) {
  return {
    environmentId,
    label,
    connection: { phase: "connected" },
    serverConfig: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: false,
        sidebarAutoSettleOnMerge: false,
      },
      environment: {
        capabilities: { projectSettingsOverrides: true, threadAutoSettlement: true },
      },
    },
  };
}

function unreachable(environmentId: string, label: string, phase = "offline") {
  return { environmentId, label, connection: { phase }, serverConfig: null };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.targets = [environment("local", "Local")];
  mocks.unreachable = [];
  mocks.selectedIds = null;
  mocks.projectMembers = null;
  mocks.projectSelected = false;
  mocks.readOnly = new Set();
  mocks.alert.mockReset();
  mocks.updateSettings.mockReset();
  mocks.updateSettings.mockResolvedValue(AsyncResult.success(undefined));
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SettingsServerControlsRouteScreen", () => {
  it("warns about a selected environment whose settings file cannot be used", () => {
    const laptop = environment("laptop", "Laptop");
    Object.assign(laptop.serverConfig, {
      issues: [{ kind: "settings.malformed", message: "Settings file /x is not valid JSON." }],
    });
    mocks.targets = [environment("local", "Local"), laptop];
    act(() => root.render(<SettingsWorktreesRouteScreen />));

    expect(container.textContent).toContain("The settings file on Laptop cannot be used");
    expect(container.textContent).toContain("Settings file /x is not valid JSON.");
    expect(container.textContent).not.toContain("The settings file on Local");

    // The environment repaired its file: the next config has no settings issue.
    const repaired = environment("laptop", "Laptop");
    Object.assign(repaired.serverConfig, { issues: [] });
    mocks.targets = [environment("local", "Local"), repaired];
    // A new key remounts the screen, so it reads the repaired targets.
    act(() => root.render(<SettingsWorktreesRouteScreen key="repaired" />));
    expect(container.textContent).not.toContain("cannot be used");
  });

  it("sends a draft saved during a pending write once that write settles", async () => {
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsWorktreesRouteScreen />));

    await act(async () => mocks.selects.get("Naming")!("custom"));
    act(() => mocks.worktree.texts!.field("branchNameInstructions").setText("Use issue IDs."));
    act(() => mocks.worktree.texts!.save());
    expect(mocks.updateSettings).toHaveBeenCalledOnce();

    await act(async () => pending.resolve(AsyncResult.success(undefined)));

    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: {
        patch: { branchNamingMode: "custom", branchNameInstructions: "Use issue IDs." },
      },
    });
  });

  // regression: #18381 branch naming text saves when you leave the screen
  it("saves everything typed in one patch when the screen closes", async () => {
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    act(() => mocks.worktree.texts!.field("branchNamePrefix").setText("feat/"));
    act(() => mocks.worktree.texts!.field("branchNameInstructions").setText("New rules."));
    await act(async () => root.unmount());
    root = createRoot(container);

    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: { patch: { branchNamePrefix: "feat/", branchNameInstructions: "New rules." } },
    });
  });

  it("disables auto-settle when a selected environment cannot save settings", () => {
    const remote = environment("remote", "Remote");
    // Auto-settle rows skip a server without auto-settlement, but the page still saves to it.
    remote.serverConfig.environment.capabilities.threadAutoSettlement = false;
    mocks.targets = [environment("local", "Local"), remote];
    mocks.readOnly = new Set(["remote"]);
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const autoSettle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Merged threads",
    )!;
    expect(autoSettle.disabled).toBe(true);
  });

  it("distinguishes approvals for the same tool in two checkouts on one environment", async () => {
    const remote = environment("remote", "Remote");
    const approval = {
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code-direct",
      tool: "delegate_task",
    } as const;
    const second = { ...approval, projectId: ProjectId.make("second-checkout") };
    remote.serverConfig.settings.codexMcpToolApprovals = [approval, second];
    mocks.targets = [environment("local", "Local"), remote];
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const header = container.querySelector<HTMLButtonElement>(
      'button[aria-label="T3 Code tools, 2 always allowed"]',
    )!;
    expect(container.textContent).not.toContain("delegate_task");
    act(() => header.click());
    const revoke = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke approval for delegate_task · /work/second-checkout · Codex · Remote"]',
    )!;
    await act(async () => revoke.click());

    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "remote",
      input: { patch: { revokeCodexMcpToolApprovals: [second] } },
    });
  });

  it("resets only visible approvals in one write per environment", async () => {
    const local = environment("local", "Local");
    const remote = environment("remote", "Remote");
    const delegate = {
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code-direct",
      tool: "delegate_task",
    } as const;
    const schedule = { ...delegate, server: "t3-code", tool: "schedule_task" } as const;
    local.serverConfig.settings.codexMcpToolApprovals = [
      delegate,
      schedule,
      { ...delegate, projectId: ProjectId.make("another-project") },
    ];
    remote.serverConfig.settings.codexMcpToolApprovals = [schedule];
    mocks.targets = [local, remote];
    mocks.projectSelected = true;
    act(() => root.render(<SettingsThreadsRouteScreen />));
    const header = container.querySelector<HTMLButtonElement>(
      'button[aria-label="T3 Code tools, 3 always allowed"]',
    )!;
    act(() => header.click());
    const reset = container.querySelector<HTMLButtonElement>('button[aria-label="Reset all"]')!;
    await act(async () => reset.click());
    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: { patch: { revokeCodexMcpToolApprovals: [delegate, schedule] } },
    });
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "remote",
      input: { patch: { revokeCodexMcpToolApprovals: [schedule] } },
    });
  });
});

describe("saving for all computers while one is offline", () => {
  const PULL = "Automatically pull";
  const show = () => act(() => root.render(<SettingsEnvironmentSourceControlRouteScreen />));
  const pullSwitch = () =>
    [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === PULL,
    )!;
  const save = () => act(async () => pullSwitch().click());
  const toast = () => container.querySelector('button[aria-label="Dismiss message"]');
  const threeOfFour = () => {
    mocks.targets = [
      environment("desk", "Desk"),
      environment("mini", "Mini"),
      environment("vps", "VPS"),
    ];
    mocks.unreachable = [unreachable("laptop", "Laptop")];
  };

  it("says before a save which computer is offline and won't be changed", () => {
    threeOfFour();
    show();

    expect(container.textContent).toContain(
      "3 of 4 computers connected · Laptop is offline and won’t be changed",
    );
    expect(toast()).toBeNull();
  });

  it("saves only on connected computers, names the skipped one, and sends it nothing later", async () => {
    threeOfFour();
    show();
    await save();

    const saves = ["desk", "mini", "vps"].map((environmentId) => [
      { environmentId, input: { patch: { defaultAutoPull: true } } },
    ]);
    expect(mocks.updateSettings.mock.calls).toEqual(saves);
    expect(toast()?.textContent).toBe(
      "Saved on 3 of 4 computers. Laptop is offline and wasn’t changed.",
    );
    expect(mocks.alert).not.toHaveBeenCalled();

    // The laptop returns with its own old value: it is flagged as different, not written to.
    for (const target of mocks.targets) target.serverConfig.settings.defaultAutoPull = true;
    mocks.targets = [...mocks.targets, environment("laptop", "Laptop")];
    mocks.unreachable = [];
    await act(async () => mocks.connectionsChanged());

    expect(mocks.updateSettings.mock.calls).toEqual(saves);
    expect(pullSwitch().getAttribute("aria-checked")).toBe("mixed");
    expect(container.textContent).not.toContain("offline");
    expect(toast()?.textContent).toBe(
      "Saved on 3 of 4 computers. Laptop wasn’t ready and wasn’t changed.",
    );
    act(() => (toast() as HTMLButtonElement).click());
    expect(toast()).toBeNull();
  });

  it("shows no notice before or after a save when every computer is connected", async () => {
    threeOfFour();
    mocks.unreachable = [];
    show();
    expect(container.textContent).not.toContain("computers");
    await save();

    expect(mocks.updateSettings).toHaveBeenCalledTimes(3);
    expect(container.textContent).not.toContain("computers");
    expect(toast()).toBeNull();
  });

  it("does not count a computer whose write failed as saved", async () => {
    threeOfFour();
    mocks.updateSettings.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Connection lost"))),
    );
    show();
    await save();

    expect(mocks.alert).toHaveBeenCalledExactlyOnceWith(
      "Could not save settings",
      "Desk: Connection lost",
    );
    expect(toast()?.textContent).toBe(
      "Saved on 2 of 4 computers. Laptop is offline and wasn’t changed.",
    );

    mocks.updateSettings.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new Error("Connection lost"))),
    );
    await save();
    expect(toast()).toBeNull();
  });

  it("names several offline computers and one whose settings have not loaded", async () => {
    mocks.targets = [environment("desk", "Desk")];
    mocks.unreachable = [
      unreachable("laptop", "Laptop"),
      unreachable("mini", "Mini", "reconnecting"),
      unreachable("vps", "VPS", "connected"),
    ];
    show();
    expect(container.textContent).toContain(
      "2 of 4 computers connected · Laptop, Mini are offline and won’t be changed · VPS is still loading and won’t be changed",
    );
    await save();

    expect(mocks.updateSettings).toHaveBeenCalledOnce();
    expect(toast()?.textContent).toBe(
      "Saved on 1 of 4 computers. Laptop, Mini are offline and weren’t changed. VPS wasn’t ready and wasn’t changed.",
    );
  });

  it("counts only the computers the selected scope covers", () => {
    threeOfFour();
    mocks.selectedIds = new Set(["desk", "mini", "vps"]);
    show();
    expect(container.textContent).not.toContain("computers connected");

    mocks.selectedIds = null;
    mocks.projectSelected = true;
    mocks.projectMembers = ["desk", "laptop"];
    act(() => mocks.connectionsChanged());
    expect(container.textContent).toContain(
      "1 of 2 computers connected · Laptop is offline and won’t be changed",
    );

    mocks.projectMembers = ["desk", "mini"];
    act(() => mocks.connectionsChanged());
    expect(container.textContent).not.toContain("computers connected");
  });

  it("reports a draft saved as its page closed", async () => {
    threeOfFour();
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValue(pending.promise);
    act(() => mocks.worktree.texts!.field("branchNamePrefix").setText("jones"));
    act(() => mocks.worktree.texts!.save());
    act(() => root.render(null));
    await act(async () => pending.resolve(AsyncResult.success(undefined)));

    expect(mocks.alert).toHaveBeenCalledExactlyOnceWith(
      "Saved on 3 of 4 computers. Laptop is offline and wasn’t changed.",
    );
  });

  it("names the offline computer after resetting every tool approval", async () => {
    threeOfFour();
    mocks.targets[0]!.serverConfig.settings.codexMcpToolApprovals = [
      {
        projectId: ProjectId.make("project"),
        instanceId: ProviderInstanceId.make("codex"),
        server: "t3-code-direct",
        tool: "delegate_task",
      },
    ];
    act(() => root.render(<SettingsThreadsRouteScreen />));
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="T3 Code tools, 1 always allowed"]')!
        .click(),
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Reset all"]')!.click(),
    );

    expect(mocks.updateSettings).toHaveBeenCalledOnce();
    expect(toast()?.textContent).toBe(
      "Saved on 3 of 4 computers. Laptop is offline and wasn’t changed.",
    );
  });
});
