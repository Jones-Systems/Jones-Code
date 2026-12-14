import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const BARE_INVALID_ARGUMENT_MESSAGE = "Request contains an invalid argument.";
const GO_NON_EMPTY_DETAILS = /\bDetails:\s*\[\s*(?!\])/;
const ERROR_JSON_START = /\{\s*"error"\s*:/g;
const KNOWN_GRPC_STATUSES = new Set([
  "ABORTED",
  "ALREADY_EXISTS",
  "CANCELLED",
  "DATA_LOSS",
  "DEADLINE_EXCEEDED",
  "FAILED_PRECONDITION",
  "INTERNAL",
  "INVALID_ARGUMENT",
  "NOT_FOUND",
  "OUT_OF_RANGE",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "UNAUTHENTICATED",
  "UNAVAILABLE",
  "UNIMPLEMENTED",
  "UNKNOWN",
]);

const decodeJsonError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.optionalKey(Schema.Number),
        status: Schema.optionalKey(Schema.String),
        message: Schema.optionalKey(Schema.String),
        details: Schema.optionalKey(Schema.Array(Schema.Unknown)),
      }),
    }),
  ),
);

function balancedJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return undefined;
}

function hasDetailedJsonError(text: string): boolean {
  for (const match of text.matchAll(ERROR_JSON_START)) {
    const json = balancedJsonObject(text, match.index);
    // A truncated or unparseable JSON body may carry validation details past the buffer cap.
    if (json === undefined) return true;
    const decoded = Option.getOrUndefined(decodeJsonError(json));
    if (decoded === undefined) return true;
    const { details, message } = decoded.error;
    if (details !== undefined && details.length > 0) return true;
    if (message !== undefined && message.trim() !== BARE_INVALID_ARGUMENT_MESSAGE) return true;
  }
  return false;
}

/**
 * In protobuf-encoded Antigravity step blobs, a string field's single-byte varint length prefix
 * immediately precedes the status string. For 65–90 byte messages (including the 66-byte
 * `INVALID_ARGUMENT (code 400): Request contains an invalid argument.`, length `0x42` = `'B'`),
 * that length byte is an ASCII `[A-Z_]` character and gets absorbed into the captured status name.
 * Strip that leading length byte only when it immediately follows a protobuf tag control byte.
 */
export function normalizeAntigravityErrorStatus(
  status: string | undefined,
  text: string,
): string | undefined {
  if (status === undefined || status.length <= 1 || KNOWN_GRPC_STATUSES.has(status)) {
    return status;
  }
  const candidate = status.slice(1);
  if (!KNOWN_GRPC_STATUSES.has(candidate)) return status;
  const needle = `${status} (code `;
  let offset = text.indexOf(needle);
  while (offset !== -1) {
    if (offset > 0 && text.charCodeAt(offset - 1) < 0x20) return candidate;
    offset = text.indexOf(needle, offset + 1);
  }
  return status;
}

/**
 * Antigravity's Google backend intermittently aborts mid-turn streaming responses with a bare
 * HTTP 400 `INVALID_ARGUMENT: Request contains an invalid argument.` and no field-level details.
 * Resuming the same session succeeds immediately, so once the model has already answered in this
 * turn, treat that bare error as transient and auto-resume like mid-turn 404s.
 */
export function isTransientAntigravityInvalidArgument(input: {
  readonly httpStatus: string | undefined;
  readonly status: string | undefined;
  readonly message: string;
  readonly text: string;
  readonly reachedModel: boolean;
}): boolean {
  if (!input.reachedModel) return false;
  const normalizedStatus = normalizeAntigravityErrorStatus(input.status, input.text);
  if (input.httpStatus !== "400" || normalizedStatus !== "INVALID_ARGUMENT") return false;
  if (input.message.trim() !== BARE_INVALID_ARGUMENT_MESSAGE) return false;
  if (GO_NON_EMPTY_DETAILS.test(input.text)) return false;
  return !hasDetailedJsonError(input.text);
}
