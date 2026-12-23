import type { PersonalThreadRef } from "@t3tools/client-runtime/jones/workstreams/personal";
import { msg } from "gt-react";
import { m } from "../../i18n/messages";
import { showProfileFailure } from "./notices";
import { readSidebarProfiles, sidebarProfilesController } from "./state";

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
