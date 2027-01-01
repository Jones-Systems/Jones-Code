import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import type { ProviderSessionManagerV2Shape } from "../../orchestration-v2/ProviderSessionManager.ts";
import { sessionHasBackgroundWork } from "../threadConfiguration/prepareExecutionSession.ts";
import type { ConversationPolicy, TurnDirectory } from "./ConversationPolicy.ts";

const replacementCause = {
  conversation_dir_nonempty: "had leftover files",
  absent: "was missing",
  replaced: "was replaced by something else",
} as const;

const noticeFor = ({ path, reason }: NonNullable<TurnDirectory["replaced"]>) => ({
  signal: "conversation-folder-replaced",
  title: "Private folder replaced",
  message: `This thread's private folder ${replacementCause[reason]}, so the agent now works in a new empty one.${
    reason === "absent" ? "" : ` Nothing was deleted. The old folder is ${path}`
  }`,
  level: "warning" as const,
});

/** Runs before session preparation, which retires a session still open in `previousPath`. */
export const prepareConversationTurn = Effect.fn("jones.prepareConversationTurn")(
  function* (input: {
    readonly conversations: ConversationPolicy["Service"];
    readonly projections: Pick<ProjectionStoreV2Shape, "getThreadRecords">;
    readonly sessions: ProviderSessionManagerV2Shape;
    readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "providerSessions">;
    readonly providerSessionId: string | null;
  }) {
    const { conversations, projections, sessions, projection } = input;
    const hasBackgroundWork = Effect.fn("jones.prepareConversationTurn.hasBackgroundWork")(
      function* (threadId: string) {
        const { providerThreads, providerSessions } = yield* projections.getThreadRecords(
          ThreadId.make(threadId),
          ["providerThreads", "providerSessions"],
        );
        for (const session of providerSessions)
          if (yield* sessionHasBackgroundWork(sessions, session, providerThreads)) return true;
        return false;
      },
      // An unread thread cannot prove that its work ended.
      Effect.orElseSucceed(() => true),
    );
    const { previousPath, replaced } = yield* conversations.prepareTurnDirectory({
      threadId: projection.thread.id,
      sessionCwd:
        projection.providerSessions.find((session) => session.id === input.providerSessionId)
          ?.cwd ?? null,
      hasBackgroundWork,
    });
    return { previousPath, notice: replaced === null ? null : noticeFor(replaced) };
  },
);
