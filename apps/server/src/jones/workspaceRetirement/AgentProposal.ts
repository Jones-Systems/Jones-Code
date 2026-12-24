import { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { isRemoteAdmissionOwner } from "../remoteAdmissionIntegration/owner.ts";
import { canonical, sha256 } from "./Filesystem.ts";
import { incarnation } from "./OutputAttestation.ts";
import type { QualificationResult } from "./Qualification.ts";
import { agentReceiptPrefix as prefix, type RetirementReceipt } from "./Receipts.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
export const Input = Schema.Struct({
  action: Schema.Literals(["propose", "retire", "receipt"]),
  clientRequestId: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  threadId: ThreadId,
  worktreePath: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
  proposalId: Schema.optionalKey(digest),
  expectedFingerprint: Schema.optionalKey(digest),
});
export type Input = typeof Input.Type;

export const Output = Schema.Struct({
  state: Schema.Literals(["proposed", "approved", "refused", "retired", "unknown"]),
  reasons: Schema.Array(Schema.String),
  requestId: RuntimeRequestId,
  proposalId: Schema.optionalKey(digest),
  fingerprint: Schema.optionalKey(digest),
  expiresAt: Schema.optionalKey(Schema.String),
  risk: Schema.optionalKey(Schema.String),
  receiptId: Schema.optionalKey(Schema.String),
  postconditions: Schema.optionalKey(
    Schema.Struct({
      threadId: ThreadId,
      worktreePath: Schema.String,
      incarnation: digest,
      removedIgnoredRoots: Schema.Array(Schema.String),
      checkoutAbsent: Schema.Literal(true),
      gitRegistrationAbsent: Schema.Literal(true),
      retainedBranch: Schema.String,
      head: Schema.String,
      recoveryRefs: Schema.Array(Schema.Struct({ ref: Schema.String, head: Schema.String })),
    }),
  ),
});
export type Output = typeof Output.Type;

export const isRetirementQuestion = (id: RuntimeRequestId) => id.startsWith(prefix);

export function identify(scope: McpThreadInvocationScope, input: Input) {
  const requestId = RuntimeRequestId.make(
    prefix + sha256(canonical([scope.environmentId, scope.thread.threadId, input.clientRequestId])),
  );
  const target = sha256(canonical([requestId, input.threadId, input.worktreePath]));
  return { requestId, target, receiptId: prefix + target };
}
export type Identity = ReturnType<typeof identify>;

export const lifetimeMs = 10 * 60 * 1000;

export function proposal(
  scope: McpThreadInvocationScope,
  identity: Identity,
  input: Input,
  revision: string,
  qualified: QualificationResult,
  createdAt: number,
) {
  const { binding, head, branch, fingerprint, ignored, preservationTips } = qualified;
  if (
    qualified.outcome !== "retirable" ||
    !binding ||
    !head ||
    !branch ||
    !fingerprint ||
    !qualified.adminDigest ||
    !qualified.checkoutDigest ||
    !ignored ||
    !preservationTips ||
    binding.path !== input.worktreePath
  )
    return null;
  const fields = [
    scope.environmentId,
    input.threadId,
    binding.path,
    branch,
    ...ignored.map((r) => r.path),
  ];
  // Never let a path break out of the inline code shown on the confirmation card.
  if (fields.some((field) => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`\ufffd]/u.test(field))) return null;
  const proposalId = sha256(canonical([identity.target, revision, fingerprint, createdAt]));
  const risk = [
    "Remove this checkout once, within 10 minutes? This deletes the local directory and its Git registration.",
    "Environment `" + scope.environmentId + "` · Target thread `" + input.threadId + "`",
    "Checkout `" + binding.path + "`",
    "Keep `" + branch + "` at `" + head + "` and all existing recovery refs.",
    ...(preservationTips.length
      ? [
          `Create ${preservationTips.length} recovery ${preservationTips.length === 1 ? "ref" : "refs"} for otherwise unreferenced commits.`,
        ]
      : []),
    ignored.length
      ? "Also delete the verified generated files in " +
        ignored.map((r) => "`" + r.path + "`").join(", ")
      : "No ignored or untracked files.",
    "No push, forced removal, pruning or branch deletion. Changes require a new proposal.",
    "Proposal `" + proposalId + "` · Fingerprint `" + fingerprint + "`",
  ].join("\n\n");
  if (risk.length > 1500) return null;
  const question: OrchestrationV2UserInputQuestion = {
    id: identity.target + ":" + proposalId,
    header: "Retire one checkout?",
    question: risk,
    required: true,
    allowCustomAnswer: false,
    options: [
      { label: "Approve", description: "Allow one guarded removal of only this checkout." },
      { label: "Deny", description: "Leave this checkout in place." },
    ],
  };
  return { proposalId, fingerprint, question, risk, revision, createdAt };
}
export type Proposal = NonNullable<ReturnType<typeof proposal>>;

export type Response = Extract<OrchestrationV2Command, { type: "runtime-request.respond" }>;
export function isApproval(answers: Response["answers"], questionId: string) {
  if (!answers || Object.keys(answers).length !== 1 || !Object.hasOwn(answers, questionId))
    return false;
  const answer = answers[questionId];
  if (answer === "Approve") return true;
  const selected =
    answer && typeof answer === "object" && "answers" in answer && Object.keys(answer).length === 1
      ? answer.answers
      : answer;
  return Array.isArray(selected) && selected.length === 1 && selected[0] === "Approve";
}

export function current(proposal: Proposal, now: number) {
  return now >= proposal.createdAt && now - proposal.createdAt < lifetimeMs;
}

export function approves(
  session: AuthenticatedSession,
  command: Response,
  questionId: string,
  now: number,
) {
  if (
    !isRemoteAdmissionOwner({ ...session, scopes: new Set(session.scopes) }) ||
    (session.expiresAt !== undefined && DateTime.toEpochMillis(session.expiresAt) <= now) ||
    command.senderThreadId !== undefined ||
    command.decision !== undefined ||
    command.feedback !== undefined ||
    command.attachmentsByQuestionId !== undefined
  )
    return false;
  return isApproval(command.answers, questionId);
}

// Only the executor can write "retired", after checking absence in both places and reading the refs.
export function recorded(identity: Identity, input: Input, receipt: RetirementReceipt): Output {
  const { requestId, receiptId } = identity;
  const q = receipt.qualification;
  if (
    receipt.id !== receiptId ||
    receipt.cause !== "owner_action" ||
    receipt.binding.path !== input.worktreePath ||
    receipt.incarnation !== incarnation(receipt.binding) ||
    !q.binding ||
    canonical(q.binding) !== canonical(receipt.binding) ||
    !q.head ||
    !q.branch ||
    !q.fingerprint ||
    !q.ignored ||
    q.ignored.some((root) => root.basis !== "attested_content" || !root.manifestSha256) ||
    q.untrackedPaths?.length ||
    receipt.disposed.length ||
    receipt.preserve ||
    q.outcome !== "retirable"
  )
    return { requestId, state: "unknown", reasons: ["receipt_mismatch"] };
  const common = { requestId, receiptId, fingerprint: q.fingerprint, reasons: receipt.reasons };
  if (receipt.state !== "retired")
    return { ...common, state: receipt.state === "not_retired" ? "refused" : "unknown" };
  return {
    ...common,
    state: "retired",
    postconditions: {
      threadId: input.threadId,
      worktreePath: receipt.binding.path,
      incarnation: receipt.incarnation,
      removedIgnoredRoots: q.ignored.map((root) => root.path),
      checkoutAbsent: true,
      gitRegistrationAbsent: true,
      retainedBranch: q.branch,
      head: q.head,
      recoveryRefs: receipt.preservationRefs,
    },
  };
}
