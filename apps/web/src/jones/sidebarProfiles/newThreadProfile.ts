import type { PersonalThreadRef } from "@t3tools/client-runtime/jones/workstreams/personal";
import { msg } from "gt-react";
import {
  useComposerDraftStore,
  type DraftId,
  type DraftSessionState,
} from "../../composerDraftStore";
import { m } from "../../i18n/messages";
import { draftProfileId } from "./filter";
import { showProfileFailure } from "./notices";
import { readActiveSidebarProfile, readSidebarProfiles, sidebarProfilesController } from "./state";

/** Points a draft opened by "New thread" at the selected profile. */
export function seedDraftProfile(draftId: DraftId, workstreamId: string | undefined): void {
  const store = useComposerDraftStore.getState();
  const { profileIdByWorkstreamId } = readSidebarProfiles();
  if (workstreamId !== undefined) {
    store.setNewThreadProfile(draftId, profileIdByWorkstreamId.get(workstreamId) ?? null);
    return;
  }
  const profileId = readActiveSidebarProfile()?.id ?? null;
  store.setNewThreadProfile(draftId, profileId);
  // An empty draft is reused, and its last Workstream may belong to another profile.
  const kept = store.getDraftSession(draftId)?.newThreadWorkstreamId;
  if (profileId !== null && kept && profileIdByWorkstreamId.get(kept) !== profileId)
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

export async function assignNewThreadProfile(
  thread: PersonalThreadRef,
  profileId: string,
): Promise<void> {
  const result = await sidebarProfilesController
    .assignThreads([thread], profileId)
    .catch(() => ({ ok: false, reason: "failed" }) as const);
  if (result.ok) return;
  const name = readSidebarProfiles().profiles.find((profile) => profile.id === profileId)?.name;
  showProfileFailure(
    name === undefined
      ? m(msg("Thread started, but its profile was not saved"))
      : m(msg`Thread started, but it was not added to ${{ name }}`),
    result.reason,
    { label: m(msg("Try again")), run: () => void assignNewThreadProfile(thread, profileId) },
  );
}
