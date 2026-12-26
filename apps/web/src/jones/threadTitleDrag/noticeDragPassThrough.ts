import "./noticeDragPassThrough.css";

const NOTICE_DRAG_ATTRIBUTE = "data-thread-notice-drag";

/**
 * Lets a thread dragged out of a toast reach the composer or sidebar the toasts cover. A chat pane
 * fills the space behind the notice, so there the notice stays solid: a release back on it is a
 * change of mind, not a drop on the chat.
 */
export function passNoticeDragThrough(notice: Element) {
  const { ownerDocument } = notice;
  const root = ownerDocument.documentElement;
  return {
    /** Call before each hit test at `point`. */
    update: ({ x, y }: { x: number; y: number }) => {
      root.setAttribute(NOTICE_DRAG_ATTRIBUTE, "");
      const bounds = notice.getBoundingClientRect();
      if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return;
      const target = ownerDocument
        .elementFromPoint(x, y)
        ?.closest("[data-thread-context-drop], [data-thread-title-sidebar]");
      if (!target || target.hasAttribute("data-jones-pane-drop"))
        root.removeAttribute(NOTICE_DRAG_ATTRIBUTE);
    },
    end: () => root.removeAttribute(NOTICE_DRAG_ATTRIBUTE),
  };
}
