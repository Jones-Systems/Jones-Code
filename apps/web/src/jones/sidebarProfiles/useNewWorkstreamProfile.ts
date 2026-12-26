import { useState } from "react";
import { useActiveSidebarProfile, useSidebarProfiles } from "./state";

/** The profile a new Workstream will join: the active one until the owner picks another. */
export function useNewWorkstreamProfile() {
  const { profiles } = useSidebarProfiles();
  const active = useActiveSidebarProfile();
  // Undefined follows the active profile; null is a chosen "No profile".
  const [picked, setPicked] = useState<string | null>();
  const follows =
    picked === undefined || (picked !== null && !profiles.some((profile) => profile.id === picked));
  return {
    profileId: follows ? (active?.id ?? null) : picked,
    pick: setPicked,
    reset: () => setPicked(undefined),
  };
}
