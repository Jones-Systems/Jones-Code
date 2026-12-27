import * as Schema from "effect/Schema";

// Delegation URI-encodes the parent namespace and then the whole command. A launch
// hash plus one 256-code-unit CJK key produces a 3,991-character child ID.
export const MAX_THREAD_TOOL_ID_LENGTH = 4_096;
export const ThreadToolId = Schema.NonEmptyString.check(
  Schema.isMaxLength(MAX_THREAD_TOOL_ID_LENGTH),
);

// SEND escapes that child again and appends a second key. The same example
// produces a 7,894-character dependency. Caller-supplied retry keys stay small.
export const ThreadResultId = Schema.NonEmptyString.check(
  Schema.isMaxLength(2 * MAX_THREAD_TOOL_ID_LENGTH),
);
