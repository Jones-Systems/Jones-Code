import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react-native";
import { useMemo } from "react";

import { orchestrationEnvironment } from "../../state/orchestration";
import { dispatcherNoticePresentation } from "./dispatcherNoticePresentation";
import {
  DispatcherRequestNotice,
  dispatcherIssueDetail,
  dispatcherIssueTitle,
} from "./DispatcherRequestNotice";
import {
  dispatcherProviderFailure,
  recentOrchestratorReceipt,
  resolveDispatcherReply,
  resolveRoutingReceiptEntry,
  type RoutingEvidence,
} from "./receipts";

import { resolveRequestIdentity } from "./requestIdentity";

type Receipt = NonNullable<ReturnType<typeof recentOrchestratorReceipt>>;
type RoutingEntries = Receipt["entries"];

const NO_ROUTING = Atom.make<readonly (RoutingEvidence | null)[]>([]);

export function useRoutingOutcomes(
  environmentId: EnvironmentId,
  requestId: string | undefined,
  entries: RoutingEntries | undefined,
) {
  const outcomes = useMemo(() => {
    if (!requestId || !entries?.length) return NO_ROUTING;
    return Atom.make<readonly (RoutingEvidence | null)[]>((get) =>
      entries.flatMap((entry) => {
        const { item } = entry;
        const detail = entry.fetch
          ? AsyncResult.getOrElse(
              get(
                orchestrationEnvironment.turnItem({
                  environmentId,
                  input: {
                    threadId: item.threadId,
                    itemId: item.id,
                    revision: turnItemDetailRevision(item),
                  },
                }),
              ),
              () => null,
            )
          : null;
        const evidence = resolveRoutingReceiptEntry(environmentId, requestId, entry, detail?.item);
        return entry.unattributed && evidence === null ? [] : [evidence];
      }),
    );
  }, [environmentId, requestId, entries]);
  return useAtomValue(outcomes);
}

export function confirmedDestinations(
  routing: readonly (RoutingEvidence | null)[],
  retained: readonly ScopedThreadRef[] = [],
) {
  const all = [
    ...retained,
    ...routing.flatMap((evidence) => (evidence?.kind === "routed" ? [evidence.target] : [])),
  ];
  return [
    ...new Map(
      all.map((target) => [JSON.stringify([target.environmentId, target.threadId]), target]),
    ).values(),
  ];
}

export interface DispatcherReceiptProps {
  readonly thread: EnvironmentThreadShell;
  readonly latestSubmitted: MessageId | null;
  readonly showReceipts?: boolean;
  readonly composerVisible?: boolean;
  readonly fallbackLabel?: string | undefined;
  readonly environmentLabel?: ((id: EnvironmentId) => string) | undefined;
  readonly onStartOnFallback?:
    | ((blocked: {
        readonly requestId: string;
        readonly messageId: MessageId;
        readonly text: string;
        readonly target: ScopedThreadRef;
      }) => void)
    | undefined;
}

export function dispatcherFallbackAction(
  receipt: Pick<DispatcherReceiptProps, "fallbackLabel" | "onStartOnFallback"> | undefined,
  environmentId: EnvironmentId,
  original: { readonly requestId: string; readonly messageId: MessageId; readonly text: string },
  routing: readonly (RoutingEvidence | null)[],
  hasDestination: boolean,
  gt: ReturnType<typeof useGT>,
) {
  const blocked = routing.find((evidence) => evidence?.kind === "destination_unreachable");
  const start = receipt?.onStartOnFallback;
  if (!start || !blocked || hasDestination) return [];
  const fallback = receipt.fallbackLabel ?? environmentId;
  return [
    {
      label: gt`Start on ${{ fallback }} instead`,
      onPress: () => start({ ...original, target: blocked.target }),
    },
  ];
}

export function DispatcherReceipt(
  props: DispatcherReceiptProps & {
    readonly answered?: boolean;
    readonly receipt: Receipt;
    readonly projection: OrchestrationV2ThreadProjection | undefined;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, id } = props.thread;
  const { receipt, projection } = props;
  const request = { environmentId, threadId: id, requestId: receipt.requestId };
  const routing = useRoutingOutcomes(environmentId, receipt.requestId, receipt.entries);
  const destinations = confirmedDestinations(routing);
  const presentation = dispatcherNoticePresentation({
    status: receipt.status,
    failed: receipt.status === "failed",
    needsInput: receipt.waitingForInput,
    routing,
    routingUnconfirmed: routing.includes(null),
  });
  if (presentation.tile === "working" && (props.answered || receipt.status === null)) return null;
  if (presentation.tile === "clear" && (!props.showReceipts || !destinations.length)) return null;
  const issue = presentation.tile === "issue" ? presentation.issue : null;
  const title = issue
    ? dispatcherIssueTitle(issue, receipt.status, receipt.beforeStart, gt)
    : presentation.tile === "working"
      ? gt`Dispatcher is working`
      : gt`Routing receipt`;
  const failure =
    receipt.failure ?? dispatcherProviderFailure(receipt.run, [], props.thread.source).reason;
  return (
    <DispatcherRequestNotice
      request={request}
      identity={resolveRequestIdentity(
        { ...request, sourceMessageId: receipt.messageId },
        projection?.thread.id === id ? { ...request, messages: projection.messages } : undefined,
        m,
      )}
      environmentId={environmentId}
      title={title}
      subtitle={props.thread.title}
      composerVisible={props.composerVisible}
      notification={
        issue ? { ...request, kind: "failure", messageId: receipt.messageId, issue } : null
      }
      detail={issue ? dispatcherIssueDetail(issue, failure, gt) : undefined}
      text={receipt.text}
      attachmentNames={receipt.attachments}
      destinations={destinations}
      getReply={() =>
        resolveDispatcherReply(
          projection,
          { ...request, messageId: receipt.messageId },
          receipt.run,
        )
      }
      actions={[
        ...(receipt.status === "completed"
          ? dispatcherFallbackAction(
              props,
              environmentId,
              receipt,
              routing,
              destinations.length > 0,
              gt,
            )
          : []),
      ]}
    />
  );
}
