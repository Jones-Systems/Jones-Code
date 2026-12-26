import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentSessionPrincipalShape } from "@t3tools/contracts/environmentHttp";
import {
  ThreadRegistrySnapshot,
  ThreadRegistryComposedSnapshot,
  ThreadRegistryWorkstreams,
  ThreadRegistryEvents,
  ThreadRegistryAssociationPayload,
  ThreadRegistryLabelPayload,
  ThreadRegistryMutationReceipt,
  type ThreadRegistryThread,
  type ThreadRegistryComposedThread,
} from "@t3tools/contracts/threadRegistry";
import {
  acknowledgesVoiceReviewAction,
  VoiceReviewRecentList,
  VoiceReviewRecentEntry,
  VoiceReviewDirectDeliveryReceipt,
  VoiceReviewQueueDeliveryLinks,
  VoiceReviewDiagnostics,
  VoiceReviewDraft,
  VoiceReviewDraftList,
  VoiceReviewMutationResult,
  VoiceReviewRevisionPayload,
  VoiceReviewEditSavePayload,
  VoiceReviewEditCancelPayload,
  VoiceReviewSendOptions,
  VoiceReviewSendReviewedPayload,
  VoiceReviewSendReviewedResult,
  VoiceReviewHoldSettings,
  VoiceReviewHoldSettingsPayload,
  VoiceReviewNotConfiguredError,
  VoiceReviewForbiddenError,
  VoiceReviewNotFoundError,
  VoiceReviewConflictError,
  VoiceReviewUnavailableError,
  VoiceReviewError,
  type VoiceReviewAction,
  type VoiceReviewMutationPayload,
} from "@t3tools/contracts/voiceReview";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect FileSystem OpenFlag cannot express numeric O_NOFOLLOW | O_NONBLOCK credential guards.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- native descriptors preserve guarded open, fstat, bounded read, and finally close on the same credential file.
import * as NodeFSP from "node:fs/promises";
import {
  ignoredLegacyVoiceReviewVariables,
  voiceReviewConfigFromEnv,
  voiceReviewNativeBindingFromEnv,
  type VoiceReviewConfig,
  type VoiceReviewNativeBinding,
} from "./config.ts";
import {
  makeVoiceReviewCompositionFactory,
  type VoiceReviewCompositionFactory,
} from "./composition.ts";

export const VOICE_REVIEW_MAX_REQUEST_BYTES = 610_000;
const MAX_RESPONSE_BYTES = 24_000_000;
const MAX_DIAGNOSTICS_RESPONSE_BYTES = 2_000_000;
const REQUEST_TIMEOUT_MS = 10_000;
// Receipt lookups get their own budget after the recent read, and the whole read stays under 13 s.
const RECEIPT_LOOKUP_BUDGET_MS = 4_000;
const RECENT_READ_TOTAL_MS = 13_000;
const MAX_RECEIPT_LOOKUPS = 50;
const missingBrokerRoute = Symbol("missingBrokerRoute");
const Token = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4096),
  Schema.isPattern(/^[\x21-\x7e]+$/),
);

const decodeToken = Schema.decodeUnknownSync(Token);
const decodeVoiceReviewDraft = Schema.decodeUnknownSync(VoiceReviewDraft);
const decodeVoiceReviewDraftOption = Schema.decodeUnknownOption(VoiceReviewDraft);
// Lists decode their items one at a time, so one unreadable item cannot fail the whole read.
const decodeBrokerDraftList = Schema.decodeUnknownSync(
  Schema.Struct({
    ...VoiceReviewDraftList.fields,
    drafts: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(200)),
  }),
);
const decodeVoiceReviewMutationResult = Schema.decodeUnknownSync(VoiceReviewMutationResult);
const decodeVoiceReviewEditSavePayload = Schema.decodeUnknownSync(VoiceReviewEditSavePayload);
const decodeVoiceReviewEditCancelPayload = Schema.decodeUnknownSync(VoiceReviewEditCancelPayload);
const decodeVoiceReviewRevisionPayload = Schema.decodeUnknownSync(VoiceReviewRevisionPayload);
const decodeVoiceReviewSendOptions = Schema.decodeUnknownSync(VoiceReviewSendOptions);
const decodeVoiceReviewSendReviewedPayload = Schema.decodeUnknownSync(
  VoiceReviewSendReviewedPayload,
);
const decodeVoiceReviewSendReviewedResult = Schema.decodeUnknownSync(VoiceReviewSendReviewedResult);
const decodeVoiceReviewHoldSettingsOption = Schema.decodeUnknownOption(VoiceReviewHoldSettings);
/** A settings answer counts only when it decodes and names this server's configured source. */
const sourceHoldSettings = (raw: unknown, sourceId: string) => {
  const settings = decodeVoiceReviewHoldSettingsOption(raw);
  if (Option.isNone(settings) || settings.value.source_id !== sourceId)
    throw new VoiceReviewUnavailableError({});
  return settings.value;
};
const decodeVoiceReviewHoldSettingsPayload = Schema.decodeUnknownSync(
  VoiceReviewHoldSettingsPayload,
);
const isVoiceReviewNotFoundError = Schema.is(VoiceReviewNotFoundError);
const isVoiceReviewConflictError = Schema.is(VoiceReviewConflictError);
const isVoiceReviewForbiddenError = Schema.is(VoiceReviewForbiddenError);
const decodeDeliveryLinks = Schema.decodeUnknownSync(VoiceReviewQueueDeliveryLinks);
const CommandDelivery = Schema.Struct({
  id: Schema.String,
  queue_request_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  payload_hash: Schema.optionalKey(Schema.String),
  queue_payload_sha256: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  ),
  destination: Schema.optionalKey(
    Schema.Struct({
      backend: Schema.String,
      instance: Schema.String,
      thread_id: Schema.NullOr(Schema.String),
      project_id: Schema.NullOr(Schema.String),
    }),
  ),
  direct_delivery_receipt: Schema.optionalKey(Schema.Unknown),
}).check(
  Schema.makeFilter(
    (delivery) =>
      (delivery.queue_request_id == null && "direct_delivery_receipt" in delivery) ||
      (delivery.queue_request_id !== undefined &&
        delivery.payload_hash !== undefined &&
        delivery.destination !== undefined),
  ),
);
const decodeDirectDeliveryReceipt = Schema.decodeUnknownOption(VoiceReviewDirectDeliveryReceipt);
const decodeCommand = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.String,
    source_id: Schema.String,
    deliveries: Schema.Array(CommandDelivery).check(Schema.isMaxLength(200)),
  }),
);

