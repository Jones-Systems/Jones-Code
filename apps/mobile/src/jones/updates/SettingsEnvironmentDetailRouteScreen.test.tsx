/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { RegistryContext } from "@effect/atom-react";
import type { JonesUpdateObservation } from "@t3tools/client-runtime/jones/updates";
import { AuthEnvironmentMaintainScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { UpdateAllServersSection } from "../../features/settings/UpdateAllServersSection";
import { SettingsEnvironmentDetailRouteScreen } from "../../features/settings/SettingsEnvironmentDetailRouteScreen";
import { appAtomRegistry } from "../../state/atom-registry";
import { jonesUpdates } from "./JonesUpdateControls";

const { Children, alert, updateServer } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  alert: vi.fn<typeof import("../../components/ui/Dialog").alert>(),
  updateServer: vi.fn(),
}));

vi.mock("react-native", () => ({ View: Children, Alert: { alert } }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/Dialog", () => ({
  alert,
  confirm: ({
    title,
    message,
    confirmText,
    onConfirm,
  }: {
    title: string;
    message: string;
    confirmText: string;
    onConfirm: () => void;
  }) => alert(title, message, [{ text: "Cancel" }, { text: confirmText, onPress: onConfirm }]),
}));
vi.mock("../../components/ui/ListRowLayout", () => ({
  ListRowLayout: ({ accessory }: { accessory: ReactNode }) => accessory,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../connection/catalog", () => ({
  environmentCatalog: {
    get catalogValueAtom() {
      return catalogAtom;
    },
  },
}));
vi.mock("../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: vi.fn() }));
vi.mock("../../state/peerLinks", () => ({ peerLinkEnvironment: { names: vi.fn() } }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({}) }));
vi.mock("../../features/settings/components/ProblemRow", () => ({ useReasonAlert: () => vi.fn() }));
vi.mock("../../features/settings/EnvironmentHeader", () => ({ EnvironmentHeader: () => null }));
vi.mock("../../features/settings/EnvironmentIconPicker", () => ({
  EnvironmentIconPicker: () => null,
}));
vi.mock("../../features/connection/ConnectionDiagnosisDetails", () => ({
  useConnectionDiagnosis: () => ({ state: {}, diagnosis: null }),
}));
vi.mock("../../features/settings/environmentActions", () => ({
  useEnvironmentActions: () => vi.fn(),
  useEnvironmentAccess: () => ({ connected: true, actions: { enabled: true } }),
  useEnvironmentMcpUrl: () => null,
  useSaveEnvironmentIdentity: () => vi.fn(),
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/ListRow", () => ({ ListRow: Children }));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("../../features/connection/ConnectionEnvironmentRow", () => ({
  ConnectionEnvironmentRow: () => null,
}));
vi.mock("../../features/settings/EnvironmentRoutesSection", () => ({
  EnvironmentRoutesSection: () => null,
}));
vi.mock("../../features/settings/components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("../../features/settings/components/SettingsSection", () => ({
  SettingsSection: Children,
}));
vi.mock("../../features/settings/components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: () => null,
}));
vi.mock("../workMode/WorkModeSettings", () => ({ WorkModeSettings: () => null }));

vi.mock("../../state/server", () => ({
  describeOutdatedServer: "describe",
  updateOutdatedServer: "outdated",
  serverEnvironment: {
    configValueAtom: () => configAtom,
    updateStateAtom: () => updateStateAtom,
    updateServer: "updateServer",
    updateProvider: "updateProvider",
    refreshProviders: "refreshProviders",
  },
}));
vi.mock("../../state/session", () => ({
  sessionHasScope: (result: AsyncResult.AsyncResult<AuthSessionState>) =>
    AsyncResult.isSuccess(result) &&
    result.value.authenticated &&
    result.value.permissions?.includes(AuthEnvironmentMaintainScope) === true,
  environmentSession: {
    sessionStateValueAtom: () => sessionAtom,
    sessionStateAtom: () => sessionResultAtom,
  },
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    presentationAtom: () => presentationAtom,
    get presentationsAtom() {
      return presentationsAtom;
    },
  },
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteConnections: () => ({
    connectedEnvironments: [
      {
        environmentId,
        environmentLabel: "Test server",
        connectionState: "connected",
        isEnabled: true,
      },
    ],
  }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "updateServer" ? updateServer : vi.fn()),
}));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../lib/uuid", () => ({ uuidv4: vi.fn() }));
vi.mock("./actionJournal", async () => {
  const { createJonesActionJournal } =
    await import("@t3tools/client-runtime/jones/updates/action-journal");
  return {
    mobileJonesJournal: createJonesActionJournal({ getItem: () => null, setItem: () => {} }),
  };
});
vi.mock("@t3tools/client-runtime/jones/updates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/jones/updates")>()),
  createJonesUpdateAtoms: () => ({
    observation: (id: EnvironmentId) => (id === otherId ? otherObservationAtom : observationAtom),
    value: () => jonesStateAtom,
    action: "action",
    operation: "operation",
    stop: "stop",
  }),
}));

