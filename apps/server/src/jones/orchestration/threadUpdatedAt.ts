import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

/**
 * Activity touches write only the thread row's `updated_at` column, so a payload's own
 * `updatedAt` can be stale. Every reader that decodes a thread payload must overlay it.
 */
export const overlayThreadUpdatedAt = <T extends { readonly updatedAt: DateTime.Utc }>(
  thread: T,
  updatedAtColumn: string,
): T => {
  const updatedAt = Option.getOrElse(DateTime.make(updatedAtColumn), () => thread.updatedAt);
  return DateTime.toEpochMillis(thread.updatedAt) === DateTime.toEpochMillis(updatedAt)
    ? thread
    : { ...thread, updatedAt };
};