type RetentionSubject = {
  readonly draft: Pick<VoiceReviewDraft, "state" | "server_now" | "expires_at">;
  readonly text_state?: VoiceReviewRecentEntry["text_state"];
};

function parseBrokerTimestamp(timestamp: string): number {
  const local = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(
    timestamp,
  )?.[1];
  if (local === undefined) return NaN;
  // Validate the calendar and time before applying the offset. Date.parse can roll invalid days forward.
  const calendar = Date.parse(`${local}Z`);
  if (
    !Number.isFinite(calendar) ||
    DateTime.formatIso(DateTime.makeUnsafe(calendar)).slice(0, 19) !== local
  )
    return NaN;
  return Date.parse(timestamp);
}

/** The wire timestamps are tolerant strings. Retention requires a usable broker clock. */
const textRetentionState = (
  { draft, text_state = "available" }: RetentionSubject,
  brokerNow: number,
): VoiceReviewRecentEntry["text_state"] => {
  if (draft.state === "deleted" || draft.state === "expired") return draft.state;
  if (text_state !== "available") return text_state;
  const expiresAt = parseBrokerTimestamp(draft.expires_at);
  const draftNow = parseBrokerTimestamp(draft.server_now);
  if (!Number.isFinite(brokerNow) || !Number.isFinite(draftNow) || !Number.isFinite(expiresAt))
    return "unavailable";
  return Math.max(brokerNow, draftNow) >= expiresAt ? "expired" : "available";
};

const isPastTextRetention = (subject: RetentionSubject, brokerNow: number): boolean =>
  textRetentionState(subject, brokerNow) !== "available";

const projectDraftText = (draft: VoiceReviewDraft, brokerNow: number): VoiceReviewDraft =>
  isPastTextRetention({ draft }, brokerNow) ? { ...draft, text: null } : draft;

const projectRecentText = (entry: VoiceReviewRecentEntry, brokerNow: number) => {
  const textState = textRetentionState(entry, brokerNow);
  if (textState === "available" && entry.text !== null) return entry;
  const { direct_delivery_receipts: _withheldReceipts, ...retained } = entry;
  return {
    ...retained,
    text: null,
    original_source_text: null,
    text_origin: null,
    text_state: textState === "available" ? ("unavailable" as const) : textState,
    draft: { ...entry.draft, text: null },
  };
};

/**
 * Whether queue delivery links are withheld once text retention ends. This is the policy the link
 * sites use; it follows the fact today. Diagnostics use the fact directly, so changing this policy
 * never releases manifest text.
 */
const withholdsLinksAfterRetention = (
  entry: Pick<VoiceReviewRecentEntry, "draft" | "text_state">,
  brokerNow: number,
): boolean => isPastTextRetention(entry, brokerNow);

const DiagnosticsBrokerBody = Schema.Struct({
  ...VoiceReviewDiagnostics.fields,
  jobs: Schema.Array(Schema.Unknown),
});
const decodeDiagnosticsBrokerBody = Schema.decodeUnknownSync(DiagnosticsBrokerBody);
const decodeDiagnosticsJobOption = Schema.decodeUnknownOption(
  VoiceReviewDiagnostics.fields.jobs.value,
);
type DiagnosticsJob = VoiceReviewDiagnostics["jobs"][number];
const MAX_DIAGNOSTICS_JOBS = 50;
const MAX_PROJECTED_KEYS = 32;
const MAX_MANIFEST_STRING_LENGTH = 256;
const PROJECTED_KEY = /^[A-Za-z0-9_.:-]{1,64}$/;
/**
 * Manifest keys whose string values are routing metadata, not prompt text. Every other string is
 * withheld. An excerpt would need its own entry here, gated by `isPastTextRetention`.
 */
const MANIFEST_STRING_KEYS: ReadonlySet<string> = new Set([
  "schema",
  "version",
  "kind",
  "provider",
  "model",
  "effort",
  "route",
  "language",
]);
const projectRecord = (
  record: Readonly<Record<string, unknown>>,
  keep: (key: string, value: unknown) => boolean,
): { readonly value: Record<string, unknown>; readonly dropped: boolean } => {
  const value: Record<string, unknown> = {};
  let kept = 0;
  let dropped = false;
  for (const [key, item] of Object.entries(record)) {
    if (kept >= MAX_PROJECTED_KEYS || !PROJECTED_KEY.test(key) || !keep(key, item)) {
      dropped = true;
      continue;
    }
    value[key] = item;
    kept++;
  }
  return { value, dropped };
};
const keepManifestValue = (key: string, value: unknown) =>
  value === null ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value)) ||
  (typeof value === "string" &&
    MANIFEST_STRING_KEYS.has(key) &&
    value.length <= MAX_MANIFEST_STRING_LENGTH);
const keepUsageValue = (_key: string, value: unknown) =>
  typeof value === "number" && Number.isFinite(value);

/**
 * Diagnostics carry scalar manifest fields and numeric usage only. Past text retention the manifest
 * and input digest are withheld entirely. Each withholding is reported in `unavailable`.
 */
const projectDiagnosticsJobs = (
  rawJobs: readonly unknown[],
  pastRetention: boolean,
): { readonly jobs: DiagnosticsJob[]; readonly unavailable: ReadonlySet<string> } => {
  const unavailable = new Set<string>();
  if (rawJobs.length > MAX_DIAGNOSTICS_JOBS) unavailable.add("jobs");
  const jobs: DiagnosticsJob[] = [];
  for (const raw of rawJobs.slice(0, MAX_DIAGNOSTICS_JOBS)) {
    const decoded = decodeDiagnosticsJobOption(raw);
    if (Option.isNone(decoded)) {
      unavailable.add("jobs");
      continue;
    }
    const job = decoded.value;
    let manifest: Record<string, unknown> = {};
    if (pastRetention) {
      if (Object.keys(job.manifest).length > 0 || job.input_digest !== "")
        unavailable.add("manifest");
    } else {
      const projected = projectRecord(job.manifest, keepManifestValue);
      if (projected.dropped) unavailable.add("manifest_detail");
      manifest = projected.value;
    }
    const usage = projectRecord(job.usage, keepUsageValue);
    if (usage.dropped) unavailable.add("usage_detail");
    jobs.push({
      ...job,
      input_digest: pastRetention ? "" : job.input_digest,
      manifest,
      usage: usage.value,
    });
  }
  return { jobs, unavailable };
};

