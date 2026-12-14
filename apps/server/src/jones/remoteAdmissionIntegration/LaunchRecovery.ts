// oxlint-disable effecttsgo/node-builtin-import -- Synchronous receiver identity hashes and opaque IDs preserve retained command/fence bytes.
import * as NodeCrypto from "node:crypto";
import type {
  RemoteAdmissionLaunchResult,
  RemoteAdmissionRecoveryEvidence,
} from "@t3tools/contracts/jones/remoteAdmissionReview";
import { canonicalJsonStrict } from "../remoteDelegation/shared.ts";

export const recoveryIdentities = (sessionId: string, clientRequestId: string) => {
  return recoveryNamespaceIdentities(`client:${sessionId}`, clientRequestId);
};
export const recoveryNamespaceIdentities = (namespace: string, clientRequestId: string) => {
  const hashed = `mcp:launch:${NodeCrypto.createHash("sha256")
    .update(JSON.stringify([namespace, clientRequestId]))
    .digest("hex")}`;
  const legacy = `mcp:launch:${encodeURIComponent(namespace)}:${encodeURIComponent(clientRequestId)}`;
  return { hashed, legacy };
};
export interface RecoveryReceipt {
  readonly commandId: string;
  readonly threadId: string;
  readonly commandType: string;
  readonly status: "accepted" | "rejected";
}
export interface RecoveryPath {
  readonly commandId: string;
  readonly creation: RecoveryReceipt | null;
  /** Exact immutable thread.created project, never the mutable shell's assertion. */
  readonly creationProjectId: string | null;
  readonly message: RecoveryReceipt | null;
  /**
   * The creation command's own recorded events carry the first user message and its run, so a
   * combined create-and-prompt launch has no separate message receipt. Reader-verified.
   */
  readonly creationCarriesInitialMessage?: boolean;
  readonly shell: {
    readonly id: string;
    readonly projectId: string;
    readonly deletedAt: string | null;
  } | null;
  /**
   * Reader verdict that an accepted creation is attributable to this admission's session: the
   * birth event's stamp and delegation agree, and any retained link agrees. Never from sender
   * JSON alone. A rejected creation has neither a birth nor a link and need not match.
   */
  readonly claimMatches: boolean;
}
/** The immutable `thread.created` event of one creation command, read from the event journal. */
export interface LaunchBirth {
  readonly threadId: string;
  readonly projectId: string;
  /** Server-stamped authenticated session that started the launch; null for older births. */
  readonly linkOriginSessionId: string | null;
  readonly delegatedFrom: {
    readonly environmentId: string | null;
    readonly threadId: string | null;
  } | null;
}
/** A retained navigation copy of the launch. Corroboration only: it may be absent. */
export interface LaunchLinkRow {
  readonly from_environment_id: string;
  readonly from_thread_id: string;
  readonly to_environment_id: string;
  readonly to_thread_id: string;
  readonly asserted_by: string;
}
export interface ExpectedLaunchLink {
  readonly fromEnvironmentId?: string;
  readonly fromThreadId?: string;
  readonly toEnvironmentId?: string;
  readonly assertedBy: string;
}
export interface LaunchAttributionInput {
  /** Authenticated session that owns the command namespace. */
  readonly sessionId: string;
  readonly threadId: string;
  readonly birth: LaunchBirth | null;
  /** The shell's own stamped link origin session; null when the shell carries none. */
  readonly shellLinkOriginSessionId: string | null;
  /**
   * Delegation the request claims: `null` when it claims none, "malformed" when the claim
   * cannot be read, and `undefined` when the caller has no request payload (keyed observation).
   */
  readonly claimedDelegation:
    | { readonly environmentId: string; readonly threadId: string }
    | null
    | "malformed"
    | undefined;
  readonly links: ReadonlyArray<LaunchLinkRow>;
  /** `null` when this request has no origin thread, so no navigation link may exist. */
  readonly expectedLink: ExpectedLaunchLink | null;
}

/**
 * Whether an accepted creation is attributable to the authenticated session. The immutable
 * birth is the primary evidence. A retained navigation link only corroborates: absent is neutral
 * (delegated launches, threadless origins and best-effort unrecorded links write none), but one
 * that disagrees always fails attribution.
 */
export function launchAttribution(input: LaunchAttributionInput): boolean {
  const { birth, links, expectedLink } = input;
  if (birth === null || birth.threadId !== input.threadId) return false;
  if (input.shellLinkOriginSessionId !== null && input.shellLinkOriginSessionId !== input.sessionId)
    return false;
  if (birth.linkOriginSessionId !== null && birth.linkOriginSessionId !== input.sessionId)
    return false;
  const claimed = input.claimedDelegation;
  if (claimed === "malformed") return false;
  const delegated = birth.delegatedFrom !== null || (claimed !== undefined && claimed !== null);
  // Request and birth must agree on delegation in both directions; either side alone is a mismatch.
  if (claimed !== undefined && (claimed !== null || birth.delegatedFrom !== null)) {
    if (
      claimed === null ||
      birth.delegatedFrom === null ||
      birth.delegatedFrom.environmentId !== claimed.environmentId ||
      birth.delegatedFrom.threadId !== claimed.threadId
    )
      return false;
  }
  if (
    links.some(
      (row) =>
        expectedLink === null ||
        row.to_thread_id !== input.threadId ||
        row.asserted_by !== expectedLink.assertedBy ||
        (expectedLink.fromEnvironmentId !== undefined &&
          row.from_environment_id !== expectedLink.fromEnvironmentId) ||
        (expectedLink.fromThreadId !== undefined &&
          row.from_thread_id !== expectedLink.fromThreadId) ||
        (expectedLink.toEnvironmentId !== undefined &&
          row.to_environment_id !== expectedLink.toEnvironmentId),
    )
  )
    return false;
  if (birth.linkOriginSessionId === input.sessionId) return true;
  // An older, non-delegated birth stamped no session; only its exact retained link attributes it.
  return !delegated && links.length > 0;
}
export interface LaunchEvidenceInput {
  readonly keyed: boolean;
  readonly abandonedClaim: boolean;
  readonly readsComplete: boolean;
  readonly liveClaim: boolean;
  readonly expectedProjectId: string | null;
  readonly initialMessageRequested: boolean;
  readonly observedAt: string;
  readonly hashed: RecoveryPath;
  readonly legacy: RecoveryPath;
}
export const evidenceDigest = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(canonicalJsonStrict(value)).digest("hex");

