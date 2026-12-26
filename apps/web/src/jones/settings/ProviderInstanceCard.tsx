import { providerVersionState } from "@t3tools/client-runtime/provider-update";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  nextProviderEnvironmentWithFieldSecret,
  nextProviderEnvironmentWithFieldValue,
  providerEnvironmentWithoutNames,
} from "@t3tools/client-runtime/provider-environment-variables";
import {
  isProviderSwitchFixed,
  managedInstanceLocks,
  managedProviderEnableDenial,
  readCodexSetupMode,
  readProviderConfigText,
  signInKeyText,
  withProviderAccentColor,
  withProviderConfig,
  withProviderDisplayName,
  withProviderEnabled,
  withGenericProviderEnvironment,
  withProviderEnvironment,
} from "@t3tools/client-runtime/provider-instance-settings";
import { providerModelsForDisplay } from "@t3tools/client-runtime/provider-models";
import { deriveProviderSettingsFields } from "@t3tools/client-runtime/provider-settings-form";
import {
  getProviderInstanceSummary,
  getProviderStatusKey,
  getProviderVersionLabel,
  type ProviderStatusKey,
} from "@t3tools/client-runtime/provider-status";
import { usageAccessReadsSentence } from "@t3tools/client-runtime/state/usage-access";
import { Spinner } from "~/components/ui/spinner";

import {
  AlertTriangleIcon,
  CheckIcon,
  ArrowUpCircleIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  LayersIcon,
  Trash2Icon,
} from "lucide-react";
import { useState, type ReactElement, type ReactNode } from "react";
import { T, useGT, useMessages, Var } from "gt-react";
import type { AcpRegistryUrlAuthAction } from "@t3tools/contracts/acpRegistry";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  isProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type ProviderInstanceId,
  type ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveProviderInstanceEnabled } from "@t3tools/contracts/settings";

import {
  type CustomModelDefinition,
  readCustomModelEntries,
  toCustomModelSetting,
} from "@t3tools/shared/model";
import { cn } from "~/lib/utils";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useStableCallback } from "~/hooks/useStableCallback";
import { normalizeProviderAccentColor } from "~/providerInstances";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { DraftInput } from "~/components/ui/draft-input";
import type { SecretSource } from "~/components/settings/SecretSourceInput";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Switch } from "~/components/ui/switch";
import { ManagedControl, ManagedNotice } from "~/components/ManagedPolicy";
import { useManagedPolicy } from "~/state/managedPolicy";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";
import { ProviderSettingsForm } from "~/components/settings/ProviderSettingsForm";
import { ProviderModelsSection } from "~/components/settings/ProviderModelsSection";
import { ProviderInstanceIcon } from "~/components/chat/ProviderInstanceIcon";
import { ProviderAccentColorPicker } from "~/components/settings/ProviderAccentColorPicker";
import { RedactedSensitiveText } from "~/components/settings/RedactedSensitiveText";
import { PROVIDER_PRESENTATION } from "~/components/usage/usageProviders";
import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { AcpSessionManagementSection } from "~/components/settings/AcpSessionManagementSection";
import { FoldedSettingsSection } from "~/components/settings/FoldedSettingsSection";
import type { SignInKeyChoice } from "~/components/settings/ProviderAuthenticationSection";
import {
  ProviderEnvironmentSection,
  ProviderSignInKeyRow,
  readProviderEnvironmentVariable,
} from "~/components/settings/ProviderEnvironmentSection";
import type { ProviderMenuAction } from "~/components/settings/ProviderSetupSection";
import {
  type CustomModelSave,
  customModelsKey,
  pendingCustomModelSaves,
  settleCustomModelSave,
} from "~/components/settings/customModelSaves.logic";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

const PROVIDER_STATUS_STYLES = {
  disabled: { dot: "bg-muted-foreground/50" },
  error: { dot: "bg-destructive" },
  neutral: { dot: "bg-muted-foreground" },
  ready: { dot: "bg-success" },
  warning: { dot: "bg-warning" },
} as const satisfies Record<ProviderStatusKey, { readonly dot: string }>;

function ProviderStatusDiagnostic({
  detail,
  children,
}: {
  detail: string | null;
  children: ReactElement;
}) {
  if (!detail) return children;
  return <SharedTooltipTrigger render={children} label={detail} />;
}

/** Preserve explicit empty arrays/objects; clearing a custom list differs from selecting driver defaults. */
function nextConfigBlobWithValue(
  config: unknown,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    config !== null && typeof config === "object" ? { ...(config as Record<string, unknown>) } : {};
  base[key] = value;
  return base;
}