const unavailableLinks = (
  reason: Exclude<VoiceReviewQueueDeliveryLinks["reason"], null>,
): VoiceReviewQueueDeliveryLinks => ({ status: "unavailable", reason, deliveries: [] });

const readToken = async (path: string): Promise<string> => {
  const file = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.size > 4096 ||
      (info.mode & 0o077) !== 0 ||
      process.getuid === undefined ||
      info.uid !== process.getuid()
    )
      throw new VoiceReviewUnavailableError({});
    const buffer = Buffer.alloc(4097);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 4096) throw new VoiceReviewUnavailableError({});
    return decodeToken(buffer.subarray(0, bytesRead).toString("utf8").trim());
  } finally {
    await file.close();
  }
};

const boundedJson = async (response: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<unknown> => {
  const size = response.headers.get("content-length");
  if (size !== null && (!/^\d+$/.test(size) || Number(size) > maxBytes)) {
    await response.body?.cancel();
    throw new VoiceReviewUnavailableError({});
  }
  if (!response.body) throw new VoiceReviewUnavailableError({});
  const reader = response.body.getReader();
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maxBytes) throw new VoiceReviewUnavailableError({});
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
};

const isMissingBrokerRoute = async (response: Response): Promise<boolean> => {
  // FastAPI's unmatched route has this body. The broker's draft and grant errors use other details.
  const body = await boundedJson(response, 1024).catch(() => undefined);
  return (
    typeof body === "object" &&
    body !== null &&
    "detail" in body &&
    body.detail === "Not Found" &&
    Object.keys(body).length === 1
  );
};

const draftPath = (id: string) => `/v1/prompt-review/drafts/${encodeURIComponent(id)}`;
const holdSettingsPath = (trusted: VoiceReviewConfig) =>
  `/v1/prompt-review/settings?source_id=${encodeURIComponent(trusted.source_id)}`;

export interface VoiceReviewThreadIdentity {
  readonly source_instance_id: string;
  readonly native_thread_id: string;
}
export type VoiceReviewPersonalMembership = NonNullable<
  ThreadRegistryComposedThread["personal_memberships"]
>[number];

export interface VoiceReviewResolvedPage {
  readonly identities: ReadonlyMap<string, VoiceReviewThreadIdentity>;
  readonly memberships: readonly VoiceReviewPersonalMembership[];
}

export type VoiceReviewNativeReadPort =
  | {
      readonly identities: (
        threads: readonly ThreadRegistryThread[],
      ) => ReadonlyMap<string, VoiceReviewThreadIdentity>;
      readonly read: (
        principal: EnvironmentSessionPrincipalShape,
        identities: readonly VoiceReviewThreadIdentity[],
      ) => Promise<readonly VoiceReviewPersonalMembership[]>;
    }
  | {
      readonly resolvePage: (
        principal: EnvironmentSessionPrincipalShape,
        threads: readonly ThreadRegistryThread[],
        limit: number,
      ) => Promise<VoiceReviewResolvedPage>;
    };
const decodeThreadRegistryMutationReceipt = Schema.decodeUnknownSync(ThreadRegistryMutationReceipt);
const decodeBrokerRecentList = Schema.decodeUnknownSync(
  Schema.Struct({
    ...VoiceReviewRecentList.fields,
    entries: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(200)),
  }),
);
// The omission is this server's own annotation, so a broker-sent value is never decoded or kept.
const { queue_delivery_omission: _brokerOmission, ...brokerRecentEntryFields } =
  VoiceReviewRecentEntry.fields;
const decodeVoiceReviewRecentEntryOption = Schema.decodeUnknownOption(
  Schema.Struct(brokerRecentEntryFields),
);
/**
 * A broker's direct receipt this server cannot read (a newer failure category, say) is reported
 * as an unknown outcome instead of being dropped, so its siblings never read as a complete
 * success. Readable receipts pass through unchanged.
 */
const unreadableReceiptsAsUnknown = (raw: unknown): unknown => {
  if (typeof raw !== "object" || raw === null || !("direct_delivery_receipts" in raw)) return raw;
  const receipts = raw.direct_delivery_receipts;
  if (!Array.isArray(receipts)) return raw;
  return {
    ...raw,
    direct_delivery_receipts: receipts.map((receipt: unknown) =>
      Option.isSome(decodeDirectDeliveryReceipt(receipt))
        ? receipt
        : { failureCategory: "dispatch_outcome_unknown" },
    ),
  };
};
const decodeThreadRegistrySnapshot = Schema.decodeUnknownSync(ThreadRegistrySnapshot);
const decodeThreadRegistryComposedSnapshot = Schema.decodeSync(ThreadRegistryComposedSnapshot);
const decodeThreadRegistryWorkstreams = Schema.decodeUnknownSync(ThreadRegistryWorkstreams);
const decodeThreadRegistryEvents = Schema.decodeUnknownSync(ThreadRegistryEvents);
const decodeThreadRegistryAssociationPayload = Schema.decodeSync(ThreadRegistryAssociationPayload);
const decodeThreadRegistryLabelPayload = Schema.decodeSync(ThreadRegistryLabelPayload);
const decodeVoiceReviewDiagnostics = Schema.decodeUnknownSync(VoiceReviewDiagnostics);

const monotonicMilliseconds = (clock: Clock.Clock) => () =>
  Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);

