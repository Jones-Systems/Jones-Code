import {
  PeerSchemaDescriptor,
  peerMeetsCapabilityGate,
  type CapabilityGate,
  type DegradedDecodeItem,
  type DegradedDecodeReason,
} from "@t3tools/contracts/jones/fallback";
import * as Data from "effect/Data";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/**
 * Two-tier decoding of a peer's answer (W18 §7.4); nothing calls it yet. Tier 1, the envelope,
 * decodes exactly or fails with a typed error, never an empty success. Tier 2 reads one list item
 * or optional field at a time and lists each unreadable part in `degraded` by path.
 */

/** Top-level keys an envelope may carry. Any other key fails it. */
const ENVELOPE_KEYS: ReadonlySet<string> = new Set(["ok", "schemaVersion", "payload", "error"]);

export type PeerEnvelopeDecodeReason =
  | "not_an_object"
  | "unexpected_key"
  | "invalid_outcome"
  | "invalid_schema_version"
  | "incoherent_outcome"
  | "invalid_error"
  | "invalid_payload_frame";

/** A peer answer whose envelope does not decode. The whole answer is unusable. */
// oxlint-disable-next-line effecttsgo/prefer-schema-tagged-error -- legacy Jones error class predates schema tagged errors
export class PeerEnvelopeDecodeError extends Data.TaggedError("PeerEnvelopeDecodeError")<{
  readonly reason: PeerEnvelopeDecodeReason;
  /** The envelope key at fault, such as `schemaVersion` or `error.code`, when there is one. */
  readonly path?: string;
  readonly message: string;
}> {}

export interface PeerEnvelopeError {
  readonly code: string;
  readonly message: string;
}

export type PeerEnvelope<Payload> =
  | { readonly ok: true; readonly schemaVersion: number; readonly payload: Payload }
  | { readonly ok: false; readonly schemaVersion: number; readonly error: PeerEnvelopeError };

/** The default payload frame: any plain object, read further by the tier-2 helpers. */
export const PeerPayloadRecord = Schema.Record(Schema.String, Schema.Unknown);

const isPlainObject = (input: unknown): input is Readonly<Record<string, unknown>> => {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const prototype = Object.getPrototypeOf(input);
  return prototype === Object.prototype || prototype === null;
};

const isSchemaVersion = Schema.is(PeerSchemaDescriptor.fields.schemaVersion);
const isBlank = (value: string) => value.trim().length === 0;

const envelopeFailure = (reason: PeerEnvelopeDecodeReason, message: string, path?: string) =>
  Result.fail(
    new PeerEnvelopeDecodeError(
      path === undefined ? { reason, message } : { reason, path, message },
    ),
  );

/**
 * Tier 1: `{ ok: true, schemaVersion, payload }` or `{ ok: false, schemaVersion, error }`, no
 * other keys. Declare containers in `payloadFrame`, such as `Schema.Array(Schema.Unknown)`, so a
 * missing one fails here. Undeclared payload keys and extra `error` detail are ignored.
 */
export const decodePeerEnvelope = <
  Frame extends Schema.Decoder<unknown> = typeof PeerPayloadRecord,
>(
  raw: unknown,
  payloadFrame: Frame = PeerPayloadRecord as unknown as Frame,
): Result.Result<PeerEnvelope<Frame["Type"]>, PeerEnvelopeDecodeError> => {
  if (!isPlainObject(raw)) {
    return envelopeFailure("not_an_object", "A peer answer must be a JSON object.");
  }
  for (const key of Object.keys(raw)) {
    if (!ENVELOPE_KEYS.has(key)) {
      return envelopeFailure("unexpected_key", `The envelope has an unexpected key "${key}".`, key);
    }
  }
  const { ok, schemaVersion } = raw;
  if (typeof ok !== "boolean") {
    return envelopeFailure("invalid_outcome", "The envelope's ok must be true or false.", "ok");
  }
  if (!isSchemaVersion(schemaVersion)) {
    return envelopeFailure(
      "invalid_schema_version",
      "The envelope's schemaVersion must be a positive integer.",
      "schemaVersion",
    );
  }
  const hasPayload = Object.hasOwn(raw, "payload");
  const hasError = Object.hasOwn(raw, "error");
  if (!ok) {
    if (hasPayload || !hasError) {
      return envelopeFailure(
        "incoherent_outcome",
        "A failed answer carries an error and no payload.",
        hasPayload ? "payload" : "error",
      );
    }
    const { error } = raw;
    if (!isPlainObject(error)) {
      return envelopeFailure("invalid_error", "The envelope's error must be an object.", "error");
    }
    if (typeof error.code !== "string" || isBlank(error.code)) {
      return envelopeFailure(
        "invalid_error",
        "The envelope's error code must be a non-blank string.",
        "error.code",
      );
    }
    if (typeof error.message !== "string") {
      return envelopeFailure(
        "invalid_error",
        "The envelope's error message must be a string.",
        "error.message",
      );
    }
    return Result.succeed({
      ok: false,
      schemaVersion,
      error: { code: error.code.trim(), message: error.message },
    });
  }
  if (hasError || !hasPayload) {
    return envelopeFailure(
      "incoherent_outcome",
      "A successful answer carries a payload and no error.",
      hasError ? "error" : "payload",
    );
  }
  if (!isPlainObject(raw.payload)) {
    return envelopeFailure(
      "invalid_payload_frame",
      "The envelope's payload must be an object.",
      "payload",
    );
  }
  const frame = Schema.decodeResult(payloadFrame)(raw.payload);
  if (Result.isFailure(frame)) {
    return envelopeFailure(
      "invalid_payload_frame",
      `The payload does not match its frame: ${frame.failure.message}`,
      "payload",
    );
  }
  return Result.succeed({ ok: true, schemaVersion, payload: frame.success });
};

