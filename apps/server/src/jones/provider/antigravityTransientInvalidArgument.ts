import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const BARE_INVALID_ARGUMENT_MESSAGE = "Request contains an invalid argument.";
const GO_NON_EMPTY_DETAILS = /\bDetails:\s*\[\s*(?!\])/;
const ERROR_JSON_START = /\{\s*"error"\s*:/g;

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
  if (input.httpStatus !== "400" || input.status !== "INVALID_ARGUMENT") return false;
  if (input.message.trim() !== BARE_INVALID_ARGUMENT_MESSAGE) return false;
  if (GO_NON_EMPTY_DETAILS.test(input.text)) return false;
  return !hasDetailedJsonError(input.text);
}
