import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { AudioLinesIcon } from "lucide-react";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { ComposerBannerStackItem } from "../../components/chat/ComposerBannerStack";
import { Button } from "../../components/ui/button";
import {
  composerTargetKey,
  flushComposerDraftStorage,
  resolveLiveComposerDraftTarget,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { usePendingTurn } from "../pendingSends/usePendingTurn";
import {
  insertSuperwhisperTranscript,
  readComposerCursor,
  recordComposerCursor,
} from "./composerCursor";
import { sendLateTranscriptAlone } from "./dispatchSuperwhisperTranscript";
import {
  removeLateTranscript,
  useLateTranscripts,
  type LateTranscript,
} from "./lateTranscriptReview";
import { composerTargetForSuperwhisper } from "./superwhisperPresentation";

/** Recordings that arrived after their message had left this composer. */
export function useLateTranscriptBanners(target: ComposerThreadTarget): ComposerBannerStackItem[] {
  const gt = useGT();
  const entries = useLateTranscripts((state) => state.entries);
  const shown = useComposerDraftStore(
    useShallow(() =>
      entries.filter(({ delivery }) => {
        const live = resolveLiveComposerDraftTarget(composerTargetForSuperwhisper(delivery.target));
        return live !== null && composerTargetKey(live) === composerTargetKey(target);
      }),
    ),
  );
  return shown.map((entry) => ({
    id: `superwhisper-late-${entry.delivery.deliveryId}`,
    variant: "warning",
    icon: <AudioLinesIcon />,
    title: gt`Late Superwhisper recording from an earlier message`,
    description: entry.delivery.text,
    actions: <LateTranscriptActions entry={entry} target={target} />,
  }));
}

function LateTranscriptActions({
  entry,
  target,
}: {
  entry: LateTranscript;
  target: ComposerThreadTarget;
}) {
  const gt = useGT();
  const router = useRouter();
  const sendTurn = usePendingTurn();
  const [sending, setSending] = useState(false);
  const { deliveryId, text } = entry.delivery;
  const sendAlone = () => {
    setSending(true);
    void sendLateTranscriptAlone(entry, { router, sendTurn }).finally(() => setSending(false));
  };
  const insert = () => {
    const store = useComposerDraftStore.getState();
    const { prompt, insertedRange } = insertSuperwhisperTranscript(
      store.getComposerDraft(target)?.prompt ?? "",
      text,
      readComposerCursor(target),
    );
    store.setPrompt(target, prompt);
    recordComposerCursor(target, prompt, { start: insertedRange.end, end: insertedRange.end });
    flushComposerDraftStorage();
    removeLateTranscript(deliveryId);
  };
  return (
    <>
      <Button size="xs" variant="ghost" disabled={sending} onClick={sendAlone}>
        {gt`Send alone`}
      </Button>
      <Button size="xs" variant="ghost" disabled={sending} onClick={insert}>
        {gt`Insert into draft`}
      </Button>
      <Button
        size="xs"
        variant="ghost"
        disabled={sending}
        onClick={() => removeLateTranscript(deliveryId)}
      >
        {gt`Discard`}
      </Button>
    </>
  );
}
