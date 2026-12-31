import { filterSidebarV2VisibleThreads } from "../../components/Sidebar.logic";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useDelegatedUnderParent, useQuietThreadShells } from "../../state/entities";

/** The loaded thread shells, those a sidebar may list, and the minute their status is read at. */
export function useGutterThreads() {
  const shells = useQuietThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  return {
    shells,
    threads: filterSidebarV2VisibleThreads(shells, null, delegatedUnderParent),
    nowMs: Date.parse(useNowMinute()),
  };
}
