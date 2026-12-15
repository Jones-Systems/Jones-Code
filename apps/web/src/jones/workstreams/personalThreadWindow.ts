import * as Schema from "effect/Schema";
import {
  isPersonalThreadAlwaysShow,
  isPersonalThreadRoutedUnseen,
  personalThreadKey,
  type PersonalThreadRef,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { readLocalStorageValue, useLocalStorage } from "../../hooks/useLocalStorage";

export const PERSONAL_THREAD_LIMITS = [5, 10, 15] as const;
const DEFAULT_PERSONAL_THREAD_LIMIT = 5;
export type PersonalThreadLimit = number;

export interface PersonalThreadWindow {
  readonly collapsed: boolean;
  readonly limit: PersonalThreadLimit;
  readonly expanded: boolean;
}

export interface RetainedPersonalThreadPeek {
  readonly workstreamId: string;
  readonly threadKey: string;
}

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

export function isInPersonalThreadWindow(index: number, window: PersonalThreadWindow): boolean {
  return !window.collapsed && (window.expanded || index < window.limit);
}

export function projectPersonalThreadWindow<T extends PersonalThreadRef>(
  threads: readonly T[],
  window: PersonalThreadWindow,
  routed?: {
    readonly state: PersonalWorkstreamsState;
    readonly retainedThreadKey: string | null;
    readonly includeRoutedUnseen?: boolean;
  },
) {
  const visibleThreads = isInPersonalThreadWindow(threads.length - 1, window)
    ? threads
    : threads.filter(
        (thread, index) =>
          isInPersonalThreadWindow(index, window) ||
          (routed !== undefined &&
            (isPersonalThreadAlwaysShow(routed.state, thread) ||
              (routed.includeRoutedUnseen !== false &&
                (isPersonalThreadRoutedUnseen(routed.state, thread) ||
                  personalThreadKey(thread) === routed.retainedThreadKey)))),
      );
  const hiddenCount = threads.length - visibleThreads.length;
  return {
    visibleThreads,
    hiddenCount,
    showMoreCount: window.collapsed ? 0 : hiddenCount,
  };
}