function ProviderAuthEmail(props: { readonly email: string | undefined }) {
  const gt = useGT();
  const email = props.email?.trim();
  if (!email) return null;

  return (
    <RedactedSensitiveText
      value={email}
      ariaLabel={gt`Toggle account email visibility`}
      revealTooltip={gt`Click to reveal email`}
      hideTooltip={gt`Click to hide email`}
      className="max-w-full truncate"
    />
  );
}

// The popover and the Status row both offer the same update action, so the
// label, busy state and progress line live in one place.
function ProviderVersionUpdateAction(props: {
  readonly label: string;
  readonly isUpdating: boolean;
  readonly progress: string | null;
  readonly problem: string | null;
  readonly stretch: boolean;
  readonly onRun: () => void;
}) {
  const { label, isUpdating, progress, problem, stretch, onRun } = props;
  const gt = useGT();
  return (
    <>
      <Button
        type="button"
        size="xs"
        variant="outline"
        className={cn(stretch ? "w-full" : "w-fit")}
        disabled={isUpdating}
        onClick={onRun}
      >
        {isUpdating ? <Spinner /> : <DownloadIcon />}
        {isUpdating ? gt`Updating` : label}
      </Button>
      {progress || problem ? (
        <p
          aria-live="polite"
          className={cn(
            "text-xs leading-snug [overflow-wrap:anywhere]",
            problem ? "text-warning" : "text-muted-foreground",
          )}
        >
          {progress ?? problem}
        </p>
      ) : null}
    </>
  );
}

