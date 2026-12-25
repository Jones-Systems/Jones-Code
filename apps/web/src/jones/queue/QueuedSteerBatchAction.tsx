import { T } from "gt-react";
import { CornerUpRightIcon } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import type { useQueuedSteerBatch } from "./useQueuedSteerBatch";

export function QueuedSteerBatchAction({
  batch,
  onSend,
}: {
  readonly batch: ReturnType<typeof useQueuedSteerBatch>;
  readonly onSend?: () => void;
}) {
  if (!batch.view) return null;
  return (
    <>
      {batch.view.count > 0 && batch.view.remainingCount > 0 ? (
        <span className="text-muted-foreground">{batch.view.detail}</span>
      ) : null}
      {batch.failed && batch.retrying ? (
        <span role="alert" className="text-destructive">
          Batch steering was not confirmed. Retry the same batch.
        </span>
      ) : null}
      {batch.failed && !batch.retrying ? (
        <span role="alert" className="text-destructive">
          <T>The queued messages were not steered. Try again.</T>
        </span>
      ) : null}
      <Tooltip>
        <TooltipTrigger render={<span className="flex shrink-0" />}>
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={batch.reason !== null}
            aria-busy={batch.pending}
            onClick={() => {
              onSend?.();
              void batch.send();
            }}
          >
            <CornerUpRightIcon />
            {batch.label}
          </Button>
        </TooltipTrigger>
        <TooltipPopup>{batch.reason ?? batch.view.detail}</TooltipPopup>
      </Tooltip>
    </>
  );
}
