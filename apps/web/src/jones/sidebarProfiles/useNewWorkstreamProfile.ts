import { useState } from "react";
import { useSidebarProfiles } from "./state";

/** Follow the sidebar's displayed profile until the owner picks another for this Workstream. */
export function useNewWorkstreamProfile(displayedProfileId: string | null) {
  const { profiles } = useSidebarProfiles();
  // Undefined follows the displayed profile; null is a chosen "No profile".
  const [picked, setPicked] = useState<string | null>();
  const follows =
    picked === undefined || (picked !== null && !profiles.some((profile) => profile.id === picked));
  return {
    profileId: follows ? displayedProfileId : picked,
    pick: setPicked,
    reset: () => setPicked(undefined),
  };
}
