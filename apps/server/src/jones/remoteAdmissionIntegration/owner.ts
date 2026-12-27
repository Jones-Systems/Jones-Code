import { AuthAccessWriteScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentSessionPrincipalShape } from "@t3tools/contracts/environmentHttp";
import { INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { classifyIngressSession } from "../ingressProvenance/principal.ts";

export const isRemoteAdmissionOwner = (principal: EnvironmentSessionPrincipalShape): boolean =>
  ((principal.method === "browser-session-cookie" &&
    (principal.subject === INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT ||
      classifyIngressSession(principal).kind === "interactive_ui")) ||
    (principal.method === "bearer-access-token" && principal.subject === "desktop-bootstrap")) &&
  principal.scopes.has(AuthAccessWriteScope) &&
  principal.scopes.has(AuthSettingsWriteScope);

// Direct pairing binds the session to the device key. Peer-issued pairings and Connect
// have at most standard scopes, which deliberately exclude access:write.
export const canReviewRemoteRequests = (principal: EnvironmentSessionPrincipalShape) =>
  isRemoteAdmissionOwner(principal) ||
  (principal.method === "dpop-access-token" &&
    principal.subject === "one-time-token" &&
    Boolean(principal.proofKeyThumbprint) &&
    principal.scopes.has(AuthAccessWriteScope) &&
    principal.scopes.has(AuthSettingsWriteScope));

/**
 * Whether a session may see that this receiver screens incoming requests, never change it.
 * Covers a person's paired app, including one paired from the link a headless server prints at
 * startup. Agent links, CLI and unrecognized sessions learn nothing: "off" would tell a sender
 * which receiver is unscreened.
 */
export const canReadRemoteScreening = (principal: EnvironmentSessionPrincipalShape): boolean =>
  isRemoteAdmissionOwner(principal) ||
  (principal.scopes.has(AuthSettingsWriteScope) &&
    (principal.subject === INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT ||
      classifyIngressSession(principal).kind === "interactive_ui"));
