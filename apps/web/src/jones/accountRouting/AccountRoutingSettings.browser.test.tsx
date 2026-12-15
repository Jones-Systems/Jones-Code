/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";

import { RegistryProvider } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  AccountRoutingControlError,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type AutoRoutingFamily,
  type ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  readEnvironment,
  useEnvironmentProviders,
  useEnvironments,
  type EnvironmentPresentation,
} from "../../state/environments";
import { useProjects } from "../../state/entities";
import { AccountRoutingSettings } from "./AccountRoutingSettings";
import { accountRoutingSettingsApi, type RoutingPreview, type RoutingStatus } from "./settingsApi";

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: vi.fn(),
  useEnvironmentProviders: vi.fn(),
  readEnvironment: vi.fn(),
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: vi.fn(),
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("./settingsApi"), () => ({
  accountRoutingSettingsApi: {
    get: vi.fn(),
    preview: vi.fn(),
    update: vi.fn(),
    rearm: vi.fn(),
  },
}));

const laptop = EnvironmentId.make("laptop");
const mini = EnvironmentId.make("mini");
const vps = EnvironmentId.make("vps");
const projectId = ProjectId.make("example-project");
const remoteProject = ProjectId.make("remote-project");
const alpha = ProviderInstanceId.make("codex-alpha");
const beta = ProviderInstanceId.make("codex-beta");
const disabled = ProviderInstanceId.make("codex-disabled");
const offline = ProviderInstanceId.make("codex-offline");
const claude = ProviderInstanceId.make("claude-extra");
const checkedAt = "2026-01-01T00:00:00Z";
const model = "example-model";
const settings = {
  ...DEFAULT_UNIFIED_SETTINGS,
  providerInstances: {
    [alpha]: { driver: ProviderDriverKind.make("codex"), enabled: true, config: {} },
    [beta]: { driver: ProviderDriverKind.make("codex"), enabled: true, config: {} },
    [disabled]: { driver: ProviderDriverKind.make("codex"), enabled: false, config: {} },
    [claude]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true, config: {} },
  },
};

