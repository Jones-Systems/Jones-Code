import {
  HOST_ADMISSION_MAX_BATCH_CAP,
  HOST_ADMISSION_MAX_COOLDOWN_MS,
  HOST_ADMISSION_MAX_SWAP_THRESHOLD_MIB_PER_SEC,
  HOST_ADMISSION_MIN_BATCH_CAP,
  HOST_ADMISSION_MIN_COOLDOWN_MS,
  HOST_ADMISSION_MIN_SWAP_THRESHOLD_MIB_PER_SEC,
  type EnvironmentId,
  type HostStartAdmissionCustomConfig,
  type HostStartAdmissionMode,
  type HostStartAdmissionSnapshot,
} from "@t3tools/contracts";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg, T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { useSettingsScope } from "~/components/settings/SettingsScopeContext";
import { SettingsBleedList, SettingsErrorText, SettingsItemRow } from "./settingsKit";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

const MODE_LABELS: Record<HostStartAdmissionMode, string> = {
  standard: msg("Standard"),
  fast: msg("Fast"),
  custom: msg("Custom"),
};

const hostStartAdmissionSnapshotsAtom = environmentAtomList(
  "web-host-start-admission-snapshots",
  (environmentId) => serverEnvironment.hostStartAdmission({ environmentId, input: {} }),
);

const hostStartAdmissionPermissionsAtom = environmentAtomList(
  "web-host-start-admission-permissions",
  serverEnvironment.setHostStartAdmissionMode.permissionAtom,
);

function formatCooldown(cooldownMs: number, gt: ReturnType<typeof useGT>): string {
  if (cooldownMs === 0) return gt`no cooldown`;
  if (cooldownMs % 1000 === 0) {
    return gt`${{ seconds: cooldownMs / 1000 }}s cooldown`;
  }
  return gt`${{ ms: cooldownMs }}ms cooldown`;
}

function describeSnapshot(
  snapshot: HostStartAdmissionSnapshot,
  gt: ReturnType<typeof useGT>,
  m: ReturnType<typeof useMessages>,
): string {
  const mode = snapshot.mode ?? "standard";
  const parts = [
    m(MODE_LABELS[mode]),
    gt`${{ batchCap: snapshot.batchCap }}/batch`,
    formatCooldown(snapshot.cooldownMs, gt),
  ];
  if (snapshot.activeStarts !== undefined && snapshot.activeStarts > 0) {
    parts.push(gt`${{ count: snapshot.activeStarts }} starting`);
  }
  if (snapshot.queueDepth > 0) {
    parts.push(gt`${{ count: snapshot.queueDepth }} queued`);
  }
  if (snapshot.state === "held" && snapshot.holdReason !== null) {
    parts.push(gt`held (${{ reason: snapshot.holdReason }})`);
  }
  return parts.join(" · ");
}

interface CustomDraft {
  readonly batchCap: string;
  readonly cooldownMs: string;
  readonly swapHoldEnabled: boolean;
  readonly swapThresholdMiBPerSec: string;
}

function initialDraft(snapshot: HostStartAdmissionSnapshot): CustomDraft {
  return {
    batchCap: String(snapshot.custom?.batchCap ?? snapshot.batchCap),
    cooldownMs: String(snapshot.custom?.cooldownMs ?? snapshot.cooldownMs),
    swapHoldEnabled: snapshot.custom?.swapHoldEnabled ?? snapshot.swapHoldEnabled,
    swapThresholdMiBPerSec: String(
      snapshot.custom?.swapThresholdMiBPerSec ?? snapshot.swapThresholdMiBPerSec ?? 150,
    ),
  };
}

