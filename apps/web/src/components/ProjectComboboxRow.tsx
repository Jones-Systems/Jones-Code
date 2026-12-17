import type { ReactNode } from "react";

/** Settings and hide show on the highlighted row; pin and optional drag handle stay at the far right. */
export function ProjectRowActions(props: {
  readonly settings?: ReactNode;
  readonly hide?: ReactNode;
  readonly pin?: ReactNode;
  readonly dragHandle?: ReactNode;
}) {
  return (
    <span className="ml-auto flex shrink-0 items-center pointer-coarse:gap-1">
      {props.settings ? (
        <span className="flex pointer-fine:invisible pointer-fine:in-data-highlighted:visible">
          {props.settings}
        </span>
      ) : null}
      {props.hide ? (
        <span className="flex pointer-fine:invisible pointer-fine:in-data-highlighted:visible">
          {props.hide}
        </span>
      ) : null}
      {props.pin ?? <span className="size-7 sm:size-6" />}
      {props.dragHandle ?? null}
    </span>
  );
}
