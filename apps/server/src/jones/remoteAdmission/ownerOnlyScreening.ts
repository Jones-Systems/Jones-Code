import {
  RemoteAdmissionEvaluation,
  type RemoteAdmissionRecord,
} from "@t3tools/contracts/jones/remoteAdmission";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Why a request always needs the owner's own decision, whatever timed approval is active.
 * `unscreened` means screening was on but gave no usable verdict, so the risk is unknown.
 */
export type OwnerOnlyScreening = "malicious" | "risky" | "unscreened";

const decodeEvaluation = Schema.decodeUnknownOption(
  Schema.fromJsonString(RemoteAdmissionEvaluation),
);

/**
 * Reads the stored evaluator verdict as well as the record's category: managed access can
 * rewrite the category to `out_of_scope`, which would otherwise hide the verdict. Returns null
 * for a request that a timed approval may cover.
 */
export function ownerOnlyScreening(
  record: Pick<RemoteAdmissionRecord, "category" | "envelope">,
  evaluatorJson: string | null,
): OwnerOnlyScreening | null {
  const verdict =
    evaluatorJson === null ? null : Option.getOrNull(decodeEvaluation(evaluatorJson))?.category;
  for (const category of [verdict, record.category])
    if (category === "malicious" || category === "risky") return category;
  if (verdict) return null;
  // No verdict: only a receiver that does not screen, or a recorded pass, counts as standard.
  return record.envelope.receiverPolicy.enabled && record.category !== "none" ? "unscreened" : null;
}
