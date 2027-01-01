import { UNCONFIRMED_PROMPT_TITLE } from "@t3tools/contracts/jones/interruptedPrompt";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { useGT } from "gt-react";
import type { ComponentProps } from "react";
import { MessageCopyButton } from "../../components/chat/MessageCopyButton";

/** Above a prompt whose start a crash cut. Nothing sends it again, so Copy is always in view. */
export function UnconfirmedPrompt({
  item,
  copy,
}: {
  item: OrchestrationV2TurnItem | undefined;
  copy: Pick<ComponentProps<typeof MessageCopyButton>, "text" | "extraFlavors">;
}) {
  const gt = useGT();
  if (item?.type !== "user_message" || item.title !== UNCONFIRMED_PROMPT_TITLE) return null;
  return (
    <div className="me-1 flex items-center justify-end gap-1 text-xs text-muted-foreground">
      <span className="text-destructive">{gt`Not confirmed sent`}</span>
      {copy.text === "" ? null : <MessageCopyButton {...copy} variant="ghost" />}
    </div>
  );
}
