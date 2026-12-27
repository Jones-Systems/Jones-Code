import { useLayoutEffect, useRef, useState } from "react";

import { usePortalContainer } from "../../components/ui/portal-container";
import { useOwnerWindow } from "../../lib/ownerWindow";

function hasOpenDialog(container: HTMLElement) {
  return container.querySelector('[data-slot$="dialog-popup"][data-open]') !== null;
}

// A resize can mount the sheet underneath an existing dialog. Only defer the
// sheet's own focus trap in that case. Dialogs opened later manage their own focus.
export function useCoveredPanelSheet() {
  const view = useOwnerWindow();
  const container = usePortalContainer() ?? view.document.body;
  const popupRef = useRef<HTMLDivElement>(null);
  const [covered, setCovered] = useState(() => hasOpenDialog(container));
  const needsFocus = useRef(covered);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follow the lifetime of the covering dialog portals
  useLayoutEffect(() => {
    if (!covered) {
      // Base UI only applies initialFocus on open, not when a sheet becomes modal.
      if (needsFocus.current) popupRef.current?.focus({ preventScroll: true });
      needsFocus.current = false;
      return;
    }
    // Thread pop-outs have a separate portal host. Watch only its direct children.
    const check = () => {
      if (!hasOpenDialog(container)) setCovered(false);
    };
    const observer = new MutationObserver(check);
    observer.observe(container, { childList: true });
    check();
    return () => observer.disconnect();
  }, [covered, container]);
  return { covered, popupRef };
}