function ProjectOverrideInheritance({
  projectEnabled,
  deviceEnabled,
}: {
  /** Null when the project's checkouts disagree. */
  readonly projectEnabled: boolean | null;
  readonly deviceEnabled: boolean;
}) {
  const gt = useGT();
  const layers = [
    {
      key: "project",
      label: gt({ context: "settings layer" })`Project`,
      enabled: projectEnabled,
      effective: true,
    },
    {
      key: "device",
      label: gt({ context: "settings layer" })`Device`,
      enabled: deviceEnabled,
      effective: false,
    },
  ];
  return (
    <Popover>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                size="icon-micro"
                variant="ghost-muted"
                aria-label={gt`Overridden for this project. Show where this value comes from`}
              />
            }
          />
        }
        label={
          <>
            <T>Overridden for this project</T>
          </>
        }
      >
        <LayersIcon className="size-3 text-primary" />
      </SharedTooltipTrigger>
      <PopoverPopup align="end" width="md" padding="none">
        <ol role="list" className="px-3 py-2.5 text-sm">
          {layers.map((layer) => (
            <li
              key={layer.key}
              className={cn(
                "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-2 py-1",
                layer.effective && "bg-foreground/[0.06]",
              )}
            >
              <span
                className={cn(
                  "min-w-0 truncate",
                  layer.effective ? "font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                {layer.label}
              </span>
              <span
                className={cn(
                  "flex items-center gap-1.5",
                  layer.effective ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {layer.enabled === null
                  ? gt({ context: "values differ across targets" })`Mixed`
                  : layer.enabled
                    ? gt({ context: "setting state" })`On`
                    : gt({ context: "setting state" })`Off`}
                {layer.effective ? (
                  <CheckIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
                ) : (
                  <span aria-hidden className="size-3.5 shrink-0" />
                )}
              </span>
            </li>
          ))}
        </ol>
      </PopoverPopup>
    </Popover>
  );
}

interface ProjectOverrideControl {
  readonly overridden: boolean;
  readonly mixed: boolean;
  readonly effectiveEnabled: boolean;
  readonly disabled: boolean;
  /** Why this environment cannot take a choice for the project. */
  readonly denial: string | undefined;
  readonly onChange: (next: boolean) => void;
  readonly onReset: () => void;
}

interface ProviderInstanceCardProps {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly driverOption: ProviderClientDefinition | undefined;
  readonly liveProvider: ServerProvider | undefined;
  readonly mode: "list" | "editor";
  readonly selected?: boolean | undefined;
  readonly onSelect?: (() => void) | undefined;
  readonly readOnly?: boolean | undefined;
  readonly canWriteSettings?: boolean;
  readonly onUpdate: (nextInstance: ProviderInstanceConfig) => Promise<boolean>;
  readonly onDelete?: (() => void) | undefined;
  readonly headerAction?: ReactNode | undefined;
  readonly setup?:
    | ReactNode
    | ((key: {
        readonly signInKey: SignInKeyChoice | undefined;
        readonly keyRow: ReactNode;
      }) => ReactNode);
  readonly programActions?: ReadonlyArray<ProviderMenuAction> | undefined;
  readonly runtime?: ReactNode;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
  readonly onHiddenModelsChange: (
    next: ReadonlyArray<string>,
    affectedModels: ReadonlyArray<string>,
  ) => void | Promise<boolean>;
  readonly onFavoriteModelsChange: (next: ReadonlyArray<string>) => void;
  readonly onToggleFavorite: (model: string) => void;
  readonly onModelOrderChange: (next: ReadonlyArray<string>) => void;
  /** Undefined where this session can't change the provider. */
  readonly onRunUpdate?: ((targetVersion: string | undefined) => void) | undefined;
  /** This client asked for an update whose answer is still out. */
  readonly isUpdateDispatching?: boolean | undefined;
  readonly onAcceptUrlAuth?: ((action: AcpRegistryUrlAuthAction) => void) | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly secretSources?: ReadonlyArray<SecretSource>;
  readonly projectOverride?: ProjectOverrideControl | undefined;
  readonly acpProjects?:
    | ReadonlyArray<{
        readonly id: ProjectId;
        readonly title: string;
        readonly workspaceRoot: string;
      }>
    | undefined;
}

const EMPTY_ACP_PROJECTS: NonNullable<ProviderInstanceCardProps["acpProjects"]> = [];
const NO_SECRET_SOURCES: ReadonlyArray<SecretSource> = [];
const NO_CUSTOM_MODELS: ReadonlyArray<CustomModelDefinition> = [];

/**
 * Every custom model save writes the whole list, so the next edit starts from the last list sent
 * until the config stream echoes it, which can land before or after the save's reply.
 */
function useCustomModelSaves(
  stored: ReadonlyArray<CustomModelDefinition>,
  save: (next: ReadonlyArray<CustomModelDefinition>) => Promise<boolean>,
) {
  const [saves, setSaves] = useState<ReadonlyArray<CustomModelSave>>([]);
  const storedKey = customModelsKey(stored);
  const [previousStoredKey, setPreviousStoredKey] = useState(storedKey);
  if (previousStoredKey !== storedKey) {
    setPreviousStoredKey(storedKey);
    // Unchanged contents can match a queued restore, so only a stream change can be an echo.
    setSaves((list) => pendingCustomModelSaves(list, storedKey));
  }
  const current = saves.at(-1)?.models ?? stored;
  const update = useStableCallback(async (next: ReadonlyArray<CustomModelDefinition>) => {
    const sent: CustomModelSave = { models: next, key: customModelsKey(next) };
    setSaves((list) => [...list, sent]);
    const saved = await save(next);
    setSaves((list) => settleCustomModelSave(list, sent, saved));
    return saved;
  });
  return [current, update] as const;
}

/** Unknown drivers stay read-only to preserve fork config. projectOverride switches affect only the
 * project, not instance.enabled. */
export function ProviderInstanceCard({
  instanceId,
  instance,
  driverOption,
  liveProvider,
  mode,
  selected = false,
  onSelect,
  readOnly = false,
  canWriteSettings = true,
  onUpdate,
  onDelete,
  headerAction,
  setup,
  programActions = [],
  runtime,
  hiddenModels,
  favoriteModels,
  modelOrder,
  onHiddenModelsChange,
  onFavoriteModelsChange,
  onToggleFavorite,
  onModelOrderChange,
  onRunUpdate,
  isUpdateDispatching = false,
  onAcceptUrlAuth,
  environmentId,
  acpProjects = EMPTY_ACP_PROJECTS,
  secretSources = NO_SECRET_SOURCES,
  projectOverride,
}: ProviderInstanceCardProps) {
  const gt = useGT();
  const m = useMessages();
  const switchedOn = projectOverride?.effectiveEnabled ?? resolveProviderInstanceEnabled(instance);
  // On in some of a project's checkouts still runs there, so its status shows.
  const enabled = switchedOn || projectOverride?.mixed === true;
  const effectiveProvider = liveProvider && { ...liveProvider, enabled };
  const compatibility = enabled ? liveProvider?.compatibilityAdvisory : undefined;
  const statusKey = enabled ? getProviderStatusKey(effectiveProvider) : "disabled";
  const statusStyle = PROVIDER_STATUS_STYLES[statusKey];
  const summary = getProviderInstanceSummary(liveProvider, enabled, m);
  const authEmail = liveProvider?.auth.email?.trim();
  const isAuthenticated = enabled && liveProvider?.auth.status === "authenticated";
  const authLabel = isAuthenticated && "account" in summary ? (summary.account ?? null) : null;
  const versionLabel = getProviderVersionLabel(liveProvider?.version);
  const {
    advisory: versionAdvisory,
    isReinstall,
    isUpdating,
    progress: updateProgress,
    problem: updateProblem,
    restartNotice,
    run: versionAction,
  } = providerVersionState(liveProvider, { enabled, dispatching: isUpdateDispatching }, m);
  const updateCommand = versionAdvisory?.updateCommand ?? null;
  const hasCompatibilityWarning =
    compatibility !== undefined &&
    compatibility.status !== "supported" &&
    compatibility.status !== "unknown";
  const VersionAdvisoryIcon =
    hasCompatibilityWarning || isReinstall ? AlertTriangleIcon : ArrowUpCircleIcon;
  const onRunVersionAction =
    readOnly || versionAction === null || onRunUpdate === undefined
      ? undefined
      : () => onRunUpdate(versionAction.targetVersion);
  const urlAuthAction = liveProvider?.auth.action;
  const displayName =
    instance.displayName?.trim() || driverOption?.label || String(instance.driver);
  const accentColor = normalizeProviderAccentColor(instance.accentColor);
  const managedPolicy = useManagedPolicy(environmentId);
  const instanceLocks = managedInstanceLocks(managedPolicy, instance.driver, m);
  const managedDriverReason = managedProviderEnableDenial(managedPolicy, instance.driver);
  const removalDenial =
    managedPolicy !== undefined &&
    isManagedSettingPath(managedPolicy, `providerInstances.${instanceId}`)
      ? gt`Managed by ${{ organization: managedPolicy.organization }}.`
      : undefined;
  const { copyToClipboard } = useCopyToClipboard<{ providerName: string }>({
    onCopy: ({ providerName }) => {
      toastManager.add({
        type: "success",
        title: gt`${{ provider: providerName }} update command copied`,
        description: gt`Run it in a terminal when you are ready to update.`,
      });
    },
    onError: (error, { providerName }) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy ${{ provider: providerName }} update command`,
          description: thrownErrorMessage(error, m) ?? error.message,
        }),
      );
    },
  });

  const driverKind: ProviderDriverKind | null = isProviderDriverKind(instance.driver)
    ? instance.driver
    : null;
  const storedCustomModels =
    instance.config !== null && typeof instance.config === "object"
      ? (instance.config as Record<string, unknown>).customModels
      : undefined;
  const [customModels, updateCustomModels] = useCustomModelSaves(
    instance.driver === "antigravity"
      ? NO_CUSTOM_MODELS
      : readCustomModelEntries(storedCustomModels),
    (next) => {
      const nextConfig = nextConfigBlobWithValue(
        instance.config,
        "customModels",
        next.map(toCustomModelSetting),
      );
      const { config: _omit, ...rest } = instance;
      return onUpdate({ ...rest, config: nextConfig } as ProviderInstanceConfig);
    },
  );
  const modelsForDisplay = providerModelsForDisplay(liveProvider?.models, customModels);
  const updateDisplayName = (value: string) => onUpdate(withProviderDisplayName(instance, value));

  const updateEnabled = (value: boolean) => {
    if (projectOverride) {
      projectOverride.onChange(value);
      return;
    }
    void onUpdate(withProviderEnabled(instance, value));
  };

  const readsUsage = Object.values(PROVIDER_PRESENTATION).some(
    (presentation) => presentation.driverKind === instance.driver,
  );
  const updateUsageAccess = (allowed: boolean) =>
    onUpdate({ ...instance, usageAccess: allowed ? "allowed" : "denied" });

  const updateAccentColor = (value: string) => onUpdate(withProviderAccentColor(instance, value));
  const updateConfig = (config: Record<string, unknown> | undefined) =>
    onUpdate(withProviderConfig(instance, config));
  const updateEnvironment = (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) =>
    onUpdate(withProviderEnvironment(instance, environment));
  const signInKey = driverOption?.signInKey && signInKeyText(driverOption.signInKey, m);
  const keyVariable =
    signInKey && readProviderEnvironmentVariable(instance.environment, signInKey.name);
  const [enteringKey, setEnteringKey] = useState(false);
  const environmentFieldNames = new Set(signInKey ? [signInKey.name] : []);
  const genericEnvironment = providerEnvironmentWithoutNames(
    instance.environment,
    environmentFieldNames,
  );
  const updateGenericEnvironment = (
    environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  ) => onUpdate(withGenericProviderEnvironment(instance, environmentFieldNames, environment));
  const setupContent =
    typeof setup === "function"
      ? setup({
          signInKey: signInKey && { ...signInKey, onUse: () => setEnteringKey(true) },
          keyRow:
            signInKey && (enteringKey || keyVariable) ? (
              <ProviderSignInKeyRow
                signInKey={signInKey}
                variable={keyVariable}
                managedReason={
                  instanceLocks?.wholeEnvironment ||
                  instanceLocks?.environmentNames.has(signInKey.name)
                    ? instanceLocks.reason
                    : undefined
                }
                readOnly={readOnly}
                secretSources={secretSources}
                environmentId={environmentId}
                onChange={(value) =>
                  updateEnvironment(
                    nextProviderEnvironmentWithFieldValue(instance.environment, signInKey, value),
                  )
                }
                onSecretChange={(secret) =>
                  updateEnvironment(
                    nextProviderEnvironmentWithFieldSecret(instance.environment, signInKey, secret),
                  )
                }
                onClose={() => {
                  setEnteringKey(false);
                  if (keyVariable === undefined) return;
                  return updateEnvironment(
                    providerEnvironmentWithoutNames(
                      instance.environment,
                      new Set([signInKey.name]),
                    ),
                  );
                }}
              />
            ) : undefined,
        })
      : setup;

  const titleIconNode = (
    <ProviderInstanceIcon
      driverKind={driverKind ?? instance.driver}
      displayName={displayName}
      accentColor={accentColor}
      acpRegistryAgentId={
        readProviderConfigText(instance.config, "source") === "local"
          ? undefined
          : (readProviderConfigText(instance.config, "agentId") ?? undefined)
      }
      acpRegistryIconUrl={
        readProviderConfigText(instance.config, "source") === "local"
          ? undefined
          : (readProviderConfigText(instance.config, "registryIconUrl") ?? undefined)
      }
      showBadge={Boolean(accentColor)}
      className="h-5 min-w-5"
      size="compact"
      iconClassName="size-4 text-foreground/80"
    />
  );

  const titleTailNode = headerAction ? (
    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">{headerAction}</span>
  ) : null;

  const versionCodeNode = versionLabel ? (
    <code className="text-xs text-muted-foreground">{versionLabel}</code>
  ) : null;

  const statusDotNode =
    statusKey === "warning" || statusKey === "error" ? (
      <span className={cn("size-1.5 shrink-0 rounded-full", statusStyle.dot)} aria-hidden />
    ) : null;
  const needsAttention = statusKey === "warning" || statusKey === "error";
  const statusDiagnostic = hasCompatibilityWarning && needsAttention ? summary.detail : null;
  const inlineStatusDetail = hasCompatibilityWarning
    ? compatibility?.status === "broken"
      ? gt`Incompatible`
      : compatibility?.status === "unsupported"
        ? gt`Unsupported`
        : gt`Limited support`
    : summary.detail;
  const editorStatusNode =
    isAuthenticated && authEmail ? (
      <>
        {needsAttention ? statusDotNode : null}
        <span className="min-w-0 max-w-full">
          <T>
            Authenticated as{" "}
            <Var>
              <ProviderAuthEmail email={authEmail} />
            </Var>
          </T>
        </span>
        {authLabel ? <span>· {authLabel}</span> : null}
        {inlineStatusDetail ? (
          <span className="min-w-0 [overflow-wrap:anywhere]">· {inlineStatusDetail}</span>
        ) : null}
      </>
    ) : (
      <>
        {statusDotNode}
        <span>{summary.headline}</span>
        {inlineStatusDetail ? (
          <span className="min-w-0 [overflow-wrap:anywhere]">· {inlineStatusDetail}</span>
        ) : null}
      </>
    );
  const versionAdvisoryNode = versionAdvisory ? (
    <Popover>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                type="button"
                size={mode === "list" ? "icon-micro" : "icon-xs"}
                variant="ghost-muted"
                className={mode === "list" ? "pointer-events-auto relative shrink-0" : undefined}
                aria-label={gt`${{ status: updateProgress ? gt`Updating` : versionAdvisory.title }}, view details`}
              >
                {updateProgress ? (
                  <Spinner tone="muted" {...(mode === "list" ? { size: "sm" as const } : {})} />
                ) : (
                  <VersionAdvisoryIcon
                    className={cn(
                      mode === "list" && "size-3.5",
                      (hasCompatibilityWarning || isReinstall) && "text-warning",
                    )}
                  />
                )}
              </Button>
            }
          />
        }
        label={updateProgress ? gt`Updating` : versionAdvisory.title}
      />
      <PopoverPopup side="bottom" align="end" width="md" aria-label={versionAdvisory.title}>
        <div className="grid min-w-0 gap-3">
          <div className="grid gap-0.5">
            <p className="text-sm font-semibold leading-tight text-foreground">
              {versionAdvisory.title}
            </p>
            <p
              className={cn(
                "text-xs leading-snug [overflow-wrap:anywhere]",
                versionAdvisory.emphasis === "strong" ? "text-warning" : "text-muted-foreground",
              )}
            >
              {versionAdvisory.detail}
            </p>
          </div>
          {onRunVersionAction ? (
            <ProviderVersionUpdateAction
              label={versionAction?.label ?? ""}
              isUpdating={isUpdating}
              progress={updateProgress}
              problem={updateProblem}
              stretch
              onRun={onRunVersionAction}
            />
          ) : null}
          {onRunVersionAction && updateCommand ? (
            <div className="flex items-center gap-2 text-3xs font-medium uppercase tracking-wider text-muted-foreground">
              <span aria-hidden className="h-px flex-1 bg-border" />
              <T>or, update manually using</T>
              <span aria-hidden className="h-px flex-1 bg-border" />
            </div>
          ) : null}
          {updateCommand ? (
            <div className="flex min-w-0 items-center gap-1 rounded-md border border-border/70 bg-muted/40 py-0.5 pr-0.5 pl-2">
              <code className="min-w-0 flex-1 truncate font-mono text-2xs text-foreground">
                {updateCommand}
              </code>
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    className="shrink-0"
                    onClick={() => copyToClipboard(updateCommand, { providerName: displayName })}
                    aria-label={gt`Copy update command`}
                  >
                    <CopyIcon className="size-3" />
                  </Button>
                }
                label={
                  <>
                    <T>Copy command</T>
                  </>
                }
              />
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  ) : null;

  if (mode === "list") {
    return (
      <div
        data-slot="settings-row"
        className={cn(
          "group relative flex min-h-18 items-center gap-3 px-3 py-3 transition-colors sm:px-4",
          selected
            ? "bg-foreground/[0.06] forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
            : "hover:bg-muted/25",
        )}
      >
        <div
          className={cn(
            "pointer-events-none flex min-w-0 flex-1 items-start gap-3 rounded-md text-left transition-opacity",
            !enabled && !selected && "opacity-60 group-hover:opacity-100",
          )}
        >
          <button
            type="button"
            className="pointer-events-auto absolute inset-0 cursor-pointer rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={onSelect}
            aria-label={gt`Select ${{ provider: displayName }}`}
            aria-pressed={selected}
          />
          {titleIconNode}
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2">
              <span dir="auto" className="truncate text-sm font-medium text-foreground">
                {displayName}
              </span>
              {versionLabel ? (
                <code className="max-w-24 shrink-0 truncate text-xs text-muted-foreground">
                  {versionLabel}
                </code>
              ) : null}
              {versionAdvisoryNode}
            </span>
            <span className="mt-0.5 flex items-start gap-1.5 text-xs leading-normal text-muted-foreground/80">
              {statusDotNode && !updateProgress ? (
                <span className="flex h-[1.45em] shrink-0 items-center">{statusDotNode}</span>
              ) : null}
              <ProviderStatusDiagnostic detail={statusDiagnostic}>
                <span
                  tabIndex={statusDiagnostic ? 0 : undefined}
                  aria-live="polite"
                  className="pointer-events-auto line-clamp-2 [overflow-wrap:anywhere]"
                >
                  {updateProgress ? (
                    gt`Updating · ${{ progress: updateProgress }}`
                  ) : (
                    <>
                      {summary.headline}
                      {needsAttention && inlineStatusDetail ? ` · ${inlineStatusDetail}` : null}
                    </>
                  )}
                </span>
              </ProviderStatusDiagnostic>
            </span>
          </span>
        </div>
        <span className="pointer-events-none relative flex h-5 shrink-0 items-center gap-1 *:pointer-events-auto">
          {projectOverride?.overridden ? (
            <span className="flex items-center">
              <ProjectOverrideInheritance
                projectEnabled={projectOverride.mixed ? null : projectOverride.effectiveEnabled}
                deviceEnabled={resolveProviderInstanceEnabled(instance)}
              />
              <SettingResetButton
                ariaLabel={gt`Reset ${{ provider: displayName }} enablement to default`}
                tooltip={gt`Reset to the device setting`}
                disabled={projectOverride.disabled}
                onClick={projectOverride.onReset}
              />
            </span>
          ) : null}
          {/* The policy refuses switching it on; switching it off stays the user's call. */}
          <ManagedControl
            reason={projectOverride?.denial ?? (enabled ? undefined : managedDriverReason)}
          >
            <Switch
              checked={switchedOn}
              mixed={projectOverride?.mixed === true}
              disabled={
                isProviderSwitchFixed(instance.driver) ||
                (projectOverride ? projectOverride.disabled : readOnly)
              }
              onCheckedChange={(checked) =>
                updateEnabled(checked && managedDriverReason === undefined)
              }
              aria-label={gt`Enable ${{ provider: displayName }}`}
            />
          </ManagedControl>
        </span>
      </div>
    );
  }

  const editorHeaderAction = (
    <div className="flex shrink-0 items-center gap-1.5">
      {driverOption?.badgeLabel ? (
        <Badge variant="warning" size="sm" className="shrink-0">
          {driverOption.badgeLabel}
        </Badge>
      ) : null}
      {versionCodeNode}
      {versionAdvisoryNode}
      <span
        inert={readOnly}
        aria-disabled={readOnly || undefined}
        // Empty, it would still add a flex gap and pull the version off the column edge.
        className={cn("inline-flex items-center gap-1 empty:hidden", readOnly && "opacity-50")}
      >
        {titleTailNode}
        {onDelete ? (
          <ManagedControl reason={removalDenial}>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-destructive"
              disabled={readOnly || removalDenial !== undefined}
              onClick={onDelete}
              aria-label={gt`Delete instance ${{ instanceId }}`}
            >
              <Trash2Icon />
            </Button>
          </ManagedControl>
        ) : null}
      </span>
    </div>
  );

  // Provider status gets its own row instead of hanging under the name field.
  const statusContent = (
    <>
      <ProviderStatusDiagnostic detail={statusDiagnostic}>
        <div
          tabIndex={statusDiagnostic ? 0 : undefined}
          className="flex min-w-0 flex-wrap items-baseline gap-x-1.5"
        >
          {editorStatusNode}
        </div>
      </ProviderStatusDiagnostic>
      {restartNotice ? (
        <p aria-live="polite" className="text-xs leading-snug [overflow-wrap:anywhere]">
          {restartNotice}
        </p>
      ) : null}
      {versionAdvisory && onRunVersionAction ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <ProviderVersionUpdateAction
            label={versionAction?.label ?? ""}
            isUpdating={isUpdating}
            progress={updateProgress}
            problem={updateProblem}
            stretch={false}
            onRun={onRunVersionAction}
          />
        </div>
      ) : null}
      {urlAuthAction && onAcceptUrlAuth ? (
        <div className="grid max-w-xl gap-1.5 pt-1 text-xs">
          <p>{urlAuthAction.message}</p>
          <code className="break-all text-2xs">{urlAuthAction.url}</code>
          <Button
            render={
              <a
                href={urlAuthAction.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => onAcceptUrlAuth(urlAuthAction)}
              />
            }
            size="xs"
            variant="outline"
            className="w-fit"
            disabled={readOnly}
          >
            <ExternalLinkIcon />
            <T>Continue authentication</T>
          </Button>
        </div>
      ) : null}
    </>
  );

  const runtimeFields = driverOption ? (
    <ProviderSettingsForm
      definition={driverOption}
      value={instance.config}
      idPrefix={`provider-instance-${instanceId}`}
      onChange={updateConfig}
      managed={instanceLocks && { keys: instanceLocks.configKeys, reason: instanceLocks.reason }}
      environmentId={environmentId}
    />
  ) : (
    <SettingsRow
      title={gt`Driver`}
      description={
        (instance.driver === "grok" ? liveProvider?.unavailableReason : undefined) ?? (
          <span>
            <T>
              This instance uses{" "}
              <code className="text-foreground">
                <Var>{String(instance.driver)}</Var>
              </code>
              , which is not available in this build. Its configuration is preserved.
            </T>
          </span>
        )
      }
    />
  );

  return (
    <>
      <SettingsSection title={displayName} icon={titleIconNode} headerAction={editorHeaderAction}>
        <SettingsRow title={gt`Status`} status={statusContent} />
        <SettingsRow
          title={gt`Display name`}
          control={
            <div
              inert={readOnly}
              aria-disabled={readOnly || undefined}
              className={cn(
                "flex w-full min-w-0 items-center justify-end gap-2 @min-[32rem]/settings-row:w-auto",
                readOnly && "opacity-50 select-none",
              )}
            >
              <ProviderAccentColorPicker
                layout="inline"
                displayName={displayName}
                value={accentColor}
                onCommit={updateAccentColor}
              />
              <DraftInput
                id={`provider-instance-${instanceId}-display-name`}
                aria-label={gt`Display name`}
                size="sm"
                className="min-w-0 flex-1 @min-[32rem]/settings-row:w-56"
                value={instance.displayName ?? ""}
                onCommit={updateDisplayName}
                placeholder={driverOption?.label ?? gt`Instance label`}
                spellCheck={false}
              />
            </div>
          }
        />
        {readsUsage ? (
          <SettingsRow
            title={gt`Usage access`}
            description={usageAccessReadsSentence(instance.driver, m)}
            control={
              <Switch
                checked={instance.usageAccess === "allowed"}
                disabled={readOnly}
                onCheckedChange={(checked) => void updateUsageAccess(Boolean(checked))}
                aria-label={gt`Usage access for ${{ provider: displayName }}`}
              />
            }
          />
        ) : null}
      </SettingsSection>

      {setupContent || (!readOnly && programActions.length > 0) ? (
        <SettingsSection title={gt`Setup`}>
          {setupContent}
          {!readOnly && programActions.length > 0 ? (
            <SettingsRow
              title={gt`Installation`}
              control={
                <div className="flex flex-wrap items-center gap-2">
                  {programActions.map(({ label, destructive, disabled, run }) => (
                    <Button
                      key={label}
                      type="button"
                      size="xs"
                      variant={destructive ? "destructive-outline" : "outline"}
                      disabled={disabled}
                      onClick={run}
                    >
                      {label}
                    </Button>
                  ))}
                </div>
              }
            />
          ) : null}
        </SettingsSection>
      ) : null}

      {instance.driver === "codex" && readCodexSetupMode(instance.config) === "managed" ? (
        <div
          inert={readOnly}
          aria-disabled={readOnly || undefined}
          className={readOnly ? "opacity-50 select-none" : undefined}
        >
          <FoldedSettingsSection
            key={instanceId}
            id={`provider-instance-${instanceId}-runtime`}
            title={gt`Runtime`}
            headerPlacement="outside"
          >
            {runtime ?? runtimeFields}
          </FoldedSettingsSection>
        </div>
      ) : !driverOption || deriveProviderSettingsFields(driverOption, undefined, m).length > 0 ? (
        <SettingsSection
          title={gt`Runtime`}
          inert={readOnly}
          aria-disabled={readOnly || undefined}
          className={readOnly ? "opacity-50 select-none" : undefined}
        >
          {runtimeFields}
        </SettingsSection>
      ) : null}

      <SettingsSection
        title={gt`Environment`}
        inert={readOnly || instanceLocks?.wholeEnvironment}
        aria-disabled={readOnly || instanceLocks?.wholeEnvironment || undefined}
        className={readOnly ? "opacity-50 select-none" : undefined}
      >
        {instanceLocks?.wholeEnvironment ? (
          <ManagedNotice>{instanceLocks.reason}</ManagedNotice>
        ) : null}
        <div className={instanceLocks?.wholeEnvironment ? "opacity-50" : undefined}>
          <ProviderEnvironmentSection
            environment={genericEnvironment}
            onChange={updateGenericEnvironment}
            secretSources={secretSources}
            environmentId={environmentId}
            managed={
              instanceLocks && {
                names: instanceLocks.environmentNames,
                reason: instanceLocks.reason,
              }
            }
          />
        </div>
      </SettingsSection>
      {environmentId !== undefined && liveProvider?.driver === "acpRegistry" ? (
        <AcpSessionManagementSection
          environmentId={environmentId}
          instanceId={instanceId}
          provider={liveProvider}
          projects={acpProjects}
          readOnly={readOnly}
        />
      ) : null}

      {driverOption !== undefined ? (
        <SettingsSection title={gt`Models`}>
          <div className="px-3 py-3 sm:px-4">
            <p className="mb-3 text-xs text-muted-foreground">
              <T>
                Model preferences and custom models are saved on the selected environment and shared
                across connected devices.
              </T>
            </p>
            <ProviderModelsSection
              canManageCustomModels={!readOnly}
              canWritePreferences={canWriteSettings}
              instanceId={instanceId}
              driverKind={driverKind}
              models={modelsForDisplay}
              customModels={customModels}
              hiddenModels={hiddenModels}
              favoriteModels={favoriteModels}
              modelOrder={modelOrder}
              onChange={updateCustomModels}
              onHiddenModelsChange={onHiddenModelsChange}
              onFavoriteModelsChange={onFavoriteModelsChange}
              onToggleFavorite={onToggleFavorite}
              onModelOrderChange={onModelOrderChange}
            />
          </div>
        </SettingsSection>
      ) : null}
    </>
  );
}
