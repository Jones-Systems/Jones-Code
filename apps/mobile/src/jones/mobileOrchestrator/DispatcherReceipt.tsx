import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { MessageId, OrchestrationV2RunStatus } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useOpenThreadLink } from "../../features/threads/useOpenThreadLink";
import { useEnvironmentThread } from "../../state/threads";
import { recentOrchestratorReceipt } from "./receipts";

export function DispatcherReceipt(props: {
  readonly thread: EnvironmentThreadShell;
  readonly latestSubmitted: MessageId | null;
}) {
  const gt = useGT();
  const { environmentId, id } = props.thread;
  const detail = useEnvironmentThread(environmentId, id);
  const openThread = useOpenThreadLink(environmentId);
  const projection = Option.getOrUndefined(detail.data);
  const receipt = recentOrchestratorReceipt(environmentId, projection, props.latestSubmitted);
  if (!receipt) return null;
  const status = receipt.waitingForInput
    ? gt("Dispatcher needs your input")
    : dispatcherStatus(receipt.status, gt);
  return (
    <View className="gap-1 rounded-2xl bg-grouped-card px-3 py-2">
      <Text accessibilityLiveRegion="polite" className="font-t3-medium text-foreground">
        {status}
      </Text>
      <Text className="text-sm text-foreground-muted" numberOfLines={2}>
        {receipt.text}
      </Text>
      {receipt.status === "completed" && receipt.evidence.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          {gt("Destination unconfirmed. Open the dispatcher for details.")}
        </Text>
      ) : null}
      {receipt.evidence.slice(0, 3).map((evidence) => {
        if (evidence.kind === "routed") {
          return (
            <Button
              key={evidence.operationId}
              label={gt("Open routed thread")}
              tone="text"
              size="compact"
              onPress={() => openThread(evidence.target)}
            />
          );
        }
        return (
          <Text key={evidence.operationId} className="text-sm text-foreground-muted">
            {evidence.kind === "held"
              ? gt("The receiving environment is holding this request for review.")
              : evidence.kind === "declined"
                ? gt("The receiving environment declined this request.")
                : evidence.kind === "attach-required"
                  ? gt(
                      "The dispatcher needs an attached checkout. Open the dispatcher to continue.",
                    )
                  : gt("Destination delivery is unknown. Check the dispatcher before retrying.")}
          </Text>
        );
      })}
    </View>
  );
}

function dispatcherStatus(status: OrchestrationV2RunStatus | null, gt: ReturnType<typeof useGT>) {
  switch (status) {
    case "completed":
      return gt("Dispatcher finished");
    case "failed":
      return gt("Dispatcher failed");
    case "cancelled":
    case "interrupted":
    case "rolled_back":
      return gt("Dispatcher stopped");
    case "starting":
    case "running":
    case "waiting":
      return gt("Dispatcher is working");
    default:
      return gt("Delivered to dispatcher");
  }
}
