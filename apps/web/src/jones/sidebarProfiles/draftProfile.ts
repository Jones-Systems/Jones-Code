import {
  useComposerDraftStore,
  type DraftId,
  type DraftSessionState,
} from "../../composerDraftStore";
import { draftProfileId } from "./filter";
import { readActiveSidebarProfile, readSidebarProfiles } from "./state";

/** Points a draft opened by "New thread" at the selected profile. */
export function seedDraftProfile(draftId: DraftId, workstreamId: string | undefined): void {
  const store = useComposerDraftStore.getState();
  const profileId = readActiveSidebarProfile()?.id ?? null;
  store.setNewThreadProfile(draftId, profileId);
  if (workstreamId !== undefined || profileId === null) return;
  // An empty draft is reused, and its last Workstream may belong to another profile.
  const kept = store.getDraftSession(draftId)?.newThreadWorkstreamId;
  if (kept && readSidebarProfiles().profileIdByWorkstreamId.get(kept) !== profileId)
    store.setNewThreadWorkstream(draftId, null);
}

/** A chosen Workstream decides the profile, so its profile becomes the draft's own choice too. */
export function chooseDraftWorkstream(draftId: DraftId, workstreamId: string | null): void {
  const store = useComposerDraftStore.getState();
  store.setNewThreadWorkstream(draftId, workstreamId);
  const profileId = workstreamId && readSidebarProfiles().profileIdByWorkstreamId.get(workstreamId);
  if (profileId) store.setNewThreadProfile(draftId, profileId);
}

/** Choosing a profile drops a Workstream that is not in it. */
export function chooseDraftProfile(draftId: DraftId, profileId: string | null): void {
  const store = useComposerDraftStore.getState();
  store.setNewThreadProfile(draftId, profileId);
  const workstreamId = store.getDraftSession(draftId)?.newThreadWorkstreamId;
  if (
    workstreamId &&
    (readSidebarProfiles().profileIdByWorkstreamId.get(workstreamId) ?? null) !== profileId
  )
    store.setNewThreadWorkstream(draftId, null);
}

export function readDraftProfileId(draftId: DraftId): string | null {
  const draft = useComposerDraftStore.getState().getDraftSession(draftId);
  return draft ? draftProfileId(readSidebarProfiles(), draft) : null;
}

/** The membership to save for a started thread; null when its Workstream already decides. */
export const startedThreadProfileId = (
  draft: Pick<DraftSessionState, "newThreadProfileId" | "newThreadWorkstreamId">,
): string | null =>
  draft.newThreadWorkstreamId ? null : draftProfileId(readSidebarProfiles(), draft);