const environmentId = EnvironmentId.make("settings-update-fixture");
const installedVersion = "1.0.0";
const targetVersion = "1.1.0";
const config: Pick<ServerConfig, "environment" | "providers" | "settings"> = {
  environment: {
    environmentId,
    label: "Test server",
    platform: { os: "linux", arch: "x64" },
    serverVersion: installedVersion,
    capabilities: { repositoryIdentity: false, serverSelfUpdate: "respawn" },
  },
  providers: [],
  settings: DEFAULT_SERVER_SETTINGS,
};
const jonesSource = {
  repository: "Jones-Systems/Jones-Code",
  sha: "a".repeat(40),
  tree: "b".repeat(40),
} as const;
const jonesState: JonesUpdateState = {
  source: "jones-actions",
  channel: "jones-main",
  phase: "no-new",
  capability: { check: true, download: true, install: true },
  environmentId,
  currentVersion: installedVersion,
};
const session: AuthSessionState = {
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "session",
  },
  permissions: [AuthEnvironmentMaintainScope],
};
const configAtom = Atom.make(config);
const sessionAtom = Atom.make(session);
const sessionResultAtom = Atom.make(AsyncResult.success(session));
const presentationAtom = Atom.make((get) => ({
  entry: {
    enabled: true,
    target: { _tag: "BearerConnectionTarget", environmentId, label: "Test server" },
  },
  connection: { phase: "connected" },
  serverConfig: get(configAtom),
}));
const otherId = EnvironmentId.make("another-computer");
const otherObservationAtom = Atom.make<JonesUpdateObservation>({
  state: null,
  freshness: "unsupported",
});
const presentationsAtom = Atom.make((get) => {
  const first = get(presentationAtom);
  return new Map([
    [environmentId, first],
    [
      otherId,
      {
        ...first,
        entry: {
          enabled: true,
          target: { ...first.entry.target, environmentId: otherId, label: "Other server" },
        },
        serverConfig: config,
      },
    ],
  ]);
});
const catalogAtom = Atom.make((get) => ({ entries: get(presentationsAtom) }));
const updateStateAtom = Atom.make({ status: "idle" });
const observationAtom = Atom.make<JonesUpdateObservation>({
  state: null,
  freshness: "unsupported",
});
const jonesStateAtom = Atom.make((get) => get(observationAtom).state);
let container: HTMLDivElement;
let root: Root;
const fetchRelease = vi.fn(async () => Response.json({ tag_name: `v${targetVersion}` }));

function button(label: string) {
  return [...container.querySelectorAll("button")].find((entry) => entry.textContent === label);
}

async function click(label: string) {
  const entry = button(label);
  expect(entry?.disabled).toBe(false);
  await act(async () => entry?.click());
}

function dialogButton(label: string) {
  const entry = alert.mock.lastCall?.[2]?.find((choice) => choice.text === label);
  expect(entry).toBeDefined();
  return entry;
}

function setJonesIdentity(signal: "state" | "source") {
  if (signal === "state") {
    appAtomRegistry.set(observationAtom, { state: jonesState, freshness: "fresh" });
  } else {
    appAtomRegistry.set(configAtom, {
      ...config,
      environment: { ...config.environment, jonesSource },
    });
  }
}

async function render() {
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SettingsEnvironmentDetailRouteScreen route={{ params: { environmentId } }} />
      </RegistryContext.Provider>,
    ),
  );
}

function expectNoUpstreamActions() {
  expect(button("Check for updates")).toBeUndefined();
  expect(button(`Update to ${targetVersion}`)).toBeUndefined();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchRelease);
  updateServer.mockResolvedValue(AsyncResult.success({ targetVersion }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  appAtomRegistry.reset();
  vi.unstubAllGlobals();
});

