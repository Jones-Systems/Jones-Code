import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

/**
 * The one-use handle `request_secret` returns, as `SecretRequests` mints it. Ordinary text
 * never contains this shape, so refusing any input that does has no practical false positive.
 * The colon may arrive percent-encoded in an address.
 */
const SECRET_REF = /secret-ref(?::|%3a)[0-9a-f]{32}(?![0-9a-f])/i;

// Preview and device inputs are JSON tool parameters. JSON leaves the handle's characters
// unescaped, so one scan of the encoding finds it in any field, at any depth.
const containsSecretRef = (input: unknown) => {
  try {
    return SECRET_REF.test(JSON.stringify(input) ?? "");
  } catch {
    // Not JSON, so not a tool parameter: refuse rather than send what was not checked.
    return true;
  }
};

// Never repeats the input: the handle must not reach a log, a transcript, or a third-party page.
const SECRET_REF_MESSAGE =
  "The input contains a secretRef, not the secret's value. Preview tools send text, scripts and addresses to the page as written and cannot use a secretRef, so nothing was sent. Ask the user to enter the secret in the browser panel.";

/** Refuses a preview operation whose input carries a secretRef anywhere, before any browser sees it. */
export const refuseSecretRefInput = (input: unknown) =>
  containsSecretRef(input)
    ? Effect.fail(
        new OrchestratorMcpFailure({ code: "invalid_request", message: SECRET_REF_MESSAGE }),
      )
    : Effect.void;

const DEVICE_SECRET_REF_MESSAGE =
  "The input contains a secretRef, not the secret's value. Device tools send their input to the device as written and cannot use a secretRef, so nothing was sent. Ask the user to enter the secret on the device in the Device panel.";

/**
 * Why a device tool's raw arguments are refused, or undefined. The MCP server asks before it
 * decodes them, because a decode error can quote a field or an argument name.
 */
export const deviceSecretRefRefusal = (toolName: string, input: unknown) =>
  toolName.startsWith("device_") && containsSecretRef(input)
    ? DEVICE_SECRET_REF_MESSAGE
    : undefined;
