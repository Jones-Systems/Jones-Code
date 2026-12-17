import { useRef, type MouseEvent } from "react";

export const DOUBLE_CLICK_WINDOW_MS = 250;

export function useTimedClick(scope?: string) {
  const sequence = useRef<{
    target: HTMLElement;
    scope: string | undefined;
    at: number;
    count: number;
  } | null>(null);

  return (
    event: MouseEvent<HTMLElement>,
    onSingle: () => void,
    onDouble?: () => void,
    onTriple?: () => void,
  ) => {
    if (event.detail === 0 || (!onDouble && !onTriple)) {
      sequence.current = null;
      onSingle();
      return;
    }

    const previous = sequence.current;
    const rapid =
      previous?.target === event.currentTarget &&
      previous.scope === scope &&
      event.timeStamp >= previous.at &&
      event.timeStamp - previous.at <= DOUBLE_CLICK_WINDOW_MS;
    const count = rapid ? previous.count + 1 : 1;
    sequence.current = {
      target: event.currentTarget,
      scope,
      at: event.timeStamp,
      count,
    };
    if (count === 1) onSingle();
    else if (count === 2) onDouble?.();
    else if (count === 3) onTriple?.();
  };
}