/** Pure classification: call only after prior immutable result and local-live-claim precedence. */
export function classifyLaunchEvidence(input: LaunchEvidenceInput): {
  readonly result: RemoteAdmissionLaunchResult;
  readonly evidence: RemoteAdmissionRecoveryEvidence;
} {
  const contradictions: Array<RemoteAdmissionRecoveryEvidence["contradictions"][number]> = [];
  const paths = [input.hashed, input.legacy];
  const present = (p: RecoveryPath) =>
    p.creation !== null || p.message !== null || p.shell !== null;
  if (paths.every(present)) contradictions.push("both_identities");
  for (const p of paths) {
    if (
      (p.creation &&
        (p.creation.commandId !== p.commandId ||
          p.creation.threadId !== p.commandId ||
          p.creation.commandType !== "thread.create" ||
          (p.creation.status === "accepted" && !p.claimMatches))) ||
      (p.message &&
        (p.message.commandId !== `${p.commandId}:initial-message` ||
          p.message.threadId !== p.commandId ||
          p.message.commandType !== "message.dispatch")) ||
      (p.shell && p.shell.id !== p.commandId)
    )
      contradictions.push("invalid_receipt");
    if (p.shell && p.creation?.status !== "accepted") contradictions.push("shell_without_creation");
    const projectId = input.expectedProjectId ?? p.creationProjectId;
    if (
      (p.creation?.status === "accepted" &&
        (typeof p.creationProjectId !== "string" ||
          p.creationProjectId.length === 0 ||
          p.creationProjectId !== projectId)) ||
      (p.shell && p.shell.projectId !== projectId)
    )
      contradictions.push("project_mismatch");
    if (p.message && p.creation?.status !== "accepted")
      contradictions.push("message_without_creation");
    if (p.creation?.status === "rejected" && (p.shell || p.message))
      contradictions.push("rejected_creation_with_effect");
  }
  const selected = paths.find(present);
  const evidence: RemoteAdmissionRecoveryEvidence = {
    evidenceDigest: evidenceDigest(input),
    observedAt: input.observedAt,
    identityPath: contradictions.length
      ? "contradictory"
      : selected === input.hashed
        ? "hashed"
        : selected
          ? "legacy"
          : "neither",
    creationCommandId: selected?.commandId ?? null,
    initialMessageCommandId: selected ? `${selected.commandId}:initial-message` : null,
    abandonedClaim: input.abandonedClaim,
    readsComplete: input.readsComplete,
    contradictions: [...new Set(contradictions)],
  };
  let outcome: RemoteAdmissionLaunchResult["outcome"] = "unknown";
  let reasonCode = "evidence_incomplete";
  let availability: RemoteAdmissionLaunchResult["stages"]["availability"] = "unknown";
  if (input.liveClaim) reasonCode = "claim_live";
  else if (!input.readsComplete) reasonCode = "read_deferred";
  else if (!input.keyed) reasonCode = "unkeyed";
  else if (contradictions.length) reasonCode = "contradictory_evidence";
  else if (selected?.creation?.status === "accepted") {
    outcome = "created";
    reasonCode = "creation_receipt";
    availability = selected.shell
      ? selected.shell.deletedAt === null
        ? "available"
        : "deleted"
      : "unknown";
  } else if (selected?.creation?.status === "rejected") {
    outcome = "refused";
    reasonCode = "creation_rejected";
  } else if (!selected && input.abandonedClaim) {
    outcome = "not_created";
    reasonCode = "abandoned_claim_no_thread";
  }
  return {
    evidence,
    result: {
      outcome,
      reasonCode,
      recordedAt: input.observedAt,
      threadId: outcome === "created" ? selected!.commandId : null,
      stages: {
        creation:
          outcome === "created"
            ? "confirmed"
            : outcome === "not_created"
              ? "not_created"
              : outcome === "refused"
                ? "refused"
                : "unknown",
        availability,
        initialMessage: !input.initialMessageRequested
          ? "none"
          : outcome === "created"
            ? selected?.message?.status === "accepted" ||
              (selected?.message === null && selected.creationCarriesInitialMessage === true)
              ? "accepted"
              : selected?.message?.status === "rejected"
                ? "refused"
                : "unconfirmed"
            : "unconfirmed",
        preparation: "unknown",
        providerProgress: "unknown",
      },
    },
  };
}