export const makeVoiceReviewBridge = (
  config: VoiceReviewConfig | null,
  fetcher: typeof fetch = globalThis.fetch,
  native?: VoiceReviewNativeReadPort,
  now = monotonicMilliseconds(Clock.Clock.defaultValue()),
) => {
  const authorize = (principal: EnvironmentSessionPrincipalShape, mutation: boolean) => {
    if (config === null) throw new VoiceReviewNotConfiguredError({});
    if (
      !principal.scopes.has(mutation ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope)
    ) {
      throw new VoiceReviewForbiddenError({});
    }
    return config;
  };
  const request = async (
    trusted: VoiceReviewConfig,
    path: string,
    payload?: unknown,
    options?: {
      readonly token?: string;
      readonly receiptSignal?: AbortSignal;
      readonly allowMissingRoute?: boolean;
      readonly reportForbidden?: boolean;
      readonly maxResponseBytes?: number;
      readonly method?: "PUT";
      /** Only 409 is a stale revision; any other rejection is reported as unavailable. */
      readonly conflictOnlyOn409?: boolean;
    },
  ) => {
    const receiptSignal = options?.receiptSignal;
    const controller = new AbortController();
    // oxlint-disable-next-line effecttsgo/global-timers -- native fetch deadline; cleared on every completion.
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const token = options?.token ?? (await readToken(trusted.reviewer_token_file));
      receiptSignal?.throwIfAborted();
      const body = payload === undefined ? undefined : JSON.stringify(payload);
      if (body !== undefined && Buffer.byteLength(body) > VOICE_REVIEW_MAX_REQUEST_BYTES) {
        throw new VoiceReviewConflictError({});
      }
      const response = await fetcher(`${trusted.broker_url}${path}`, {
        method: options?.method ?? (body === undefined ? "GET" : "POST"),
        redirect: "error",
        cache: "no-store",
        signal:
          receiptSignal === undefined
            ? controller.signal
            : AbortSignal.any([controller.signal, receiptSignal]),
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body }),
      });
      if (!response.ok) {
        if (options?.allowMissingRoute && response.status === 404) {
          if (await isMissingBrokerRoute(response)) return missingBrokerRoute;
          throw new VoiceReviewNotFoundError({});
        }
        await response.body?.cancel();
        if (response.status === 403 && (receiptSignal !== undefined || options?.reportForbidden))
          throw new VoiceReviewForbiddenError({});
        if (response.status === 404) throw new VoiceReviewNotFoundError({});
        if (response.status === 409 || response.status === 422 || response.status === 400) {
          if (options?.conflictOnlyOn409 && response.status !== 409)
            throw new VoiceReviewUnavailableError({});
          if (options?.allowMissingRoute) throw new VoiceReviewUnavailableError({});
          // A read sends no revision, so a rejected read is not a draft conflict.
          if (body === undefined && response.status !== 409)
            throw new VoiceReviewUnavailableError({});
          throw new VoiceReviewConflictError({});
        }
        throw new VoiceReviewUnavailableError({});
      }
      return await boundedJson(response, options?.maxResponseBytes);
    } catch (error) {
      if (
        isVoiceReviewNotFoundError(error) ||
        isVoiceReviewConflictError(error) ||
        isVoiceReviewForbiddenError(error) ||
        (receiptSignal !== undefined && error instanceof SyntaxError)
      )
        throw error;
      throw new VoiceReviewUnavailableError({});
    } finally {
      clearTimeout(timeout);
    }
  };
  const enrichRecent = async (
    trusted: VoiceReviewConfig,
    entries: readonly VoiceReviewRecentEntry[],
    brokerNow: number,
    deadline: number,
    token: string,
  ): Promise<readonly VoiceReviewRecentEntry[]> => {
    // The omission annotates each existing branch; the retention conditions themselves are unchanged.
    // A broker result governs its own entry and prevents a legacy read for the same command.
    const advertisedCommands = new Set<string>();
    for (const entry of entries) {
      if (entry.queue_delivery_links === undefined) continue;
      if (entry.command_id !== null) advertisedCommands.add(entry.command_id);
      if (entry.draft.command_id !== null) advertisedCommands.add(entry.draft.command_id);
    }
    const projected = entries.map((original): VoiceReviewRecentEntry => {
      const { command_id: id, queue_delivery_links: embedded, draft } = original;
      const { direct_delivery_receipts: direct, ...base } = original;
      const bound =
        draft.state === "released" && id !== null && id === draft.command_id && id === draft.id;
      const entry =
        direct && bound && !withholdsLinksAfterRetention(original, brokerNow)
          ? { ...base, direct_delivery_receipts: direct }
          : base;
      const annotated = { ...entry, queue_delivery_omission: "none" as const };
      if (embedded !== undefined) {
        if (embedded?.status !== "ready") return annotated;
        if (withholdsLinksAfterRetention(entry, brokerNow))
          return {
            ...entry,
            queue_delivery_links: null,
            queue_delivery_omission: "text_retention" as const,
          };
        if (!bound)
          return { ...annotated, queue_delivery_links: unavailableLinks("invalid_receipt") };
        return annotated;
      }
      if (id === null)
        return {
          ...entry,
          queue_delivery_links: null,
          queue_delivery_omission: "no_command" as const,
        };
      const withheld = withholdsLinksAfterRetention(entry, brokerNow);
      if (withheld || advertisedCommands.has(id))
        return {
          ...entry,
          queue_delivery_links: unavailableLinks("source_unavailable"),
          queue_delivery_omission: withheld ? ("text_retention" as const) : ("none" as const),
        };
      return annotated;
    });

    const links = new Map<string, VoiceReviewQueueDeliveryLinks>();
    const directReceipts = new Map<string, readonly VoiceReviewDirectDeliveryReceipt[]>();
    const commands = Array.from(
      new Set(
        projected.flatMap((entry) =>
          entry.queue_delivery_links === undefined && entry.command_id !== null
            ? [entry.command_id]
            : [],
        ),
      ),
    );
    // Only commands beyond the lookup cap are "limit"; a selected lookup that never answers is
    // "source_unavailable", and a result that arrives is kept.
    const selected = commands.slice(0, MAX_RECEIPT_LOOKUPS);
    for (const id of commands.slice(MAX_RECEIPT_LOOKUPS)) links.set(id, unavailableLinks("limit"));
    for (const id of selected) links.set(id, unavailableLinks("source_unavailable"));
    const remaining = Math.max(0, deadline - now());
    if (selected.length > 0 && remaining > 0) {
      const controller = new AbortController();
      let expire: () => void = () => undefined;
      const expired = new Promise<void>((resolve) => {
        expire = resolve;
      });
      // oxlint-disable-next-line effecttsgo/global-timers -- one overall receipt-enrichment deadline, cleared after workers finish or abort.
      const timeout = setTimeout(() => {
        controller.abort();
        expire();
      }, remaining);
      let cursor = 0;
      const worker = async () => {
        while (cursor < selected.length && !controller.signal.aborted && now() < deadline) {
          const id = selected[cursor++];
          if (id === undefined) return;
          if (id.length === 0 || id.length > 512) {
            links.set(id, unavailableLinks("invalid_receipt"));
            continue;
          }
          let raw: unknown;
          try {
            raw = await request(trusted, `/v1/commands/${encodeURIComponent(id)}`, undefined, {
              receiptSignal: controller.signal,
              token,
            });
          } catch (error) {
            if (!controller.signal.aborted) {
              links.set(
                id,
                unavailableLinks(
                  isVoiceReviewForbiddenError(error)
                    ? "forbidden"
                    : error instanceof SyntaxError
                      ? "invalid_receipt"
                      : "source_unavailable",
                ),
              );
            }
            continue;
          }
          try {
            if (
              raw !== null &&
              typeof raw === "object" &&
              "deliveries" in raw &&
              Array.isArray(raw.deliveries) &&
              raw.deliveries.length > 200
            ) {
              links.set(id, unavailableLinks("limit"));
              continue;
            }
            const command = decodeCommand(raw);
            if (
              command.id !== id ||
              command.source_id !== trusted.source_id ||
              new Set(command.deliveries.map((delivery) => delivery.id)).size !==
                command.deliveries.length
            ) {
              links.set(id, unavailableLinks("invalid_receipt"));
              continue;
            }
            const receipts: VoiceReviewDirectDeliveryReceipt[] = [];
            let unlinked = 0;
            const deliveries = command.deliveries.flatMap((delivery) => {
              if (delivery.queue_request_id != null) {
                if (delivery.queue_payload_sha256 != null && delivery.destination)
                  return [
                    {
                      delivery_id: delivery.id,
                      queue_request_id: delivery.queue_request_id,
                      payload_sha256: delivery.queue_payload_sha256,
                      destination: delivery.destination,
                    },
                  ];
              } else {
                const receipt = decodeDirectDeliveryReceipt(delivery.direct_delivery_receipt);
                if (Option.isSome(receipt)) {
                  receipts.push(receipt.value);
                  return [];
                }
              }
              unlinked++;
              return [];
            });
            links.set(
              id,
              decodeDeliveryLinks({
                status: "ready",
                reason: null,
                deliveries,
                unlinked_delivery_count: unlinked,
              }),
            );
            if (receipts.length > 0) directReceipts.set(id, receipts);
          } catch {
            links.set(id, unavailableLinks("invalid_receipt"));
          }
        }
      };
      try {
        await Promise.race([
          Promise.all(Array.from({ length: Math.min(4, selected.length) }, () => worker())),
          expired,
        ]);
      } finally {
        controller.abort();
        clearTimeout(timeout);
      }
    }
    return projected.map((entry) => {
      const { command_id: id, draft } = entry;
      if (entry.queue_delivery_links !== undefined || id === null) return entry;
      const direct =
        id === draft.id && id === draft.command_id && draft.state === "released"
          ? directReceipts.get(id)
          : undefined;
      return {
        ...entry,
        queue_delivery_links: links.get(id) ?? unavailableLinks("limit"),
        ...(direct &&
          entry.direct_delivery_receipts === undefined && { direct_delivery_receipts: direct }),
      };
    });
  };
  const brokerTimeAtReturn = (serverNow: string, startedAt: number) =>
    parseBrokerTimestamp(serverNow) + Math.max(0, now() - startedAt);
  const readDraft = async (
    principal: EnvironmentSessionPrincipalShape,
    id: string,
    mutation = false,
  ) => {
    const trusted = authorize(principal, mutation);
    const draft = decodeVoiceReviewDraft(await request(trusted, draftPath(id)));
    if (draft.id !== id || draft.source_id !== trusted.source_id)
      throw new VoiceReviewNotFoundError({});
    return draft;
  };
  const get = async (principal: EnvironmentSessionPrincipalShape, id: string) => {
    const startedAt = now();
    const draft = await readDraft(principal, id);
    return projectDraftText(draft, brokerTimeAtReturn(draft.server_now, startedAt));
  };
  const checkedLimit = (limit: number) => {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      throw new VoiceReviewConflictError({});
    return limit;
  };
  const metadataMutation = async (
    principal: EnvironmentSessionPrincipalShape,
    path: string,
    payload: ThreadRegistryAssociationPayload | ThreadRegistryLabelPayload,
  ) => {
    const trusted = authorize(principal, true);
    const result = decodeThreadRegistryMutationReceipt(
      await request(trusted, `${path}?source_id=${encodeURIComponent(trusted.source_id)}`, payload),
    );
    if (
      result.request_id !== payload.request_id ||
      result.revision <= payload.expected_revision ||
      result.record.origin !== "owner" ||
      result.record.state !== payload.state ||
      ("subject" in payload
        ? !("subject" in result.record) ||
          result.record.subject !== payload.subject ||
          result.record.workstream_ref !== payload.workstream_ref
        : !("label_id" in result.record) || result.record.label_id !== payload.label_id)
    )
      throw new VoiceReviewUnavailableError({});
    return result;
  };
  return {
    recent: async (principal: EnvironmentSessionPrincipalShape, limit = 50) => {
      const trusted = authorize(principal, false);
      const validLimit = checkedLimit(limit);
      const startedAt = now();
      let token: string;
      try {
        token = await readToken(trusted.reviewer_token_file);
      } catch {
        throw new VoiceReviewUnavailableError({});
      }
      const brokerList = decodeBrokerRecentList(
        await request(
          trusted,
          `/v1/prompt-review/recent?source_id=${encodeURIComponent(trusted.source_id)}&limit=${validLimit}`,
          undefined,
          { reportForbidden: true, token },
        ),
      );
      const readable = brokerList.entries.flatMap((raw) => {
        const entry = decodeVoiceReviewRecentEntryOption(unreadableReceiptsAsUnknown(raw));
        return Option.isSome(entry) ? [entry.value] : [];
      });
      const result =
        readable.length === brokerList.entries.length
          ? { ...brokerList, entries: readable }
          : {
              ...brokerList,
              entries: readable,
              partial: true,
              unavailable: brokerList.unavailable.includes("entries")
                ? brokerList.unavailable
                : [...brokerList.unavailable, "entries"],
            };
      const elapsed = now() - startedAt;
      const deadline =
        now() + Math.max(0, Math.min(RECEIPT_LOOKUP_BUDGET_MS, RECENT_READ_TOTAL_MS - elapsed));
      const entries = result.entries.filter((entry) => entry.draft.source_id === trusted.source_id);
      const observedAt = brokerTimeAtReturn(result.server_now, startedAt);
      const entryClock = (entry: VoiceReviewRecentEntry, listClock: number) =>
        Math.max(listClock, brokerTimeAtReturn(entry.draft.server_now, startedAt));
      const enriched = await enrichRecent(
        trusted,
        entries.map((entry) => projectRecentText(entry, entryClock(entry, observedAt))),
        observedAt,
        deadline,
        token,
      );
      const returningAt = brokerTimeAtReturn(result.server_now, startedAt);
      return {
        ...result,
        entries: enriched.map((entry, index) => {
          const brokerNow = entryClock(entry, returningAt);
          const projected = projectRecentText(entry, brokerNow);
          if (!withholdsLinksAfterRetention(projected, brokerNow)) return projected;
          // A lookup may have outlasted retention. Use the same omission and link shape
          // the original entry would have received had retention already ended.
          const originalLinks = entries[index]?.queue_delivery_links;
          if (originalLinks?.status === "ready")
            return {
              ...projected,
              queue_delivery_links: null,
              queue_delivery_omission: "text_retention" as const,
            };
          if (originalLinks === undefined && entry.command_id !== null)
            return {
              ...projected,
              queue_delivery_links: unavailableLinks("source_unavailable"),
              queue_delivery_omission: "text_retention" as const,
            };
          return projected;
        }),
      };
    },
    registrySnapshot: async (
      principal: EnvironmentSessionPrincipalShape,
      cursor?: string,
      limit = 50,
    ) => {
      const trusted = authorize(principal, false);
      const validLimit = checkedLimit(limit);
      const query = new URLSearchParams({
        limit: String(validLimit),
        source_id: trusted.source_id,
      });
      if (cursor !== undefined) query.set("cursor", cursor);
      // A 403 is the broker's own grant refusing this read; it is reported, not retried soon.
      const result = decodeThreadRegistrySnapshot(
        await request(trusted, `/v1/registry/snapshot?${query}`, undefined, {
          reportForbidden: true,
        }),
      );
      const memberships = new Map<string, readonly VoiceReviewPersonalMembership[]>();
      const unavailable = new Set(result.unavailable);
      try {
        if (native === undefined && result.threads.length > 0)
          throw new Error("personal_read_unavailable");
        if (native === undefined)
          return decodeThreadRegistryComposedSnapshot({ ...result, threads: [] });
        let identities: ReadonlyMap<string, VoiceReviewThreadIdentity>;
        let personalMemberships: readonly VoiceReviewPersonalMembership[];
        if ("resolvePage" in native) {
          const resolved = await native.resolvePage(principal, result.threads, validLimit);
          identities = resolved.identities;
          personalMemberships = resolved.memberships;
        } else {
          identities = native.identities(result.threads);
          const unique = new Map(
            result.threads.flatMap((thread) => {
              const identity = identities.get(thread.thread_key);
              return identity === undefined ? [] : [[JSON.stringify(identity), identity] as const];
            }),
          );
          personalMemberships =
            unique.size > 0 ? await native.read(principal, Array.from(unique.values())) : [];
        }
        if (result.threads.some((thread) => !identities.has(thread.thread_key)))
          unavailable.add("personal_memberships");
        if (personalMemberships.length > 0) {
          const byIdentity = new Map<string, VoiceReviewPersonalMembership[]>();
          for (const item of personalMemberships) {
            const key = JSON.stringify([item.environment_id, item.thread_id]);
            const bucket = byIdentity.get(key);
            if (bucket === undefined) byIdentity.set(key, [item]);
            else bucket.push(item);
          }
          for (const thread of result.threads) {
            const identity = identities.get(thread.thread_key);
            if (identity === undefined) continue;
            const key = JSON.stringify([identity.source_instance_id, identity.native_thread_id]);
            const matched = byIdentity.get(key);
            if (matched !== undefined) memberships.set(thread.thread_key, matched);
          }
        }
      } catch {
        memberships.clear();
        unavailable.add("personal_memberships");
      }
      return decodeThreadRegistryComposedSnapshot({
        ...result,
        partial: result.partial || unavailable.has("personal_memberships"),
        unavailable: Array.from(unavailable),
        threads: result.threads.map((thread) => ({
          ...thread,
          native_memberships: [],
          personal_memberships: memberships.get(thread.thread_key) ?? [],
        })),
      });
    },
    registryWorkstreams: async (principal: EnvironmentSessionPrincipalShape) => {
      const trusted = authorize(principal, false);
      return decodeThreadRegistryWorkstreams(
        await request(
          trusted,
          `/v1/registry/workstreams?source_id=${encodeURIComponent(trusted.source_id)}`,
          undefined,
          { reportForbidden: true },
        ),
      );
    },
    registryEvents: async (principal: EnvironmentSessionPrincipalShape, after = 0, limit = 50) => {
      const trusted = authorize(principal, false);
      if (!Number.isSafeInteger(after) || after < 0) throw new VoiceReviewConflictError({});
      return decodeThreadRegistryEvents(
        await request(
          trusted,
          `/v1/registry/events?source_id=${encodeURIComponent(trusted.source_id)}&after=${after}&limit=${checkedLimit(limit)}`,
        ),
      );
    },
    correctAssociation: async (
      principal: EnvironmentSessionPrincipalShape,
      payload: ThreadRegistryAssociationPayload,
    ) =>
      metadataMutation(
        principal,
        "/v1/registry/associations",
        decodeThreadRegistryAssociationPayload(payload),
      ),
    correctLabel: async (
      principal: EnvironmentSessionPrincipalShape,
      payload: ThreadRegistryLabelPayload,
    ) =>
      metadataMutation(principal, "/v1/registry/labels", decodeThreadRegistryLabelPayload(payload)),
    diagnostics: async (principal: EnvironmentSessionPrincipalShape, id: string) => {
      const trusted = authorize(principal, false);
      const startedAt = now();
      const draft = await readDraft(principal, id);
      let raw: unknown;
      try {
        raw = await request(trusted, `${draftPath(id)}/diagnostics`, undefined, {
          maxResponseBytes: MAX_DIAGNOSTICS_RESPONSE_BYTES,
        });
      } catch (error) {
        // The draft was just read, so a 404 here means a broker without the diagnostics route.
        if (isVoiceReviewNotFoundError(error)) throw new VoiceReviewUnavailableError({});
        throw error;
      }
      const result = decodeDiagnosticsBrokerBody(raw);
      if (result.draft_id !== id || result.source_id !== trusted.source_id)
        throw new VoiceReviewNotFoundError({});
      // The retention fact, not the link policy: manifest text stays withheld under either answer.
      const projected = projectDiagnosticsJobs(
        result.jobs,
        isPastTextRetention({ draft }, brokerTimeAtReturn(draft.server_now, startedAt)),
      );
      const unavailable = [...result.unavailable];
      for (const token of projected.unavailable)
        if (!unavailable.includes(token)) unavailable.push(token);
      return decodeVoiceReviewDiagnostics({
        ...result,
        jobs: projected.jobs,
        unavailable,
        current_draft_revision: draft.revision,
      });
    },
    list: async (
      principal: EnvironmentSessionPrincipalShape,
      scope: "pending" | "recent",
      limit: number,
    ) => {
      const trusted = authorize(principal, false);
      const startedAt = now();
      const list = decodeBrokerDraftList(
        await request(
          trusted,
          `/v1/prompt-review/drafts?scope=${scope}&limit=${checkedLimit(limit)}&source_id=${encodeURIComponent(trusted.source_id)}`,
          undefined,
          { reportForbidden: true },
        ),
      );
      const drafts = list.drafts.flatMap((raw) => {
        const draft = decodeVoiceReviewDraftOption(raw);
        return Option.isSome(draft) ? [draft.value] : [];
      });
      return {
        server_now: list.server_now,
        drafts: drafts
          .filter((draft) => draft.source_id === trusted.source_id)
          .map((draft) =>
            projectDraftText(
              draft,
              Math.max(
                brokerTimeAtReturn(list.server_now, startedAt),
                brokerTimeAtReturn(draft.server_now, startedAt),
              ),
            ),
          ),
        omitted_draft_count: list.drafts.length - drafts.length,
      };
    },
    get,
    mutate: async (
      principal: EnvironmentSessionPrincipalShape,
      id: string,
      action: VoiceReviewAction,
      payload: VoiceReviewMutationPayload,
    ) => {
      const trusted = authorize(principal, true);
      const validated =
        action === "edit-save"
          ? decodeVoiceReviewEditSavePayload(payload)
          : action === "edit-cancel"
            ? decodeVoiceReviewEditCancelPayload(payload)
            : decodeVoiceReviewRevisionPayload(payload);
      await readDraft(principal, id, true);
      const startedAt = now();
      const result = decodeVoiceReviewMutationResult(
        await request(trusted, `${draftPath(id)}/${action}`, validated),
      );
      if (
        result.draft.id !== id ||
        result.draft.source_id !== trusted.source_id ||
        !acknowledgesVoiceReviewAction(action, validated.expected_revision, result)
      )
        throw new VoiceReviewUnavailableError({});
      return {
        ...result,
        draft: projectDraftText(
          result.draft,
          brokerTimeAtReturn(result.draft.server_now, startedAt),
        ),
      };
    },
    sendOptions: async (principal: EnvironmentSessionPrincipalShape, id: string) => {
      const trusted = authorize(principal, true);
      if (id === "." || id === "..") throw new VoiceReviewNotFoundError({});
      await readDraft(principal, id, true);
      const result = await request(trusted, `${draftPath(id)}/send-options`, undefined, {
        allowMissingRoute: true,
      });
      return result === missingBrokerRoute ? null : decodeVoiceReviewSendOptions(result);
    },
    /** The configured source's review time, or null when its broker has no settings route. */
    holdSettings: async (principal: EnvironmentSessionPrincipalShape) => {
      const trusted = authorize(principal, false);
      // The broker answers 403 when its reviewer grant does not cover this source.
      const result = await request(trusted, holdSettingsPath(trusted), undefined, {
        allowMissingRoute: true,
        reportForbidden: true,
      });
      return result === missingBrokerRoute ? null : sourceHoldSettings(result, trusted.source_id);
    },
    /**
     * Changes the review time for prompts captured after the change. A stale revision is a
     * conflict. Only an answer for this source at a newer revision with the requested value
     * counts as saved; anything else is reported as unavailable, never as success.
     */
    updateHoldSettings: async (
      principal: EnvironmentSessionPrincipalShape,
      payload: VoiceReviewHoldSettingsPayload,
    ) => {
      const trusted = authorize(principal, true);
      const validated = decodeVoiceReviewHoldSettingsPayload(payload);
      const result = await request(
        trusted,
        holdSettingsPath(trusted),
        { source_id: trusted.source_id, ...validated },
        // Writes need the same operate scope as pause and play; the broker grant needs both.
        { method: "PUT", reportForbidden: true, conflictOnlyOn409: true },
      );
      const settings = sourceHoldSettings(result, trusted.source_id);
      if (
        settings.revision <= validated.expected_revision ||
        settings.hold_seconds !== validated.hold_seconds
      )
        throw new VoiceReviewUnavailableError({});
      return settings;
    },
    sendReviewed: async (
      principal: EnvironmentSessionPrincipalShape,
      id: string,
      payload: VoiceReviewSendReviewedPayload,
    ) => {
      const trusted = authorize(principal, true);
      if (id === "." || id === "..") throw new VoiceReviewNotFoundError({});
      const validated = decodeVoiceReviewSendReviewedPayload(payload);
      await readDraft(principal, id, true);
      // After a lost response, the owner observes this draft before any new attempt.
      const startedAt = now();
      const result = decodeVoiceReviewSendReviewedResult(
        await request(trusted, `${draftPath(id)}/send-reviewed`, validated),
      );
      if (
        result.draft.id !== id ||
        result.draft.source_id !== trusted.source_id ||
        result.draft.revision <= validated.expected_revision ||
        result.draft.state !== "released" ||
        !result.draft.command_id
      ) {
        throw new VoiceReviewUnavailableError({});
      }
      return {
        ...result,
        draft: projectDraftText(
          result.draft,
          brokerTimeAtReturn(result.draft.server_now, startedAt),
        ),
      };
    },
  };
};

