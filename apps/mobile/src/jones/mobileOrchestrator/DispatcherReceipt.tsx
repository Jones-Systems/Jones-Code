import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import type { EnvironmentId, MessageId, ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useMemo } from "react";

import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentThread } from "../../state/threads";
import { dispatcherNoticeKey, dispatcherNoticePresentation } from "./dispatcherNoticePresentation";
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

type RoutingEntries = NonNullable<ReturnType<typeof recentOrchestratorReceipt>>["entries"];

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
  readonly onOpenDispatcher: () => void;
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
    readonly excludedRequestKeys?: ReadonlySet<string>;
    readonly outboxMessageIds?: ReadonlySet<MessageId>;
  },
) {
  const gt = useGT();
  const { environmentId, id } = props.thread;
  const detail = useEnvironmentThread(environmentId, id);
  const projection = Option.getOrUndefined(detail.data);
  const { latestSubmitted } = props;
  const receipt = useMemo(
    () => recentOrchestratorReceipt(environmentId, projection, latestSubmitted, "request"),
    [environmentId, projection, latestSubmitted],
  );
  const request = receipt && { environmentId, threadId: id, requestId: receipt.requestId };
  const key = request && dispatcherNoticeKey(request);
  const hidden =
    receipt &&
    key &&
    (props.excludedRequestKeys?.has(key) || props.outboxMessageIds?.has(receipt.messageId));
  const entries = receipt?.entries;
  const routing = useRoutingOutcomes(
    environmentId,
    receipt?.requestId,
    hidden ? undefined : entries,
  );
  if (!receipt || !request || !key || hidden) return null;

  const destinations = confirmedDestinations(routing);
  const presentation = dispatcherNoticePresentation({
    status: receipt.status,
    failed: receipt.status === "failed",
    needsInput: receipt.waitingForInput,
    confirmed: destinations.length > 0,
    routing,
    routingUnconfirmed: routing.includes(null),
  });
  if (!presentation.notification && presentation.tile === "clear") return null;
  const issue = presentation.tile === "issue" ? presentation.issue : null;
  const title = issue
    ? dispatcherIssueTitle(issue, receipt.status, receipt.beforeStart, gt)
    : presentation.tile === "working"
      ? gt`Dispatcher is working`
      : gt`Dispatcher sent`;
  const failure =
    receipt.failure ?? dispatcherProviderFailure(receipt.run, [], props.thread.source).reason;
  return (
    <DispatcherRequestNotice
      key={key}
      request={request}
      environmentId={environmentId}
      title={title}
      subtitle={props.thread.title}
      composerVisible={props.composerVisible}
      tile={presentation.tile !== "clear"}
      notification={presentation.notification}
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
        { label: gt`Open dispatcher`, onPress: props.onOpenDispatcher },
      ]}
    />
  );
}