describe("environment update actions in mobile Settings", () => {
  it("offers the Jones build check when only fresh capable Jones state identifies the server", async () => {
    setJonesIdentity("state");
    await render();
    expectNoUpstreamActions();
    expect(button("Check for builds")?.disabled).toBe(false);
    expect(fetchRelease).not.toHaveBeenCalled();
  });

  it("hides upstream actions when only the descriptor identifies the server as Jones", async () => {
    setJonesIdentity("source");
    await render();
    expect(appAtomRegistry.get(jonesUpdates.value(environmentId))).toBeNull();
    expectNoUpstreamActions();
    expect(button("Check for builds")).toBeUndefined();
    expect(fetchRelease).not.toHaveBeenCalled();
  });

  it("checks upstream releases and dispatches only after confirmation for a T3 server", async () => {
    await render();
    await vi.waitFor(() => expect(button(`Update to ${targetVersion}`)).toBeDefined());
    expect(fetchRelease).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/\/releases\/latest$/),
      expect.objectContaining({ headers: { Accept: "application/json" } }),
    );
    expect(container.textContent).toContain(`Update to ${targetVersion}`);
    await click(`Update to ${targetVersion}`);
    expect(alert.mock.lastCall?.[0]).toBe("Update Test server?");
    expect(updateServer).not.toHaveBeenCalled();
    await act(async () => dialogButton("Cancel")?.onPress?.());
    expect(updateServer).not.toHaveBeenCalled();
    await click(`Update to ${targetVersion}`);
    await act(async () => dialogButton("Update")?.onPress?.());
    expect(updateServer).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { targetVersion },
    });
  });

  it.each(["state", "source"] as const)(
    "revokes an open upstream confirmation and clears the cached release when Jones %s arrives",
    async (signal) => {
      await render();
      await vi.waitFor(() => expect(button(`Update to ${targetVersion}`)).toBeDefined());
      await click(`Update to ${targetVersion}`);
      expect(updateServer).not.toHaveBeenCalled();
      const confirm = dialogButton("Update")?.onPress;
      expect(confirm).toBeTypeOf("function");

      await act(async () => {
        setJonesIdentity(signal);
        confirm?.();
      });

      expectNoUpstreamActions();
      expect(container.textContent).not.toContain(`Version ${targetVersion} is available.`);
      expect(updateServer).not.toHaveBeenCalled();
    },
  );
});

it("offers a Jones build for individual review alongside a T3 batch and checks identity again at confirmation", async () => {
  const open = vi.fn();
  appAtomRegistry.set(observationAtom, {
    freshness: "fresh",
    state: {
      ...jonesState,
      phase: "available",
      provenance: {
        repository: "Jones-Systems/Jones-Code",
        sourceSha: jonesSource.sha,
        sourceTree: jonesSource.tree,
        workflow: "linux",
        runId: 1,
        runAttempt: 1,
        artifactId: 2,
        artifactDigest: "d".repeat(64),
        platform: "linux",
        architecture: "x64",
        version: "build",
      },
    },
  });
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UpdateAllServersSection onOpenJones={open} />
      </RegistryContext.Provider>,
    ),
  );
  await click("Test server");
  expect(open).toHaveBeenCalledExactlyOnceWith(environmentId);
  expect(updateServer).not.toHaveBeenCalled();
  await click("Update all · T3 Code");
  expect(alert.mock.lastCall?.[1]).toContain("Other server");
  expect(alert.mock.lastCall?.[1]).not.toContain("Test server");
  const confirm = dialogButton("Update")?.onPress;
  await act(async () => {
    appAtomRegistry.set(otherObservationAtom, {
      freshness: "fresh",
      state: { ...jonesState, environmentId: otherId },
    });
    confirm?.();
  });
  expect(updateServer).not.toHaveBeenCalled();
});

it("does not update after permission is withdrawn with the confirmation open", async () => {
  await render();
  await click(`Update to ${targetVersion}`);
  const confirm = dialogButton("Update")?.onPress;
  await act(async () => {
    appAtomRegistry.set(sessionResultAtom, AsyncResult.success({ ...session, permissions: [] }));
    confirm?.();
  });
  expect(updateServer).not.toHaveBeenCalled();
});
