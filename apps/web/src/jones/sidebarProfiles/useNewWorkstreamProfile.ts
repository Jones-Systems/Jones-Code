import { workstreamFallbackProfileId } from "@t3tools/client-runtime/jones/sidebarProfiles";
import { useState } from "react";
import { useActiveSidebarProfile, useSidebarProfiles } from "./state";

/** The profile a new Workstream will join: the active one until the owner picks another. */
export function useNewWorkstreamProfile() {
  const { profiles } = useSidebarProfiles();
  const active = useActiveSidebarProfile();
  const [picked, setPicked] = useState<string>();
  const membershipProfileId =
    profiles.find((profile) => profile.id === picked)?.id ?? active?.id ?? null;
  return {
    profileId: membershipProfileId ?? workstreamFallbackProfileId(profiles),
    // On All, an untouched picker uses the display fallback without saving a membership.
    membershipProfileId,
    pick: setPicked,
    reset: () => setPicked(undefined),
  };
}
