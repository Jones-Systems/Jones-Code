import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useMessages, useGT } from "gt-react-native";
import {
  coverage,
  entryText,
  pauseText,
  providerName,
  summary,
} from "@t3tools/client-runtime/jones/usage-pause";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { serverEnvironment } from "../../state/server";

export function UsagePause({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId?: ThreadId;
}) {
  const supported =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .usagePauseRules === true;
  return supported ? <ReadOnly environmentId={environmentId} threadId={threadId} /> : null;
}

function ReadOnly({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId | undefined;
}) {
  const resolve = useMessages();
  const gt = useGT();
  const result = useAtomValue(serverEnvironment.pauseReport({ environmentId, input: {} }));
  if (result._tag !== "Success" || result.value.here !== environmentId) return null;
  const report = result.value;
  const local = report.machines.find((m) => m.environmentId === environmentId)?.receipt;
  if (!local) return null;
  const records = local.records.filter((r) =>
    threadId
      ? r.trigger &&
        r.rule.mode === "on" &&
        r.entries.some((e) => e.threadId === threadId && e.state !== "released")
      : true,
  );
  if (!records.length) return null;
  return (
    <View className="gap-2 px-4 py-2">
      {records.map((r) => (
        <View key={r.origin + r.rule.id} className="gap-1">
          <Text className="text-sm font-t3-medium text-foreground">{pauseText(r, resolve)}</Text>
          {threadId ? null : (
            <>
              <Text className="text-sm text-foreground">
                {gt`Pause ${{ provider: providerName(r.rule.driver) }} at ${{ floor: r.rule.floor }}% combined.`}{" "}
                {r.rule.fallback !== null
                  ? gt`If incomplete, below ${{ fallback: r.rule.fallback }}% on any readable account.`
                  : null}{" "}
                {gt`Cloud agents aren’t included.`}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {summary(r.decision, r.rule, resolve)}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {r.origin === environmentId
                  ? coverage(report, r.origin, r.rule, resolve)
                  : gt`Copied from a linked machine`}
              </Text>
              {report.machines.map((m) =>
                m.receipt?.records
                  .filter((item) => item.rule.id === r.rule.id && item.origin === r.origin)
                  .map((item) =>
                    item.trigger ? (
                      <View key={m.environmentId}>
                        <Text className="text-xs font-t3-medium text-foreground">
                          {m.label} · {new Date(item.trigger.at).toLocaleString()}
                        </Text>
                        {item.entries.map((e) => (
                          <Text key={e.runId} className="text-xs text-foreground-muted">
                            {e.title} ·{" "}
                            {entryText(e, item, m.receipt?.checked ?? item.decision.at, resolve)}
                          </Text>
                        ))}
                      </View>
                    ) : null,
                  ),
              )}
            </>
          )}
        </View>
      ))}
    </View>
  );
}
