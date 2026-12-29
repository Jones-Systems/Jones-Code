import { SettingsSearchTarget } from "../../components/settings/settingsLayout";
import { useAtomValue, useAtomRefresh } from "@effect/atom-react";
import { AuthSettingsWriteScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PauseSettings } from "@t3tools/contracts/jones/usagePause";
import { useGT } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { PauseBanner, PausePanel } from "./PausePanel";

export function UsagePause({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId?: ThreadId;
}) {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const supported = config?.environment.capabilities.usagePauseRules === true;
  return supported && config.settings.usagePauseRules ? (
    <Connected
      key={environmentId}
      environmentId={environmentId}
      settings={config.settings.usagePauseRules}
      threadId={threadId}
    />
  ) : null;
}

function Connected({
  environmentId,
  settings,
  threadId,
}: {
  environmentId: EnvironmentId;
  settings: PauseSettings;
  threadId: ThreadId | undefined;
}) {
  const gt = useGT();
  const query = serverEnvironment.pauseReport({ environmentId, input: {} });
  const result = useAtomValue(query);
  const refresh = useAtomRefresh(query);
  const write = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const operate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const send = useAtomCommand(serverEnvironment.pauseSendAnyway);
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [busy, setBusy] = useState(false);
  if (result._tag !== "Success" || result.value.here !== environmentId)
    return threadId ? null : (
      <p className="text-xs text-muted-foreground">
        {result._tag === "Failure"
          ? gt`Pause rules couldn’t be checked.`
          : gt`Checking pause rules…`}
      </p>
    );
  const snapshot = result.value;
  const save = async (next: PauseSettings) => {
    if (busy || !write) return false;
    setBusy(true);
    try {
      const result = await update({ environmentId, input: { patch: { usagePauseRules: next } } });
      if (result._tag === "Success") refresh();
      return result._tag === "Success";
    } finally {
      setBusy(false);
    }
  };
  if (threadId) {
    const record = snapshot.machines
      .find((m) => m.environmentId === environmentId)
      ?.receipt?.records.find(
        (r) =>
          r.trigger &&
          r.rule.mode === "on" &&
          r.entries.some((e) => e.threadId === threadId && e.state !== "released"),
      );
    if (!record) return null;
    const held = record.entries.find(
      (e) => e.threadId === threadId && e.owner && e.state === "held",
    );
    const onSend =
      held && write && operate && !busy
        ? async () => {
            setBusy(true);
            try {
              const result = await send({ environmentId, input: { runId: held.runId } });
              if (result._tag === "Success") refresh();
            } finally {
              setBusy(false);
            }
          }
        : undefined;
    return (
      <div className="mb-2">
        <PauseBanner record={record} onSend={onSend} />
      </div>
    );
  }
  return (
    <SettingsSearchTarget className="px-4 py-3" id="pause-rules">
      <PausePanel report={snapshot} settings={settings} busy={busy} {...(write ? { save } : {})} />
    </SettingsSearchTarget>
  );
}
