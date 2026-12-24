import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useThreadHtmlPreviewTheme } from "../../hooks/useHtmlRenderTheme";
import { ThreadVisitWatermark as DwellQualifiedThreadVisitWatermark } from "../../jones/threadReadDwell/ThreadVisitWatermark";

// Keep the live shell subscription in the dwell-qualified leaf, away from ChatView's quiet shell.
// Its controller owns visit throttling, explicit mark-unread suppression until navigation, and
// the retry of a rejected visit once a new session is up.
export function ThreadVisitWatermark(props: { readonly threadRef: ScopedThreadRef }) {
  useThreadHtmlPreviewTheme(props.threadRef);
  return <DwellQualifiedThreadVisitWatermark threadRef={props.threadRef} />;
}
