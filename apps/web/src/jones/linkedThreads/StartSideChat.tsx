import { T, useGT } from "gt-react";
import { MessageSquarePlusIcon } from "lucide-react";
import { useId, useState } from "react";
import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../../components/chat/threadDetailsPanelStyles";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";

export function StartSideChat(props: {
  readonly disabledReason: string | null;
  readonly onStart: () => Promise<boolean>;
}) {
  const gt = useGT();
  const description = useId();
  const [opening, setOpening] = useState(false);
  const reason = opening ? gt`Opening side chat…` : props.disabledReason;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ThreadDetailsControl
            aria-disabled={reason !== null}
            aria-describedby={reason ? description : undefined}
            aria-busy={opening}
            onClick={() => {
              if (reason !== null) return;
              setOpening(true);
              void props.onStart().finally(() => setOpening(false));
            }}
          />
        }
      >
        <MessageSquarePlusIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>
          <T>Start Side Chat</T>
        </span>
      </TooltipTrigger>
      {reason ? (
        <span
          id={description}
          className="sr-only pointer-coarse:not-sr-only pointer-coarse:block pointer-coarse:px-2.5 pointer-coarse:text-xs"
        >
          {reason}
        </span>
      ) : null}
      <TooltipPopup side="left">
        {reason ?? gt`Ask about recent messages without interrupting this thread.`}
      </TooltipPopup>
    </Tooltip>
  );
}
