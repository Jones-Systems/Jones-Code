import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { pictureNumberOf } from "@t3tools/shared/jones/pictureNumbers";
import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import { environmentServerConfigsAtom } from "../../state/server";

/** An older server drops the numbers, so its agent would not know which picture one means. */
export function usePictureNumbersReachAgent(environmentId: EnvironmentId): boolean {
  const config = useAtomValue(environmentServerConfigsAtom).get(environmentId);
  return !config || config.environment.capabilities.pictureNumbers === true;
}

/** The picture's number, over its bottom right corner. Taps go through to the picture. */
export function PictureNumberBadge({
  picture,
  size = "default",
  className,
}: {
  readonly picture: object;
  readonly size?: "default" | "small";
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const number = pictureNumberOf(picture);
  if (number === undefined) return null;
  return (
    <span
      role="img"
      aria-label={gt`Picture ${{ number }}`}
      data-picture-number={number}
      className={cn(
        // A light ring around a dark disc stays readable on any picture.
        "pointer-events-none absolute flex items-center justify-center rounded-full bg-black/80 font-semibold text-white tabular-nums ring-1 ring-white/80",
        size === "small"
          ? "right-0.5 bottom-0.5 h-3.5 min-w-3.5 px-0.5 text-3xs"
          : "right-1 bottom-1 h-4.5 min-w-4.5 px-1 text-2xs",
        className,
      )}
    >
      {number}
    </span>
  );
}
