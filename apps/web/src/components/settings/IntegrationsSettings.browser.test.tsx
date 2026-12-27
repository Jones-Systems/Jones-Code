/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { BROWSER_PROFILE_MAX_COUNT } from "@t3tools/contracts/browserProfile";
import { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  persistClientSettingsPatch,
} from "../../hooks/useSettings";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";
import type { Project } from "../../types";

const environmentId = EnvironmentId.make("browser-settings");
const config = Schema.decodeSync(ServerConfig)({
  environment: {
    environmentId,
    label: "Desk",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "1.0.0",
    orchestrationProtocolVersion: 2,
    capabilities: { previewManagedProfiles: true, serverBrowser: true },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "t3_session",
  },
  cwd: "/workspace/browser",
  keybindingsConfigPath: "/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/workspace/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  settings: {},
});
const environments: EnvironmentPresentation[] = [
  {
    environmentId,
    label: "Desk",
    displayLabel: "Desk",
    displayUrl: "http://localhost:12345",
    relayManaged: false,
    pinned: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Desk",
        httpBaseUrl: "http://localhost:12345",
        wsBaseUrl: "ws://localhost:12345/ws",
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig: config,
  },
];
const projects: Project[] = [
  {
    id: ProjectId.make("browser-project"),
    environmentId,
    title: "Browser project",
    workspaceRoot: "/workspace/browser",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-14T00:00:00.000Z",
    updatedAt: "2026-11-14T00:00:00.000Z",
  },
];

// Profiles, link target and the advanced rows only work in the desktop app.
vi.mock(import("../../env"), async (original) => ({ ...(await original()), isElectron: true }));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments,
    presentationById: new Map(),
  }),
  usePrimaryEnvironmentId: () => environmentId,
  usePrimaryEnvironment: () => environments[0]!,
  readEnvironment: () => environments[0]!,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([environmentId]),
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => projects,
  useServerConfigs: () => new Map([[environmentId, config]]),
}));

const clearServer = vi.hoisted(() => vi.fn(async () => ({ _tag: "Success" })));
vi.mock("~/state/use-atom-command", async (original) => ({
  ...(await original<typeof import("../../state/use-atom-command")>()),
  useAtomCommand: () => clearServer,
}));

vi.mock("~/components/preview/previewBridge", async (original) => ({
  ...(await original<typeof import("../preview/previewBridge")>()),
  previewBridge: {
    clearCookies: vi.fn(async () => {}),
    clearCache: vi.fn(async () => {}),
    listBrowserImportSources: async () => [],
  },
}));
vi.mock("~/state/query", async (original) => ({
  ...(await original<typeof import("../../state/query")>()),
  useEnvironmentQuery: () => ({
    data: {
      managedChromeAvailable: true,
      defaultProfileId: "default",
      profiles: [{ id: "default", name: "Default", storeClass: "built-in" }],
    },
    isPending: false,
    refresh: () => {},
  }),
}));

import { previewBridge } from "../preview/previewBridge";
import { BrowserSettingsPanel } from "./IntegrationsSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";

const [group] = buildSidebarProjectSnapshots({
  projects,
  settings: DEFAULT_CLIENT_SETTINGS,
  primaryEnvironmentId: environmentId,
  resolveEnvironmentLabel: () => "Desk",
});
const isInert = (element: Element) => element.closest("[inert]") !== null;

it.each([true, false])(
  "clears only shared server copies with managed profiles %s",
  async (managed) => {
    clearServer.mockClear();
    const prior = config.environment.capabilities.previewManagedProfiles;
    Object.assign(config.environment.capabilities, { previewManagedProfiles: managed });
    try {
      await ensureClientSettingsHydrated();
      await persistClientSettingsPatch(
        { browserProfiles: [{ id: "work", name: "Work", kind: "persistent" }] },
        async () => {},
      );
      await using screen = await render(
        <SettingsScopeProvider search={{}} onChange={() => {}}>
          <BrowserSettingsPanel />
        </SettingsScopeProvider>,
        { router: "/settings/browser" },
      );
      const notice = managed
        ? /Separate server copies are kept/
        : /Servers that share the profile delete its data/;
      await screen.getByRole("button", { name: "Work options" }).click();
      await page.getByRole("menuitem", { name: "Clear cookies and cache" }).click();
      await expect.element(page.getByText(notice)).toBeVisible();
      await page.getByRole("button", { name: "Clear data" }).click();
      expect(previewBridge?.clearCookies).toHaveBeenCalledWith(environmentId, "work");
      expect(previewBridge?.clearCache).toHaveBeenCalledWith(environmentId, "work");
      expect(clearServer).toHaveBeenCalledTimes(managed ? 0 : 1);
      await screen.getByRole("button", { name: "Work options" }).click();
      await page.getByRole("menuitem", { name: "Remove profile and data" }).click();
      await expect.element(page.getByText(notice)).toBeVisible();
      await page.getByRole("button", { name: "Remove profile", exact: true }).click();
      await expect.poll(() => getClientSettings().browserProfiles.length).toBe(0);
      expect(clearServer).toHaveBeenCalledTimes(managed ? 0 : 2);
    } finally {
      Object.assign(config.environment.capabilities, { previewManagedProfiles: prior });
    }
  },
);