/** How a peer's schema version compares with this build's. */
export type PeerVersionRelation = "same" | "peer_newer" | "peer_older" | "unknown";

export interface LenientDecodeOptions {
  /**
   * The peer's version relative to this build, when known; it selects the recorded reason.
   * List items default to `newer_peer`, the usual cause of one unreadable row among readable
   * ones; optional fields default to `invalid_optional_field`. A peer known to be the same
   * version or older is never blamed on being newer.
   */
  readonly peerRelation?: PeerVersionRelation;
}

const listItemReason = (relation: PeerVersionRelation): DegradedDecodeReason =>
  relation === "same" || relation === "peer_older" ? "invalid_list_item" : "newer_peer";

const optionalFieldReason = (relation: PeerVersionRelation): DegradedDecodeReason =>
  relation === "peer_newer" ? "newer_peer" : "invalid_optional_field";

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;

const fieldPath = (basePath: string, key: string) => {
  if (!IDENTIFIER.test(key)) return `${basePath}[${JSON.stringify(key)}]`;
  return basePath === "" ? key : `${basePath}.${key}`;
};

export interface PeerListDecode<A> {
  /** The readable items, in their original order. */
  readonly items: ReadonlyArray<A>;
  /** One entry per unreadable item, at `<basePath>[<index>]`. */
  readonly degraded: ReadonlyArray<DegradedDecodeItem>;
}

/**
 * Tier 2. Decodes each item on its own. Every item is either in `items` or named in
 * `degraded`, so `items.length + degraded.length === rawItems.length`.
 */
export const decodePeerList = <Item extends Schema.Decoder<unknown>>(
  rawItems: ReadonlyArray<unknown>,
  itemSchema: Item,
  basePath: string,
  options: LenientDecodeOptions = {},
): PeerListDecode<Item["Type"]> => {
  const decodeItem = Schema.decodeResult(itemSchema);
  const reason = listItemReason(options.peerRelation ?? "unknown");
  const items: Array<Item["Type"]> = [];
  const degraded: Array<DegradedDecodeItem> = [];
  // An index loop, unlike forEach, also reads holes in a sparse array.
  for (let index = 0; index < rawItems.length; index += 1) {
    const decoded = decodeItem(rawItems[index]);
    if (Result.isSuccess(decoded)) items.push(decoded.success);
    else degraded.push({ path: `${basePath}[${index}]`, reason });
  }
  return { items, degraded };
};

export type OptionalFieldDecode<A> =
  /** The peer did not send the field. Nothing is wrong. */
  | { readonly status: "absent"; readonly value: undefined; readonly degraded: readonly [] }
  | { readonly status: "decoded"; readonly value: A; readonly degraded: readonly [] }
  /** The peer sent the field and this build cannot read it. */
  | {
      readonly status: "degraded";
      readonly value: undefined;
      readonly degraded: readonly [DegradedDecodeItem];
    };

/**
 * Tier 2. Reads one optional field of `rawRecord`. A missing key, or one set to `undefined`, is
 * absent with nothing degraded. A present value `fieldSchema` cannot decode, including `null`
 * when the schema does not accept it, becomes `undefined` and one degraded entry at
 * `<basePath>.<key>`. Only the record's own keys count.
 */
