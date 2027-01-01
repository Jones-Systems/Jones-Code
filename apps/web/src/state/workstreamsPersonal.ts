import { useAtomValue } from "@effect/atom-react";
import { keepWorkInProfile } from "../jones/sidebarProfiles/workstreamMembership";
import { workstreamsController } from "./workstreamsPersonalController";

export {
  bindPersonalWorkstreams,
  readLivePersonalAssignments,
  useLivePersonalAssignments,
} from "./workstreamsPersonalController";

/** Profile membership decorates writes to the Workstream controller. */
export const personalWorkstreamsController = keepWorkInProfile(workstreamsController);

export function usePersonalWorkstreams() {
  return {
    controller: personalWorkstreamsController,
    state: useAtomValue(personalWorkstreamsController.state),
  };
}
