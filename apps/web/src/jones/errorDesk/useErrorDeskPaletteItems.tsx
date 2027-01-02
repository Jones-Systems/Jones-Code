import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { BugIcon, ListChecksIcon } from "lucide-react";

import {
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
} from "../../components/CommandPalette.logic";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { openErrorReport } from "./errorDeskState";

/** The palette's ways in: the list, and a report for the open thread's computer. */
export function useErrorDeskPaletteItems(
  activeThread: ScopedThreadRef | null,
): CommandPaletteActionItem[] {
  const gt = useGT();
  const navigate = useNavigate();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = activeThread?.environmentId ?? primaryEnvironmentId;
  if (environmentId === null) return [];
  return [
    {
      kind: "action",
      value: "action:error-desk",
      searchTerms: ["error desk", "errors", "failures", "fixer", "faults", "crash"],
      title: gt`Open Error Desk`,
      icon: <ListChecksIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({
          to: "/settings/jones-code/error-desk",
          search: { machine: environmentId },
        });
      },
    },
    {
      kind: "action",
      value: "action:report-error",
      searchTerms: ["report this error", "error desk", "bug", "problem", "broken"],
      title: gt`Report this error`,
      icon: <BugIcon className={ITEM_ICON_CLASS} />,
      run: async () => openErrorReport({ environmentId, threadRef: activeThread, text: "" }),
    },
  ];
}