export class VoiceReviewDependencies extends Context.Service<
  VoiceReviewDependencies,
  {
    readonly config: VoiceReviewConfig | null;
    readonly fetcher: typeof fetch;
    readonly binding?: VoiceReviewNativeBinding | null;
    readonly compositionFactory?: VoiceReviewCompositionFactory;
  }
>()("t3/voiceReview/bridge/VoiceReviewDependencies") {}

export class VoiceReview extends Context.Service<
  VoiceReview,
  {
    readonly recent: (
      principal: EnvironmentSessionPrincipalShape,
      limit: number,
    ) => Effect.Effect<VoiceReviewRecentList, VoiceReviewError>;
    readonly registrySnapshot: (
      principal: EnvironmentSessionPrincipalShape,
      cursor: string | undefined,
      limit: number,
    ) => Effect.Effect<ThreadRegistryComposedSnapshot, VoiceReviewError>;
    readonly registryWorkstreams: (
      principal: EnvironmentSessionPrincipalShape,
    ) => Effect.Effect<ThreadRegistryWorkstreams, VoiceReviewError>;
    readonly registryEvents: (
      principal: EnvironmentSessionPrincipalShape,
      after: number,
      limit: number,
    ) => Effect.Effect<ThreadRegistryEvents, VoiceReviewError>;
    readonly correctAssociation: (
      principal: EnvironmentSessionPrincipalShape,
      payload: ThreadRegistryAssociationPayload,
    ) => Effect.Effect<ThreadRegistryMutationReceipt, VoiceReviewError>;
    readonly correctLabel: (
      principal: EnvironmentSessionPrincipalShape,
      payload: ThreadRegistryLabelPayload,
    ) => Effect.Effect<ThreadRegistryMutationReceipt, VoiceReviewError>;
    readonly diagnostics: (
      principal: EnvironmentSessionPrincipalShape,
      id: string,
    ) => Effect.Effect<VoiceReviewDiagnostics, VoiceReviewError>;
    readonly list: (
      principal: EnvironmentSessionPrincipalShape,
      scope: "pending" | "recent",
      limit: number,
    ) => Effect.Effect<VoiceReviewDraftList, VoiceReviewError>;
    readonly get: (
      principal: EnvironmentSessionPrincipalShape,
      id: string,
    ) => Effect.Effect<VoiceReviewDraft, VoiceReviewError>;
    readonly mutate: (
      principal: EnvironmentSessionPrincipalShape,
      id: string,
      action: VoiceReviewAction,
      payload: VoiceReviewMutationPayload,
    ) => Effect.Effect<VoiceReviewMutationResult, VoiceReviewError>;
    readonly sendOptions: (
      principal: EnvironmentSessionPrincipalShape,
      id: string,
    ) => Effect.Effect<VoiceReviewSendOptions | null, VoiceReviewError>;
    readonly sendReviewed: (
      principal: EnvironmentSessionPrincipalShape,
      id: string,
      payload: VoiceReviewSendReviewedPayload,
    ) => Effect.Effect<VoiceReviewSendReviewedResult, VoiceReviewError>;
    readonly holdSettings: (
      principal: EnvironmentSessionPrincipalShape,
    ) => Effect.Effect<VoiceReviewHoldSettings | null, VoiceReviewError>;
    readonly updateHoldSettings: (
      principal: EnvironmentSessionPrincipalShape,
      payload: VoiceReviewHoldSettingsPayload,
    ) => Effect.Effect<VoiceReviewHoldSettings, VoiceReviewError>;
  }
