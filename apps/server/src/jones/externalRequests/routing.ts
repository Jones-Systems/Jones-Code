import type {
  DispatcherSlotState,
  ExternalRequestLinkSummary,
  ExternalRequestRoute,
  ExternalRequestTarget,
  JonesFeedbackPayloadV1,
} from "@t3tools/contracts";

type DispatcherTarget = Pick<DispatcherSlotState, "binding" | "revision" | "issueReason">;
type LiveTargets = {
  readonly dispatcher?: DispatcherTarget | undefined;
  readonly thread?: ExternalRequestTarget | undefined;
};

export const resolveRoute = (
  route: ExternalRequestRoute,
  live: LiveTargets,
): ExternalRequestTarget | null => {
  switch (route.kind) {
    case "unrouted":
      return null;
    case "dispatcher": {
      const dispatcher = live.dispatcher;
      if (
        !dispatcher?.binding ||
        dispatcher.issueReason === "thread_unavailable" ||
        dispatcher.issueReason === "checkout_unavailable"
      )
        return null;
      const { threadId, threadCreatedAt } = dispatcher.binding;
      return { threadId, threadCreatedAt, dispatcherSlotRevision: dispatcher.revision };
    }
    case "thread": {
      const thread = live.thread;
      return thread?.threadId === route.threadId &&
        (route.threadCreatedAt === undefined || route.threadCreatedAt === thread.threadCreatedAt)
        ? thread
        : null;
    }
  }
};

/** A visitor's project key can constrain a link. Visitor metadata never supplies a route. */
export const proposeRoute = (
  link: Pick<ExternalRequestLinkSummary, "route" | "projectKey">,
  payload: JonesFeedbackPayloadV1,
  live: LiveTargets,
): { readonly route: ExternalRequestRoute; readonly target: ExternalRequestTarget | null } => {
  if (
    link.projectKey !== undefined &&
    payload.projectKey !== undefined &&
    link.projectKey !== payload.projectKey
  ) {
    return { route: { kind: "unrouted" }, target: null };
  }
  const target = resolveRoute(link.route, live);
  const route =
    link.route.kind === "thread" && target
      ? ({
          kind: "thread",
          threadId: target.threadId,
          threadCreatedAt: target.threadCreatedAt,
        } as const)
      : link.route;
  return { route, target };
};
