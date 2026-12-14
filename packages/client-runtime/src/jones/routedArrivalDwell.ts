// oxlint-disable effecttsgo/global-timers -- Browser and native view lifecycles own this timer outside Effect.
import { THREAD_READ_DWELL_MS } from "./threadReadDwell.ts";

export interface ViewingRoutedArrival {
  readonly arrivalKey: string | null;
  readonly visible: boolean;
  readonly sessionGeneration?: string | number;
  readonly onAcknowledge: () => PromiseLike<{ readonly accepted: boolean }> | void;
}

interface Attempt {
  readonly open: number;
  readonly generation: ViewingRoutedArrival["sessionGeneration"];
  pending: boolean;
}

export function createRoutedArrivalDwell() {
  let current: ViewingRoutedArrival | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let open = 0;
  const accepted = new Set<string>();
  const attempts = new Map<string, Attempt>();

  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const schedule = () => {
    const key = current?.arrivalKey;
    if (!current?.visible || key == null || timer !== undefined || accepted.has(key)) return;
    const attempt = attempts.get(key);
    if (
      attempt &&
      attempt.generation === current.sessionGeneration &&
      (attempt.pending || attempt.open === open)
    )
      return;

    timer = setTimeout(() => {
      timer = undefined;
      const view = current;
      if (!view?.visible || view.arrivalKey !== key || accepted.has(key)) return;
      const dispatched = { open, generation: view.sessionGeneration, pending: true };
      attempts.set(key, dispatched);
      const settle = (success: boolean) => {
        if (attempts.get(key) !== dispatched) return;
        if (success) {
          attempts.delete(key);
          accepted.add(key);
        } else {
          dispatched.pending = false;
        }
        schedule();
      };
      try {
        const outcome = view.onAcknowledge();
        if (outcome)
          void Promise.resolve(outcome).then(
            ({ accepted }) => settle(accepted),
            () => settle(false),
          );
        else settle(true);
      } catch {
        settle(false);
      }
    }, THREAD_READ_DWELL_MS);
  };
  const update = (next: ViewingRoutedArrival | null) => {
    if (!next?.visible || current?.arrivalKey !== next.arrivalKey) cancel();
    // An optimistic acknowledgment can briefly remove the key from a still-open view.
    if (next?.visible && !current?.visible) open += 1;
    current = next;
    schedule();
  };

  return {
    update,
    setVisible(visible: boolean) {
      if (current) update({ ...current, visible });
    },
    dispose() {
      cancel();
      current = null;
      attempts.clear();
      accepted.clear();
    },
  };
}
