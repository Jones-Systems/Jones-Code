import { useLayoutEffect, useRef, useState } from "react";

import { useOwnerWindow } from "../../lib/ownerWindow";

function hasOpenDialog(doc: Document) {
  return doc.querySelector('[data-slot$="dialog-popup"][data-open]') !== null;
}

// A resize can mount the sheet underneath an existing dialog. Only defer the
// sheet's own focus trap in that case. Dialogs opened later manage their own focus.
export function useCoveredPanelSheet() {
  const doc = useOwnerWindow().document;
  const popupRef = useRef<HTMLDivElement>(null);
  const [covered, setCovered] = useState(() => hasOpenDialog(doc));
  const needsFocus = useRef(covered);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follow the lifetime of the covering dialog portals
  useLayoutEffect(() => {
    if (!covered) {
      // Base UI only applies initialFocus on open, not when a sheet becomes modal.
      if (needsFocus.current) popupRef.current?.focus({ preventScroll: true });
      needsFocus.current = false;
      return;
    }
    // Dialog portals mount directly under body. Ignore changes inside the chat.
    const check = () => {
      if (!hasOpenDialog(doc)) setCovered(false);
    };
    const observer = new MutationObserver(check);
    observer.observe(doc.body, { childList: true });
    check();
    return () => observer.disconnect();
  }, [covered, doc]);
  return { covered, popupRef };
}
