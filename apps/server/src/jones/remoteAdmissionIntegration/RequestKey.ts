// oxlint-disable effecttsgo/node-builtin-import -- Hashes bind durable receiving intents.
import * as NodeCrypto from "node:crypto";
import { canonicalJson } from "../remoteDelegation/shared.ts";

export const admissionRequestKey = (namespace: string, operation: string, key: string) =>
  NodeCrypto.createHash("sha256")
    .update(canonicalJson({ namespace, operation, key }))
    .digest("hex");