it("allows desktop profile edits and removal at capacity alongside a managed server catalog", async () => {
  await ensureClientSettingsHydrated();
  const browserProfiles = Array.from({ length: BROWSER_PROFILE_MAX_COUNT }, (_, i) => ({
    id: "local-" + i,
    name: i === 0 ? "Work" : "Profile " + (i + 1),
    kind: "persistent" as const,
  }));
  await persistClientSettingsPatch(
    { browserProfiles, browserDefaultProfileId: "default" },
    async () => {},
  );
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <BrowserSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/browser" },
  );
  await expect.element(screen.getByText("Browser profiles on Desk")).toBeVisible();
  const add = screen.getByRole("button", { name: "Add profile" });
  await add.click();
  await expect
    .element(page.getByRole("menuitem", { name: "Blank profile" }))
    .toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
  const rename = screen.getByRole("textbox", { name: "Rename Work" });
  await expect.element(rename).toBeEnabled();
  await rename.fill("Office");
  await userEvent.keyboard("{Enter}");
  const options = screen.getByRole("button", { name: "Office options" });
  await options.click();
  await page.getByRole("menuitem", { name: "Set as default" }).click();
  await expect.poll(() => getClientSettings().browserDefaultProfileId).toBe("local-0");
  await options.click();
  await page.getByRole("menuitem", { name: "Remove profile and data" }).click();
  await page.getByRole("button", { name: "Remove profile", exact: true }).click();
  await expect
    .poll(() => getClientSettings().browserProfiles.length)
    .toBe(BROWSER_PROFILE_MAX_COUNT - 1);
  expect(getClientSettings().browserDefaultProfileId).toBe("default");
  expect(previewBridge?.clearCookies).toHaveBeenCalledWith(environmentId, "local-0");
  expect(previewBridge?.clearCache).toHaveBeenCalledWith(environmentId, "local-0");
  await add.click();
  await expect
    .element(page.getByRole("menuitem", { name: "Blank profile" }))
    .not.toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
});

it.each([
  { scope: "a project", search: { project: group!.projectKey } },
  {
    scope: "a checkout",
    search: { project: group!.projectKey, checkout: group!.memberProjects[0]!.physicalProjectKey },
  },
])("shows device preferences read-only for $scope", async ({ search }) => {
  await ensureClientSettingsHydrated();
  await persistClientSettingsPatch(
    { browserProfiles: [{ id: "work", name: "Work", kind: "persistent" }] },
    async () => {},
  );
  await using screen = await render(
    <SettingsScopeProvider search={search} onChange={() => {}}>
      <BrowserSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/browser" },
  );

  for (const name of ["Search engine", "Open links in"]) {
    expect(isInert(screen.getByRole("combobox", { name }).element())).toBe(true);
  }
  expect(isInert(screen.getByRole("switch", { name: "Agent browser access" }).element())).toBe(
    false,
  );
  // Profiles save for this device in every scope, but the default profile is a device preference.
  await expect.element(screen.getByRole("button", { name: "Add profile" })).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "Work options" }));
  await expect
    .element(page.getByRole("menuitem", { name: "Set as default" }))
    .toHaveAttribute("aria-disabled", "true");
});

it("saves a typed default viewport size on Enter", async () => {
  await ensureClientSettingsHydrated();
  await persistClientSettingsPatch(
    { browserDefaultViewport: { _tag: "freeform", width: 1280, height: 800 } },
    async () => {},
  );
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <BrowserSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/browser" },
  );

  await userEvent.click(screen.getByRole("button", { name: "Advanced" }));
  const width = screen.getByRole("textbox", { name: "Default viewport width" });
  await userEvent.clear(width);
  await userEvent.type(width, "1440");
  await userEvent.keyboard("{Enter}");
  await expect.element(width).toHaveFocus();
  expect(getClientSettings().browserDefaultViewport).toEqual({
    _tag: "freeform",
    width: 1440,
    height: 800,
  });
});