function EnvironmentAdmissionRow({
  environmentId,
  label,
  snapshot,
  allowed,
  showLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly snapshot: HostStartAdmissionSnapshot;
  readonly allowed: boolean;
  readonly showLabel: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const refreshSnapshot = useAtomRefresh(
    serverEnvironment.hostStartAdmission({ environmentId, input: {} }),
  );
  const setMode = useAtomCommand(serverEnvironment.setHostStartAdmissionMode);
  const currentMode: HostStartAdmissionMode = snapshot.mode ?? "standard";
  const [editingCustom, setEditingCustom] = useState(currentMode === "custom");
  const [draft, setDraft] = useState<CustomDraft>(() => initialDraft(snapshot));
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const fieldId = useId();

  const applyMode = async (
    mode: HostStartAdmissionMode,
    custom?: HostStartAdmissionCustomConfig,
  ) => {
    setSaving(true);
    setErrorMessage(null);
    try {
      const result = await setMode({
        environmentId,
        input: custom === undefined ? { mode } : { mode, custom },
      });
      if (result._tag !== "Success") {
        const squashed = squashAtomCommandFailure(result);
        setErrorMessage(
          squashed instanceof Error
            ? squashed.message
            : typeof squashed === "string" && squashed.length > 0
              ? squashed
              : gt`Failed to update thread spawn mode.`,
        );
      } else {
        refreshSnapshot();
        setEditingCustom(mode === "custom");
      }
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : gt`Failed to update thread spawn mode.`,
      );
    }
    setSaving(false);
  };

  const handleModeChange = (nextMode: HostStartAdmissionMode) => {
    if (nextMode === "custom") {
      setDraft(initialDraft(snapshot));
      setEditingCustom(true);
      setErrorMessage(null);
      return;
    }
    void applyMode(nextMode);
  };

  const handleApplyCustom = () => {
    const batchCap = Number.parseInt(draft.batchCap.trim(), 10);
    const cooldownMs = Number.parseInt(draft.cooldownMs.trim(), 10);
    if (
      !Number.isSafeInteger(batchCap) ||
      batchCap < HOST_ADMISSION_MIN_BATCH_CAP ||
      batchCap > HOST_ADMISSION_MAX_BATCH_CAP
    ) {
      setErrorMessage(
        gt`Batch cap must be an integer between ${{ min: HOST_ADMISSION_MIN_BATCH_CAP }} and ${{ max: HOST_ADMISSION_MAX_BATCH_CAP }}.`,
      );
      return;
    }
    if (
      !Number.isSafeInteger(cooldownMs) ||
      cooldownMs < HOST_ADMISSION_MIN_COOLDOWN_MS ||
      cooldownMs > HOST_ADMISSION_MAX_COOLDOWN_MS
    ) {
      setErrorMessage(
        gt`Cooldown must be an integer between ${{ min: HOST_ADMISSION_MIN_COOLDOWN_MS }} and ${{ max: HOST_ADMISSION_MAX_COOLDOWN_MS }} ms.`,
      );
      return;
    }
    const custom: HostStartAdmissionCustomConfig = {
      batchCap,
      cooldownMs,
      ...(snapshot.profile !== "linux" ? { swapHoldEnabled: draft.swapHoldEnabled } : {}),
    };
    if (snapshot.profile !== "linux" && draft.swapHoldEnabled) {
      const swapThreshold = Number.parseFloat(draft.swapThresholdMiBPerSec.trim());
      if (
        !Number.isFinite(swapThreshold) ||
        swapThreshold < HOST_ADMISSION_MIN_SWAP_THRESHOLD_MIB_PER_SEC ||
        swapThreshold > HOST_ADMISSION_MAX_SWAP_THRESHOLD_MIB_PER_SEC
      ) {
        setErrorMessage(
          gt`Swap threshold must be between ${{ min: HOST_ADMISSION_MIN_SWAP_THRESHOLD_MIB_PER_SEC }} and ${{ max: HOST_ADMISSION_MAX_SWAP_THRESHOLD_MIB_PER_SEC }} MiB/s.`,
        );
        return;
      }
      void applyMode("custom", { ...custom, swapThresholdMiBPerSec: swapThreshold });
      return;
    }
    void applyMode("custom", custom);
  };

  const selectedMode: HostStartAdmissionMode = editingCustom ? "custom" : currentMode;
  const standardSummary =
    snapshot.defaultBatchCap !== undefined && snapshot.defaultCooldownMs !== undefined
      ? gt`Standard: ${{ batchCap: snapshot.defaultBatchCap }}/batch, ${{ cooldown: formatCooldown(snapshot.defaultCooldownMs, gt) }}`
      : null;
  const fastSummary =
    snapshot.fastBatchCap !== undefined && snapshot.fastCooldownMs !== undefined
      ? gt`Fast: ${{ batchCap: snapshot.fastBatchCap }}/batch, ${{ cooldown: formatCooldown(snapshot.fastCooldownMs, gt) }}`
      : null;
  const presetHint = [standardSummary, fastSummary].filter(Boolean).join(" · ");

  return (
    <SettingsRow
      serverScoped
      title={showLabel ? label : gt`Spawn admission mode`}
      description={
        presetHint
          ? gt`${{ presetHint }}. Changes take effect immediately; servers always boot in Standard mode.`
          : gt`Changes take effect immediately without restarting; servers always boot in Standard mode.`
      }
      status={
        <>
          {describeSnapshot(snapshot, gt, m)}
          <SettingsErrorText className="pt-0.5">{errorMessage}</SettingsErrorText>
        </>
      }
      control={
        <div className="w-32">
          <Select<HostStartAdmissionMode>
            value={selectedMode}
            onValueChange={(value) => {
              if (value !== null) handleModeChange(value);
            }}
            disabled={!allowed || saving}
          >
            <SelectTrigger size="sm" aria-label={gt`Thread spawn mode for ${{ label }}`}>
              <SelectValue>{m(MODE_LABELS[selectedMode])}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="standard">{m(MODE_LABELS.standard)}</SelectItem>
              <SelectItem value="fast">{m(MODE_LABELS.fast)}</SelectItem>
              <SelectItem value="custom">{m(MODE_LABELS.custom)}</SelectItem>
            </SelectPopup>
          </Select>
        </div>
      }
    >
      {editingCustom ? (
        <SettingsBleedList>
          <SettingsItemRow
            title={
              <label htmlFor={`${fieldId}-batch`}>
                {gt`Batch cap (${{ min: HOST_ADMISSION_MIN_BATCH_CAP }}–${{ max: HOST_ADMISSION_MAX_BATCH_CAP }})`}
              </label>
            }
            control={
              <div className="w-24">
                <Input
                  id={`${fieldId}-batch`}
                  size="sm"
                  type="number"
                  min={HOST_ADMISSION_MIN_BATCH_CAP}
                  max={HOST_ADMISSION_MAX_BATCH_CAP}
                  value={draft.batchCap}
                  disabled={!allowed || saving}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, batchCap: event.target.value }))
                  }
                />
              </div>
            }
          />
          <SettingsItemRow
            title={
              <label htmlFor={`${fieldId}-cooldown`}>
                {gt`Cooldown ms (${{ min: HOST_ADMISSION_MIN_COOLDOWN_MS }}–${{ max: HOST_ADMISSION_MAX_COOLDOWN_MS }})`}
              </label>
            }
            control={
              <div className="w-24">
                <Input
                  id={`${fieldId}-cooldown`}
                  size="sm"
                  type="number"
                  min={HOST_ADMISSION_MIN_COOLDOWN_MS}
                  max={HOST_ADMISSION_MAX_COOLDOWN_MS}
                  step={500}
                  value={draft.cooldownMs}
                  disabled={!allowed || saving}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, cooldownMs: event.target.value }))
                  }
                />
              </div>
            }
          />
          {snapshot.profile !== "linux" ? (
            <SettingsItemRow
              title={<T>macOS swap hold</T>}
              control={
                <Switch
                  size="sm"
                  aria-label={gt`macOS swap hold`}
                  checked={draft.swapHoldEnabled}
                  disabled={!allowed || saving}
                  onCheckedChange={(checked) =>
                    setDraft((prev) => ({ ...prev, swapHoldEnabled: Boolean(checked) }))
                  }
                />
              }
            />
          ) : null}
          {snapshot.profile !== "linux" && draft.swapHoldEnabled ? (
            <SettingsItemRow
              title={
                <label htmlFor={`${fieldId}-swap`}>
                  <T>Threshold (MiB/s)</T>
                </label>
              }
              control={
                <div className="w-24">
                  <Input
                    id={`${fieldId}-swap`}
                    size="sm"
                    type="number"
                    min={HOST_ADMISSION_MIN_SWAP_THRESHOLD_MIB_PER_SEC}
                    max={HOST_ADMISSION_MAX_SWAP_THRESHOLD_MIB_PER_SEC}
                    value={draft.swapThresholdMiBPerSec}
                    disabled={!allowed || saving}
                    onChange={(event) =>
                      setDraft((prev) => ({
                        ...prev,
                        swapThresholdMiBPerSec: event.target.value,
                      }))
                    }
                  />
                </div>
              }
            />
          ) : null}
          <div className="flex items-center justify-end gap-2 px-3 py-2.5 sm:px-4">
            {currentMode !== "custom" ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={saving}
                onClick={() => {
                  setEditingCustom(false);
                  setErrorMessage(null);
                }}
              >
                <T>Cancel</T>
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="default"
              disabled={!allowed || saving}
              onClick={handleApplyCustom}
            >
              {saving ? gt`Applying…` : gt`Apply custom`}
            </Button>
          </div>
        </SettingsBleedList>
      ) : null}
    </SettingsRow>
  );
}

