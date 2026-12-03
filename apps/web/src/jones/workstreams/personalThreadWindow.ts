import * as Schema from "effect/Schema";
import { readLocalStorageValue, useLocalStorage } from "../../hooks/useLocalStorage";

export const PERSONAL_THREAD_LIMITS = [5, 10, 15] as const;
export const DEFAULT_PERSONAL_THREAD_LIMIT = 5;
export type PersonalThreadLimit = number;

const PersonalThreadLimitSchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999 }));
export const isPersonalThreadLimit = Schema.is(PersonalThreadLimitSchema);

export const personalThreadLimitKey = (id: string | null) =>
  id === null
    ? "jones:workstreams:unassigned-thread-limit"
    : `jones:workstreams:thread-limit:${id}`;
export const personalThreadExpandedKey = (id: string | null) =>
  id === null
    ? "jones:workstreams:unassigned-thread-expanded"
    : `jones:workstreams:thread-expanded:${id}`;

export function usePersonalThreadWindow(id: string | null) {
  const [limit, writeLimit] = useLocalStorage(
    personalThreadLimitKey(id),
    DEFAULT_PERSONAL_THREAD_LIMIT,
    PersonalThreadLimitSchema,
  );
  const [expanded, setExpanded] = useLocalStorage(
    personalThreadExpandedKey(id),
    false,
    Schema.Boolean,
  );
  return {
    limit,
    expanded,
    setExpanded,
    setLimit(nextLimit: PersonalThreadLimit) {
      if (nextLimit === limit || !isPersonalThreadLimit(nextLimit)) return;
      writeLimit(nextLimit);
      setExpanded(false);
    },
  };
}

export function readPersonalThreadWindow(id: string | null): {
  limit: PersonalThreadLimit;
  expanded: boolean;
} {
  return {
    limit: readLocalStorageValue(
      personalThreadLimitKey(id),
      DEFAULT_PERSONAL_THREAD_LIMIT,
      PersonalThreadLimitSchema,
    ),
    expanded: readLocalStorageValue(personalThreadExpandedKey(id), false, Schema.Boolean),
  };
}

export function windowPersonalThreads<T>(
  threads: readonly T[],
  limit: PersonalThreadLimit,
  expanded: boolean,
): readonly T[] {
  return expanded || threads.length <= limit ? threads : threads.slice(0, limit);
}
