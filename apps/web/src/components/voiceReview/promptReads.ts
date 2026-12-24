import {
  createPromptReads,
  type PromptReads,
  type ReadLaneVisibility,
} from "@t3tools/client-runtime/jones/prompt-sync";
import type {
  ThreadRegistryComposedSnapshot,
  ThreadRegistryWorkstreams,
} from "@t3tools/contracts/threadRegistry";
import type { VoiceReviewDraftList, VoiceReviewRecentList } from "@t3tools/contracts/voiceReview";
import { useEffectEvent, useState } from "react";

/** One environment's Prompts reads: pending drafts, recent prompts, thread registry, labels. */
export type VoiceReviewReads = PromptReads<
  VoiceReviewDraftList,
  VoiceReviewRecentList,
  ThreadRegistryComposedSnapshot,
  ThreadRegistryWorkstreams
>;

/** Reads pause while the document is hidden and resume as soon as it is shown. */
export const documentVisibility: ReadLaneVisibility = {
  visible: () => document.visibilityState === "visible",
  subscribe: (listener) => {
    document.addEventListener("visibilitychange", listener);
    return () => document.removeEventListener("visibilitychange", listener);
  },
};

/** The parts of a voice review client that reads use. */
export interface VoiceReviewReadClient {
  readonly fetchList: (scope: "pending") => Promise<VoiceReviewDraftList>;
  readonly review: {
    readonly recent: () => Promise<VoiceReviewRecentList>;
    readonly registry: () => Promise<ThreadRegistryComposedSnapshot>;
    readonly workstreams: () => Promise<ThreadRegistryWorkstreams>;
  };
  /** The environment's shared reads. A client without them gets reads scoped to the view. */
  readonly reads?: VoiceReviewReads;
}

/**
 * The environment's shared reads when the client has them. Otherwise (an injected client) the
 * view gets its own reads over that client's functions, kept only while it is mounted.
 */
export function usePromptReads(client: VoiceReviewReadClient): VoiceReviewReads {
  const pending = useEffectEvent(() => client.fetchList("pending"));
  const recent = useEffectEvent(() => client.review.recent());
  const registry = useEffectEvent(() => client.review.registry());
  const workstreams = useEffectEvent(() => client.review.workstreams());
  const [own] = useState(() =>
    createPromptReads(
      {
        pending: () => pending(),
        recent: () => recent(),
        registry: () => registry(),
        workstreams: () => workstreams(),
      },
      { visibility: documentVisibility, idleTtlMs: 0 },
    ),
  );
  return client.reads ?? own;
}