>()("t3/voiceReview/bridge/VoiceReview") {}

const isReviewError = Schema.is(VoiceReviewError);
const make = Effect.gen(function* () {
  const { config, fetcher, binding, compositionFactory } = yield* VoiceReviewDependencies;
  const now = monotonicMilliseconds(yield* Clock.Clock);
  const bridge = makeVoiceReviewBridge(config, fetcher, undefined, now);
  const call = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (error) => (isReviewError(error) ? error : new VoiceReviewUnavailableError({})),
    });
  return VoiceReview.of({
    recent: Effect.fn("VoiceReview.recent")((principal, limit) =>
      call(() => bridge.recent(principal, limit)),
    ),
    registrySnapshot: Effect.fn("VoiceReviewBridge.registrySnapshot")(
      function* (principal, cursor, limit) {
        const native =
          compositionFactory === undefined
            ? undefined
            : yield* compositionFactory({
                binding: binding ?? null,
                reviewConfig: config,
                principal,
              });
        return yield* call(() =>
          makeVoiceReviewBridge(config, fetcher, native, now).registrySnapshot(
            principal,
            cursor,
            limit,
          ),
        );
      },
    ),
    registryWorkstreams: Effect.fn("VoiceReview.registryWorkstreams")((principal) =>
      call(() => bridge.registryWorkstreams(principal)),
    ),
    registryEvents: Effect.fn("VoiceReview.registryEvents")((principal, after, limit) =>
      call(() => bridge.registryEvents(principal, after, limit)),
    ),
    correctAssociation: Effect.fn("VoiceReview.correctAssociation")((principal, payload) =>
      call(() => bridge.correctAssociation(principal, payload)),
    ),
    correctLabel: Effect.fn("VoiceReview.correctLabel")((principal, payload) =>
      call(() => bridge.correctLabel(principal, payload)),
    ),
    diagnostics: Effect.fn("VoiceReview.diagnostics")((principal, id) =>
      call(() => bridge.diagnostics(principal, id)),
    ),
    list: Effect.fn("VoiceReview.list")((principal, scope, limit) =>
      call(() => bridge.list(principal, scope, limit)),
    ),
    get: Effect.fn("VoiceReview.get")((principal, id) => call(() => bridge.get(principal, id))),
    mutate: Effect.fn("VoiceReview.mutate")((principal, id, action, payload) =>
      call(() => bridge.mutate(principal, id, action, payload)),
    ),
    sendOptions: Effect.fn("VoiceReview.sendOptions")((principal, id) =>
      call(() => bridge.sendOptions(principal, id)),
    ),
    sendReviewed: Effect.fn("VoiceReview.sendReviewed")((principal, id, payload) =>
      call(() => bridge.sendReviewed(principal, id, payload)),
    ),
    holdSettings: Effect.fn("VoiceReview.holdSettings")((principal) =>
      call(() => bridge.holdSettings(principal)),
    ),
    updateHoldSettings: Effect.fn("VoiceReview.updateHoldSettings")((principal, payload) =>
      call(() => bridge.updateHoldSettings(principal, payload)),
    ),
  });
});

export const layer = Layer.effect(VoiceReview, make);
export const dependenciesLayer = Layer.sync(VoiceReviewDependencies, () => ({
  config: voiceReviewConfigFromEnv(process.env),
  fetcher: globalThis.fetch,
}));

export const dependenciesLayerLive = Layer.effect(
  VoiceReviewDependencies,
  Effect.gen(function* () {
    const ignored = ignoredLegacyVoiceReviewVariables(process.env);
    if (ignored.length > 0)
      yield* Effect.logWarning("Ignoring retired voice review variables.", { names: ignored });
    const compositionFactory = yield* makeVoiceReviewCompositionFactory();
    return {
      config: voiceReviewConfigFromEnv(process.env),
      fetcher: globalThis.fetch,
      binding: voiceReviewNativeBindingFromEnv(process.env),
      compositionFactory,
    };
  }),
);
