// @effect-diagnostics-next-line nodeBuiltinImport:off -- these digests are also used by synchronous checks.
import * as NodeCrypto from "node:crypto";
import type {
  ExternalRequestRisk,
  ExternalRequestTarget,
  JonesFeedbackPayloadV1,
} from "@t3tools/contracts";
import { stableStringify } from "@t3tools/shared/relaySigning";

export const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

export const externalContentDigest = ({
  receivedAt: _receivedAt,
  ...content
}: JonesFeedbackPayloadV1) => sha256(stableStringify(content));

export const computeExternalRequestBindingDigest = (input: {
  readonly requestId: string;
  readonly revision: number;
  readonly canonicalContentDigest: string;
  readonly target: ExternalRequestTarget | null;
  readonly risk: ExternalRequestRisk;
  readonly classifierVersion: string;
}) =>
  sha256(
    stableStringify({
      schema: "jones-external-request-binding/1",
      requestId: input.requestId,
      revision: input.revision,
      canonicalContentDigest: input.canonicalContentDigest,
      target: input.target,
      risk: input.risk,
      classifierVersion: input.classifierVersion,
    }),
  );