export const decodeOptionalField = <Field extends Schema.Decoder<unknown>>(
  rawRecord: Readonly<Record<string, unknown>>,
  key: string,
  fieldSchema: Field,
  basePath: string,
  options: LenientDecodeOptions = {},
): OptionalFieldDecode<Field["Type"]> => {
  const raw = Object.hasOwn(rawRecord, key) ? rawRecord[key] : undefined;
  if (raw === undefined) return { status: "absent", value: undefined, degraded: [] };
  const decoded = Schema.decodeResult(fieldSchema)(raw);
  if (Result.isSuccess(decoded)) {
    return { status: "decoded", value: decoded.success, degraded: [] };
  }
  return {
    status: "degraded",
    value: undefined,
    degraded: [
      {
        path: fieldPath(basePath, key),
        reason: optionalFieldReason(options.peerRelation ?? "unknown"),
      },
    ],
  };
};

/** Every degraded entry of several tier-2 results, in order. */
export const collectDegraded = (
  ...parts: ReadonlyArray<{ readonly degraded: ReadonlyArray<DegradedDecodeItem> }>
): ReadonlyArray<DegradedDecodeItem> => parts.flatMap((part) => part.degraded);

export interface PeerVersionSkew {
  readonly relation: PeerVersionRelation;
  readonly localSchemaVersion: number | null;
  readonly peerSchemaVersion: number | null;
  /** One plain sentence for status surfaces. Version skew is expected during rollouts. */
  readonly summary: string;
}

const isPeerSchemaDescriptor = Schema.is(PeerSchemaDescriptor);

/** Compares two advertised descriptors. Either one may be missing or unreadable. */
export const summarizeVersionSkew = (local: unknown, peer: unknown): PeerVersionSkew => {
  const localSchemaVersion = isPeerSchemaDescriptor(local) ? local.schemaVersion : null;
  const peerSchemaVersion = isPeerSchemaDescriptor(peer) ? peer.schemaVersion : null;
  const versions = { localSchemaVersion, peerSchemaVersion };
  if (peerSchemaVersion === null) {
    return {
      relation: "unknown",
      ...versions,
      summary:
        "The linked environment did not advertise a readable peer schema version, so newer request fields are left out.",
    };
  }
  if (localSchemaVersion === null) {
    return {
      relation: "unknown",
      ...versions,
      summary: `The linked environment uses peer schema ${peerSchemaVersion}; this environment's version was not given, so they are not compared.`,
    };
  }
  if (peerSchemaVersion === localSchemaVersion) {
    return {
      relation: "same",
      ...versions,
      summary: `Both environments use peer schema ${peerSchemaVersion}.`,
    };
  }
  return peerSchemaVersion > localSchemaVersion
    ? {
        relation: "peer_newer",
        ...versions,
        summary: `The linked environment uses a newer peer schema (${peerSchemaVersion}; this one uses ${localSchemaVersion}). Values this one cannot read are kept and listed.`,
      }
    : {
        relation: "peer_older",
        ...versions,
        summary: `The linked environment uses an older peer schema (${peerSchemaVersion}; this one uses ${localSchemaVersion}). Newer request fields are left out.`,
      };
};

export interface OmittedRequestField {
  readonly field: string;
  readonly requiredSchemaVersion: number;
}

export interface CapabilityNegotiation<Fields> {
  /** The request fields to send. */
  readonly fields: Fields;
  /** Each gated field that had a value and was left out, in request order. */
  readonly omitted: ReadonlyArray<OmittedRequestField>;
  readonly skew: PeerVersionSkew;
}

/**
 * Leaves out each field in `requiredCapabilities` that the peer's descriptor does not reach.
 * A missing or unreadable descriptor reaches no gate. Ungated fields pass through unchanged.
 *
 * Leaving a field out changes the request. Gate only fields whose absence the peer handles as
 * before; when a request depends on a gated field, check `omitted` and do not send it.
 */
export const negotiateCapabilityFields = <
  Fields extends Readonly<Record<string, unknown>>,
  Gated extends keyof Fields & string,
>(
  peerDescriptor: unknown,
  requiredCapabilities: { readonly [Key in Gated]: CapabilityGate },
  requestFields: Fields,
  localDescriptor?: PeerSchemaDescriptor,
): CapabilityNegotiation<Omit<Fields, Gated> & Partial<Pick<Fields, Gated>>> => {
  const gates: Readonly<Record<string, CapabilityGate>> = requiredCapabilities;
  const fields: Record<string, unknown> = {};
  const omitted: Array<OmittedRequestField> = [];
  for (const [field, value] of Object.entries(requestFields)) {
    const gate = Object.hasOwn(gates, field) ? gates[field] : undefined;
    if (gate !== undefined && !peerMeetsCapabilityGate(peerDescriptor, gate)) {
      if (value !== undefined) omitted.push({ field, requiredSchemaVersion: gate.schemaVersion });
      continue;
    }
    fields[field] = value;
  }
  return {
    fields: fields as Omit<Fields, Gated> & Partial<Pick<Fields, Gated>>,
    omitted,
    skew: summarizeVersionSkew(localDescriptor, peerDescriptor),
  };
};
