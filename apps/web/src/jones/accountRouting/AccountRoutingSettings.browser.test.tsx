/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";

import { RegistryProvider } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { AuthProvidersManageScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  AccountRoutingControlError,
  type AutoRoutingFamily,
} from "@t3tools/contracts/jones/accountRouting";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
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
import { useEnvironmentScope, readEnvironmentScope } from "../../state/session";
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
  useEnvironmentScope: vi.fn(),
  readEnvironmentScope: vi.fn(),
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
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  vi.mocked(readEnvironmentScope).mockReturnValue(true);
  await page.viewport(1000, 900);
  const environments = [
    environment(laptop, "Laptop"),
    environment(mini, "Mac mini"),
    environment(vps, "VPS", false),
  ];
  vi.mocked(useEnvironments).mockReturnValue({
    environments,
    isReady: true,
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

it("applies the preset with the displayed revision and defaults to the current environment", async () => {
  await setup();
  await using _screen = await openSettings();
  const card = CodexSection();
  await expect
    .element(card.getByRole("button", { name: "Apply to Current environment · Laptop" }))
    .toBeEnabled();
  await userEvent.click(card.getByRole("button", { name: "Account Alpha" }));
  await userEvent.selectOptions(card.getByLabelText("Expires"), "six-hours");
  await userEvent.selectOptions(card.getByLabelText("When drained"), "hold");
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
  await userEvent.selectOptions(second.getByLabelText("Strategy"), "balanced");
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
  await userEvent.selectOptions(card.getByLabelText("Agent pins"), "reroute_during_rules");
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

const claudeCard = () => page.getByRole("region", { name: /Claude.*account routing/ });
const billingPreview = (revision: number): RoutingPreview => ({
  ...preview(revision, false),
  selectedInstanceId: null,
  eligible: false,
  reason: "noAllowance",
  candidates: [],
  billingSafety: [
    {
      instanceId: claude,
      accountKey: "digest",
      status: "unknown",
      attestationAllowed: true,
      paidOnVeto: false,
    },
    {
      instanceId: ProviderInstanceId.make("native"),
      accountKey: "other",
      status: "verified_off",
      attestationAllowed: false,
      paidOnVeto: false,
    },
    {
      instanceId: ProviderInstanceId.make("vetoed"),
      accountKey: "veto",
      status: "unknown",
      attestationAllowed: true,
      paidOnVeto: true,
    },
  ],
});
const attested = (expiresAt: string): RoutingStatus => ({
  ...balanced("claudeAgent", 4),
  policy: {
    ...active(4).policy!,
    family: ProviderDriverKind.make("claudeAgent"),
    rules: [],
    billingSafetyAttestations: [
      { accountKey: "digest", issuedAt: checkedAt, expiresAt, paidSafety: "owner_attested_off" },
    ],
  },
});

it("attests with the displayed context and revokes even after the account leaves preview", async () => {
  await setup();
  let current = balanced("claudeAgent", 3);
  api.get.mockImplementation(async (_id, family) =>
    family === "claudeAgent" ? current : balanced(family, 3),
  );
  api.preview.mockImplementation(async () => billingPreview(current.revision));
  api.update.mockImplementation(async (_id, input) => {
    current =
      input.action.type === "attest"
        ? attested(input.action.expiresAt)
        : balanced("claudeAgent", 5);
    return current;
  });
  await using _screen = await openSettings(allProviders);
  const card = claudeCard();
  await userEvent.click(card.getByRole("button", { name: "Run preview" }));
  await expect
    .element(card.getByText(/Claude Extra · Unverified · attestation required/))
    .toBeVisible();
  await expect.element(card.getByText(/native · Verified off/)).toBeVisible();
  await expect.element(card.getByText(/vetoed · Paid extra usage on/)).toBeVisible();
  await userEvent.selectOptions(card.getByLabelText("Attestation duration"), "1");
  using _clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2030-03-10T12:00:00Z"));
  await userEvent.click(card.getByRole("button", { name: "Attest extra usage off" }));
  await expect.element(card.getByText(/Claude Extra · Attested off/)).toBeVisible();
  await expect.element(card.getByText(/Attestation expires/)).toBeVisible();
  expect(api.update).toHaveBeenCalledExactlyOnceWith(laptop, {
    family: "claudeAgent",
    expectedRevision: 3,
    context: { projectId, model, runtimeMode: settings.defaultRuntimeMode },
    action: { type: "attest", accountKey: "digest", expiresAt: expect.any(String) },
  });
  expect(current.policy!.billingSafetyAttestations![0]!.expiresAt).toBe("2030-03-11T12:00:00.000Z");
  api.preview.mockResolvedValueOnce({ ...billingPreview(4), billingSafety: [] });
  await userEvent.click(card.getByRole("button", { name: "Refresh preview" }));
  await expect.element(card.getByText("Saved account digest")).toBeVisible();
  await userEvent.click(card.getByRole("button", { name: "Revoke attestation" }));
  await expect.element(card.getByText("Applied · revision 5")).toBeVisible();
  expect(api.update).toHaveBeenLastCalledWith(laptop, {
    family: "claudeAgent",
    expectedRevision: 4,
    action: { type: "revokeAttestation", accountKey: "digest" },
  });
  await expect.element(card.getByText(/Claude Extra · Unverified/)).toBeVisible();
});

it("shows what Claude reported without asking for an attestation", async () => {
  await setup();
  api.get.mockImplementation(async (_id, family) =>
    family === "claudeAgent" ? attested("2099-01-01T00:00:00Z") : balanced(family, 3),
  );
  const row = (
    instanceId: string,
    decision: NonNullable<NonNullable<RoutingPreview["billingSafety"]>[number]["decision"]>,
  ) => ({
    instanceId: ProviderInstanceId.make(instanceId),
    accountKey: decision === "reported_off" ? "digest" : decision,
    status:
      decision === "on"
        ? ("on" as const)
        : decision === "reported_off" || decision === "verified_off"
          ? ("verified_off" as const)
          : ("unknown" as const),
    attestationAllowed: false,
    paidOnVeto: decision === "on",
    decision,
  });
  api.preview.mockResolvedValue({
    ...billingPreview(4),
    billingSafety: [
      row("native", "verified_off"),
      row("learned", "reported_off"),
      row("fresh", "unreported"),
      row("capped", "reported_limited"),
      row("failed", "unknown"),
      row("paid", "on"),
    ],
  });
  await using _screen = await openSettings(allProviders);
  const card = claudeCard();
  await userEvent.click(card.getByRole("button", { name: "Run preview" }));
  await expect.element(card.getByText("learned · Off, reported by Claude")).toBeVisible();
  await expect.element(card.getByText("native · Verified off")).toBeVisible();
  await expect
    .element(card.getByText("fresh · Not reported yet · Claude Auto can use it"))
    .toBeVisible();
  await expect
    .element(card.getByText("capped · On, but out of credits or at its limit, reported by Claude"))
    .toBeVisible();
  await expect.element(card.getByText("failed · Could not check")).toBeVisible();
  await expect.element(card.getByText("paid · Paid extra usage on")).toBeVisible();
  await expect.element(card.getByText("Saved attestation is no longer used")).toBeVisible();
  await expect.element(card.getByRole("button", { name: "Revoke attestation" })).toBeVisible();
  expect(card.getByRole("button", { name: "Attest extra usage off" }).elements()).toHaveLength(0);
  expect(card.getByLabelText("Attestation duration").elements()).toHaveLength(0);
});

it.each([AuthSettingsWriteScope, AuthProvidersManageScope])(
  "keeps billing actions read-only without %s",
  async (missing) => {
    await setup();
    vi.mocked(useEnvironmentScope).mockImplementation((_id, scope) => scope !== missing);
    api.get.mockImplementation(async (_id, family) =>
      family === "claudeAgent" ? attested("2099-01-01T00:00:00Z") : balanced(family, 3),
    );
    api.preview.mockResolvedValue({
      ...billingPreview(4),
      billingSafety: billingPreview(4).billingSafety!.map((row) => ({
        ...row,
        accountKey: "new-" + row.accountKey,
      })),
    });
    await using _screen = await openSettings(allProviders);
    const card = claudeCard();
    await userEvent.click(card.getByRole("button", { name: "Run preview" }));
    await expect.element(card.getByText(/Claude Extra · Unverified/)).toBeVisible();
    await expect.element(card.getByText("Saved account digest")).toBeVisible();
    expect(
      card.getByRole("button", { name: /Attest extra usage off|Revoke attestation/ }).elements(),
    ).toHaveLength(0);
  },
);

it("refreshes both reads on a billing conflict without replaying the action", async () => {
  await setup();
  let revision = 3;
  api.get.mockImplementation(async (_id, family) => balanced(family, revision));
  api.preview.mockImplementation(async () => billingPreview(revision));
  api.update.mockImplementationOnce(async () => {
    revision = 4;
    throw new AccountRoutingControlError({
      code: "revision_conflict",
      actualRevision: 4,
      message: "Changed",
    });
  });
  await using _screen = await openSettings(allProviders);
  const card = claudeCard();
  await userEvent.click(card.getByRole("button", { name: "Run preview" }));
  await userEvent.click(card.getByRole("button", { name: "Attest extra usage off" }));
  await expect.element(card.getByText("Epoch #4")).toBeVisible();
  await expect.element(card.getByText(/Review the refreshed policy and retry/)).toBeVisible();
  expect(api.preview).toHaveBeenCalledTimes(2);
  expect(api.update).toHaveBeenCalledTimes(1);
});
