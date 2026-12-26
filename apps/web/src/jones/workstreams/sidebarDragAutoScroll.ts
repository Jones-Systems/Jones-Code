type Point = { x: number; y: number };

/** Paired with the rule in sidebarAppearance.workstreams.css. */
const layoutAttribute = "data-jones-drag-scrolling";
/** Speeds in CSS pixels per second. */
const EDGE_SPEED = 2000;
const MAX_SPEED = 5000;
/** Time constant for easing toward a new speed, so sparse drag events do not step the motion. */
const EASE_MS = 70;
/** Long frames still cover their distance, up to a stall that would read as a jump. */
const MAX_FRAME_MS = 64;

/**
 * Keep hit testing current as rows move beneath a stationary drag pointer. Speed ramps up through
 * the edge zone, then keeps climbing the farther the pointer goes past the edge.
 *
 * `nativeDrag` is for HTML drags. Chromium also scrolls those itself in a narrow belt along the
 * edge, so each frame writes our own position over that second scroll instead of adding to it.
 */
export function createSidebarDragAutoScroll(
  source: HTMLElement,
  onScroll: (point: Point) => void,
  { nativeDrag = false }: { nativeDrag?: boolean } = {},
) {
  const viewport = source.closest<HTMLElement>(
    '[data-slot="scroll-area-viewport"], [data-jones-popout-workstream-sidebar]',
  );
  const view = source.ownerDocument.defaultView!;
  let point: Point | null = null;
  let frame: number | null = null;
  let previousTime: number | null = null;
  let speed = 0;
  let position = 0;

  /**
   * Offscreen cards hold an estimated height until they come near, so a wrapped title pushes the
   * list down mid-scroll. Lay every card out once, when scrolling first starts, and keep the rows
   * under the pointer where they are.
   */
  const layOutCards = () => {
    if (!viewport || viewport.hasAttribute(layoutAttribute)) return;
    const { top } = viewport.getBoundingClientRect();
    let anchor: { card: Element; top: number } | null = null;
    for (const card of viewport.querySelectorAll("[data-jones-sidebar-card]")) {
      const bounds = card.getBoundingClientRect();
      if (bounds.height > 0 && bounds.bottom > top) {
        anchor = { card, top: bounds.top };
        break;
      }
    }
    viewport.setAttribute(layoutAttribute, "");
    if (anchor) viewport.scrollTop += anchor.card.getBoundingClientRect().top - anchor.top;
  };
  const targetSpeed = () => {
    if (!viewport || !point) return 0;
    const bounds = viewport.getBoundingClientRect();
    if (point.x < bounds.left || point.x > bounds.right) return 0;
    const edge = Math.min(80, bounds.height / 4);
    if (edge <= 0) return 0;
    const ramp = (past: number, room: number) => {
      if (past <= 0) return EDGE_SPEED * ((past + edge) / edge) ** 2;
      // Reach full speed within the window space that exists beyond this edge.
      const range = Math.min(160, Math.max(40, room));
      return EDGE_SPEED + (MAX_SPEED - EDGE_SPEED) * Math.min(1, past / range);
    };
    if (point.y < bounds.top + edge && viewport.scrollTop > 0)
      return -ramp(bounds.top - point.y, bounds.top);
    if (
      point.y > bounds.bottom - edge &&
      viewport.scrollTop < viewport.scrollHeight - viewport.clientHeight
    )
      return ramp(point.y - bounds.bottom, view.innerHeight - bounds.bottom);
    return 0;
  };
  const stop = () => {
    if (frame !== null) view.cancelAnimationFrame(frame);
    frame = null;
    previousTime = null;
    speed = 0;
  };
  const tick = (time: number) => {
    frame = null;
    const target = targetSpeed();
    if (!viewport || !point || target === 0) {
      stop();
      return;
    }
    layOutCards();
    const before = viewport.scrollTop;
    // Keep the fraction the browser rounds away, but follow any scroll that was not ours.
    if (previousTime === null || (!nativeDrag && Math.abs(before - position) > 1)) {
      position = before;
    }
    const elapsed = previousTime === null ? 16 : Math.min(MAX_FRAME_MS, time - previousTime);
    previousTime = time;
    if (speed * target < 0) speed = 0;
    speed += (target - speed) * (1 - Math.exp(-elapsed / EASE_MS));
    position = Math.min(
      viewport.scrollHeight - viewport.clientHeight,
      Math.max(0, position + (speed * elapsed) / 1000),
    );
    viewport.scrollTop = position;
    if (viewport.scrollTop !== before) onScroll(point);
    frame = view.requestAnimationFrame(tick);
  };
  return {
    move(next: Point) {
      point = next;
      if (targetSpeed() === 0) stop();
      else if (frame === null) frame = view.requestAnimationFrame(tick);
    },
    dispose() {
      stop();
      // Cards remember the height they were laid out at, so this does not move the list.
      viewport?.removeAttribute(layoutAttribute);
    },
  };
}
