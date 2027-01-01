import type {
  AnswerDraftStore,
  DestructiveSelection,
} from "@t3tools/client-runtime/jones/attention-notifications";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { isGuardDraftKey } from "./attentionStack";

interface AttentionPanelBridge {
  readonly onClosed: (listener: (name: string) => void) => () => void;
  readonly readDrafts: () => string | null;
  readonly saveDrafts: (value: string | null) => void;
}

/** Older desktop shells have only jonesAttentionPanel, which boots a separate app. */
export function getAttentionPanelBridge(): AttentionPanelBridge | undefined {
  return (globalThis as { jonesAttentionPopout?: AttentionPanelBridge }).jonesAttentionPopout;
}

const decodeDrafts = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        key: Schema.String,
        note: Schema.optionalKey(Schema.String),
        selection: Schema.optionalKey(
          Schema.Array(
            Schema.Tuple([
              Schema.String,
              Schema.Union([Schema.Boolean, Schema.Array(Schema.String)]),
            ]),
          ),
        ),
      }),
    ),
  ),
);

/** Questions already have savedAnswers. Approval drafts stay in memory and never restore leases. */
export function mirrorGuardDrafts(store: AnswerDraftStore, bridge = getAttentionPanelBridge()) {
  if (!bridge) return;
  let previous = bridge.readDrafts();
  const saved = decodeDrafts(previous ?? "[]");
  if (Option.isSome(saved)) {
    for (const { key, note, selection } of saved.value) {
      if (!isGuardDraftKey(key)) continue;
      const ticks: DestructiveSelection | undefined =
        selection &&
        new Map(
          selection.map(
            ([id, value]) => [id, typeof value === "boolean" ? value : new Set(value)] as const,
          ),
        );
      store.setGuardDraft(key, {
        ...(note !== undefined ? { note } : {}),
        ...(ticks ? { selection: ticks } : {}),
      });
    }
  }
  return store.subscribe(() => {
    const drafts = [];
    for (const key of store.keys()) {
      const draft = store.get(key)?.guardDraft;
      if (!draft || !isGuardDraftKey(key)) continue;
      drafts.push({
        key,
        note: draft.note,
        selection:
          draft.selection &&
          Array.from(draft.selection, ([id, value]) => [
            id,
            typeof value === "boolean" ? value : [...value],
          ]),
      });
    }
    const next = drafts.length ? JSON.stringify(drafts) : null;
    if (next !== previous) {
      bridge.saveDrafts(next);
      previous = next;
    }
  });
}