export function HostStartAdmissionSettings() {
  const gt = useGT();
  const { connectedEnvironments } = useSettingsScope();
  const environmentIds = connectedEnvironments.map((environment) => environment.environmentId);
  const snapshots = useAtomValue(
    hostStartAdmissionSnapshotsAtom(environmentIdsKey(environmentIds)),
  );
  const permissions = useAtomValue(
    hostStartAdmissionPermissionsAtom(environmentIdsKey(environmentIds)),
  );

  const rows = connectedEnvironments.flatMap((environment, index) => {
    const query = snapshots[index];
    if (query === undefined || query._tag !== "Success" || query.value === null) {
      return [];
    }
    return [
      {
        environmentId: environment.environmentId,
        label: environment.label,
        snapshot: query.value,
        allowed: permissions[index] ?? false,
      },
    ];
  });

  if (rows.length === 0) return null;

  return (
    <SettingsSection id="thread-spawn-admission" title={gt`Thread spawn rate`}>
      {rows.map((row) => (
        <EnvironmentAdmissionRow
          key={row.environmentId}
          environmentId={row.environmentId}
          label={row.label}
          snapshot={row.snapshot}
          allowed={row.allowed}
          showLabel={rows.length > 1}
        />
      ))}
    </SettingsSection>
  );
}