function provider(
  instanceId: ProviderInstanceId,
  displayName: string,
  family = "codex",
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(family),
    displayName,
    installed: true,
    enabled: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: null,
    checkedAt,
    models: [{ slug: model, name: "Example model", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
}

const codexProviders = [
  provider(alpha, "Account Alpha"),
  provider(beta, "Account Beta"),
  provider(disabled, "Disabled Account"),
  { ...provider(offline, "Offline Account"), installed: false },
];
const allProviders = [...codexProviders, provider(claude, "Claude Extra", "claudeAgent")];

function project(environmentId: EnvironmentId, id: ProjectId): EnvironmentProject {
  return {
    environmentId,
    id,
    title: "Example project",
    workspaceRoot: "/example",
    defaultModelSelection: null,
    scripts: [],
    createdAt: checkedAt,
    updatedAt: checkedAt,
  };
}

function environment(environmentId: EnvironmentId, displayLabel: string, connected = true) {
  return {
    environmentId,
    displayLabel,
    connection: { phase: connected ? "connected" : "error" },
    serverConfig: { environment: { capabilities: { accountAutoRouting: true } }, settings },
  } as unknown as EnvironmentPresentation;
}

function balanced(family: AutoRoutingFamily, revision: number): RoutingStatus {
  return { family, revision, epoch: revision, activeRule: null, policy: null, latches: [] };
}

function active(revision: number): RoutingStatus {
  const rule = {
    id: "rule-3",
    label: "Drain spare quota",
    enabled: true,
    expiresAt: "2099-08-10T03:00:00.000Z",
    phases: [
      {
        id: "phase-1",
        accounts: ["verified-alpha"],
        strategy: "ordered",
        until: "allHitWeeklyZero",
        drainTo: "zero",
        whenStalled: "wait",
      },
    ],
    onComplete: "hold",
  } as const;
  return {
    family: "codex",
    revision,
    epoch: revision,
    activeRule: { id: rule.id, label: rule.label },
    policy: {
      schemaVersion: 1,
      family: ProviderDriverKind.make("codex"),
      revision,
      epoch: revision,
      updatedAt: checkedAt,
      agentPins: "honor",
      exclude: ["verified-beta"],
      rules: [rule],
    },
    latches: [],
  };
}

function preview(revision: number, activeRule: boolean): RoutingPreview {
  return {
    eligible: true,
    selectedInstanceId: alpha,
    reason: "selected",
    familyEpoch: revision,
    policyRevision: revision,
    ruleId: activeRule ? "rule-3" : null,
    phaseIndex: activeRule ? 0 : null,
    preferredAccounts: ["verified-alpha"],
    nextReset: null,
    candidates: [
      { instanceId: alpha, accountKey: "verified-alpha", reason: "selected" },
      { instanceId: beta, accountKey: "verified-beta", reason: "excluded" },
    ],
  };
}

const api = vi.mocked(accountRoutingSettingsApi);
const CodexSection = () => page.getByRole("region", { name: "Codex account routing" });
const openSettings = (providers = codexProviders) =>
  render(
    <RegistryProvider>
      <AccountRoutingSettings
        environmentId={laptop}
        settings={settings}
        providers={providers}
        readOnly={false}
      />
    </RegistryProvider>,
  );

async function setup() {
  vi.resetAllMocks();
  await page.viewport(1000, 900);
  const environments = [
    environment(laptop, "Laptop"),
    environment(mini, "Mac mini"),
    environment(vps, "VPS", false),
  ];
  vi.mocked(useEnvironments).mockReturnValue({
    environments,
    isReady: true,
    networkStatus: "online",
    presentationById: new Map(),
  });
  vi.mocked(readEnvironment).mockImplementation(
    (id) => environments.find((entry) => entry.environmentId === id) ?? null,
  );
  vi.mocked(useEnvironmentProviders).mockReturnValue(
    new Map([
      [laptop, codexProviders],
      [mini, codexProviders],
    ]),
  );
  vi.mocked(useProjects).mockReturnValue([
    project(laptop, projectId),
    project(mini, remoteProject),
  ]);
  api.get.mockImplementation(async (id, family) => balanced(family, id === mini ? 12 : 3));
  api.update.mockImplementation(async (_id, input) =>
    input.action.type === "off"
      ? balanced(input.family, input.expectedRevision + 1)
      : active(input.expectedRevision + 1),
  );
}

it("discovers families and visibly prevents picks for disabled or offline accounts", async () => {
  await setup();
  await using _screen = await openSettings(allProviders);
  const card = CodexSection();
  await expect.element(card.getByText("Balanced", { exact: true })).toBeVisible();
  await expect.element(card.getByText("Epoch #3")).toBeVisible();
  await expect.element(card.getByText("Account Alpha · Enabled", { exact: true })).toBeVisible();
  await expect
    .element(card.getByRole("button", { name: "Disabled Account · Disabled" }))
    .toBeDisabled();
  await expect
    .element(card.getByRole("button", { name: "Offline Account · Offline" }))
    .toBeDisabled();
  await expect.element(page.getByText("Claude Extra · Enabled")).toBeVisible();
});

/**
 * Picks an option from a shared Select. A draft select then shows the choice; a select that
 * saves at once shows the saved policy instead, so its caller checks the request it sent.
 */
async function chooseOption(
  trigger: ReturnType<typeof page.getByRole>,
  label: string,
  { savesImmediately = false }: { readonly savesImmediately?: boolean } = {},
) {
  await userEvent.click(trigger);
  await userEvent.click(page.getByRole("option", { name: label, exact: true }));
  if (!savesImmediately) await expect.element(trigger).toHaveTextContent(label);
}

it("applies the preset with the displayed revision and defaults to the current environment", async () => {
  await setup();
  await using _screen = await openSettings();
  const card = CodexSection();
  await expect
    .element(card.getByRole("button", { name: "Apply to Current environment · Laptop" }))
    .toBeEnabled();
  await userEvent.click(card.getByRole("button", { name: "Account Alpha" }));
  await chooseOption(card.getByRole("combobox", { name: "Expires" }), "In 6 hours");
  await chooseOption(card.getByRole("combobox", { name: "When drained" }), "Hold new launches");
  await userEvent.click(card.getByRole("button", { name: "Burn down account" }));
  await expect.element(card.getByText("Drain spare quota")).toBeVisible();
  await expect.element(card.getByText(/Phase 1 of 1 · Expires/)).toBeVisible();
  expect(api.update).toHaveBeenCalledExactlyOnceWith(laptop, {
    family: "codex",
    expectedRevision: 3,
    context: { projectId, model, runtimeMode: settings.defaultRuntimeMode },
    action: {
      type: "burn",
      account: alpha,
      expiresAt: expect.stringMatching(/T.*Z$/),
      label: "Burn down Account Alpha",
      onComplete: "hold",
    },
  });
});

it("adds, reorders, configures and removes phases before submitting", async () => {
  await setup();
  await using _screen = await openSettings();
  const card = CodexSection();
  await userEvent.click(card.getByRole("button", { name: "Edit phases" }));
  await userEvent.click(
    card.getByRole("group", { name: "Phase 1" }).getByRole("button", { name: "Account Alpha" }),
  );
  await userEvent.click(card.getByRole("button", { name: "Add phase" }));
  const second = card.getByRole("group", { name: "Phase 2" });
  await userEvent.click(second.getByRole("button", { name: "Account Beta" }));
  await userEvent.click(second.getByRole("button", { name: "Account Alpha" }));
  await chooseOption(second.getByRole("combobox", { name: "Strategy" }), "Balanced");
  await userEvent.click(card.getByRole("button", { name: "Move phase 2 up" }));
  await userEvent.click(card.getByRole("button", { name: "Add phase" }));
  await userEvent.click(card.getByRole("button", { name: "Remove phase 3" }));
  await userEvent.click(card.getByRole("button", { name: "Apply phases" }));
  await expect.element(card.getByText("Applied · revision 4")).toBeVisible();
  expect(api.update).toHaveBeenCalledExactlyOnceWith(
    laptop,
    expect.objectContaining({
      expectedRevision: 3,
      action: expect.objectContaining({
        type: "phases",
        phases: [
          expect.objectContaining({
            accounts: [beta, alpha],
            strategy: "balanced",
            until: "allHitWeeklyZero",
          }),
          expect.objectContaining({ accounts: [alpha], strategy: "ordered" }),
        ],
      }),
    }),
  );
});

it("previews the winner and exclusion, then rearms, edits pins and exclusions, and turns off the rule", async () => {
  await setup();
  api.get.mockResolvedValue(active(3));
  api.preview.mockResolvedValue(preview(3, true));
  api.rearm.mockResolvedValue(active(4));
  await using _screen = await openSettings();
  const card = CodexSection();
  await expect.element(card.getByText("Drain spare quota")).toBeVisible();
  await userEvent.click(card.getByRole("button", { name: "Run preview" }));
  await expect.element(card.getByText("Next account · Account Alpha")).toBeVisible();
  await expect.element(card.getByText("Excluded", { exact: true })).toBeVisible();
  expect(api.preview).toHaveBeenCalledWith(
    laptop,
    { family: "codex", projectId, model, runtimeMode: settings.defaultRuntimeMode },
    expect.any(AbortSignal),
  );
  expect(api.update).not.toHaveBeenCalled();
  await userEvent.click(card.getByText("Exclusions and agent pins · Laptop"));
  await userEvent.click(card.getByRole("button", { name: "Rearm latches" }));
  await expect.element(card.getByText("Applied · revision 4")).toBeVisible();
  expect(api.rearm).toHaveBeenCalledExactlyOnceWith(laptop, {
    family: "codex",
    expectedRevision: 3,
    ruleId: "rule-3",
  });
  await chooseOption(
    card.getByRole("combobox", { name: "Agent pins" }),
    "Reroute agent pins during active rules",
    { savesImmediately: true },
  );
  await expect.element(card.getByText("Applied · revision 5")).toBeVisible();
  expect(api.update).toHaveBeenLastCalledWith(
    laptop,
    expect.objectContaining({
      expectedRevision: 4,
      action: expect.objectContaining({ type: "replace", agentPins: "reroute_during_rules" }),
    }),
  );
  await userEvent.click(card.getByRole("checkbox", { name: /Saved account/ }));
  await expect.element(card.getByText("Applied · revision 6")).toBeVisible();
  expect(api.update).toHaveBeenLastCalledWith(
    laptop,
    expect.objectContaining({
      expectedRevision: 5,
      action: { type: "exclude", accounts: [] },
    }),
  );
  await userEvent.click(card.getByRole("button", { name: "Off / Reset to Balanced" }));
  await expect.element(card.getByText("Balanced", { exact: true })).toBeVisible();
  expect(api.update).toHaveBeenLastCalledWith(laptop, {
    family: "codex",
    expectedRevision: 6,
    action: { type: "off" },
  });
});

it("applies Off with each host's revision and shows applied, conflict and unreachable together", async () => {
  await setup();
  api.update.mockImplementation(async (id, input) => {
    if (id === mini)
      throw new AccountRoutingControlError({
        code: "revision_conflict",
        actualRevision: 13,
        message: "Policy changed",
      });
    return balanced(input.family, input.expectedRevision + 1);
  });
  await using _screen = await openSettings();
  const card = CodexSection();
  await userEvent.click(card.getByRole("button", { name: /Apply to Current environment/ }));
  await userEvent.click(page.getByRole("menuitemcheckbox", { name: "All environments" }));
  await userEvent.keyboard("{Escape}");
  await userEvent.click(card.getByRole("button", { name: "Off / Reset to Balanced" }));
  const status = card.getByRole("status");
  await expect.element(status.getByText("Applied · revision 4")).toBeVisible();
  await expect.element(status.getByText("Conflict · revision 13")).toBeVisible();
  await expect.element(status.getByText("Unreachable", { exact: true })).toBeVisible();
  expect(api.update).toHaveBeenCalledWith(mini, {
    family: "codex",
    expectedRevision: 12,
    action: { type: "off" },
  });
  expect(api.update).toHaveBeenCalledTimes(2);
  expect(api.get).not.toHaveBeenCalledWith(vps, "codex");
});

it("syncs a preset by verified account key and leaves other environments untouched", async () => {
  await setup();
  api.preview.mockImplementation(async (id) => preview(id === mini ? 12 : 3, false));
  await using _screen = await openSettings();
  const card = CodexSection();
  await userEvent.click(card.getByRole("button", { name: /Apply to Current environment/ }));
  await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Mac mini" }));
  await userEvent.click(page.getByRole("menuitemcheckbox", { name: /Laptop · Current/ }));
  await userEvent.keyboard("{Escape}");
  await userEvent.click(card.getByRole("button", { name: "Account Alpha" }));
  await userEvent.click(card.getByRole("button", { name: "Burn down account" }));
  await expect.element(card.getByText("Applied · revision 13")).toBeVisible();
  expect(api.update).toHaveBeenCalledExactlyOnceWith(mini, {
    family: "codex",
    expectedRevision: 12,
    context: { projectId: remoteProject, model, runtimeMode: settings.defaultRuntimeMode },
    action: {
      type: "burn",
      account: "verified-alpha",
      label: "Burn down Account Alpha",
      onComplete: "baseline",
    },
  });
  api.preview.mockImplementation(async (id) => ({
    ...preview(id === mini ? 12 : 3, false),
    ...(id === mini
      ? {
          candidates: [
            { instanceId: alpha, accountKey: "different-account", reason: "selected" as const },
          ],
        }
      : {}),
  }));
  await userEvent.click(card.getByRole("button", { name: "Burn down account" }));
  await expect
    .element(card.getByText("Could not verify the same accounts on both environments"))
    .toBeVisible();
  expect(api.update).toHaveBeenCalledTimes(1);
});
