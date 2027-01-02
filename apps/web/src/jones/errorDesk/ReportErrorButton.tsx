import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";

import { getThreadErrorBannerMessage } from "~/components/chat/ThreadErrorBanner";
import { Button } from "~/components/ui/button";
import { useEnvironmentScope } from "~/state/session";
import { openErrorReport } from "./errorDeskState";

/** On a thread's error notice: opens the report with the notice's own text filled in. */
export function ReportErrorButton({
  threadRef,
  error,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly error: string;
}) {
  const gt = useGT();
  const { environmentId } = threadRef;
  if (!useEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return null;
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={() =>
        openErrorReport({ environmentId, threadRef, text: getThreadErrorBannerMessage(error) })
      }
    >
      {gt`Report this error`}
    </Button>
  );
}
