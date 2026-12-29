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

type ChangeState = "idle" | "busy" | "failed";

async function applyChange(
  command: () => Promise<{ readonly _tag: "Success" | "Failure" }>,
  setState: (state: ChangeState) => void,
  refresh: () => void,
) {
  setState("busy");
  let saved: boolean;
  try {
    saved = (await command())._tag === "Success";
  } catch {
    saved = false;
  }
  setState(saved ? "idle" : "failed");
  if (saved) refresh();
  return saved;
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
  const [state, setState] = useState<ChangeState>("idle");
  const busy = state === "busy";
  if (result._tag !== "Success" || result.value.here !== environmentId)
    return threadId ? null : (
      <p className="text-xs text-muted-foreground">
        {result._tag === "Failure"
          ? gt`Pause rules couldn’t be checked.`
          : gt`Checking pause rules…`}
      </p>
    );
  const snapshot = result.value;
  const error =
    state === "failed" ? (
      <p className="text-xs text-muted-foreground" role="alert">
        {gt`The request failed.`}
      </p>
    ) : null;
  const save = (next: PauseSettings) =>
    busy || !write
      ? Promise.resolve(false)
      : applyChange(
          () => update({ environmentId, input: { patch: { usagePauseRules: next } } }),
          setState,
          refresh,
        );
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
        ? () =>
            void applyChange(
              () => send({ environmentId, input: { runId: held.runId } }),
              setState,
              refresh,
            )
        : undefined;
    return (
      <div className="mb-2">
        <PauseBanner record={record} onSend={onSend} />
        {error}
      </div>
    );
  }
  return (
    <SettingsSearchTarget className="px-4 py-3" id="pause-rules">
      <PausePanel report={snapshot} settings={settings} busy={busy} {...(write ? { save } : {})} />
      {error}
    </SettingsSearchTarget>
  );
}
