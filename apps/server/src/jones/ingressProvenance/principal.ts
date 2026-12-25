import { AuthOrchestrationOperateScope, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import {
  type IngressChannel,
  type IngressProvenance,
  type IngressTrustTier,
  UNATTESTED_INGRESS_PROVENANCE,
  ingressTrustTierForChannel,
  weakerIngressTrustTier,
} from "@t3tools/contracts/jones/ingressProvenance";

/**
 * Who authenticated a request, as far as provenance cares. The kind comes from the credential the
 * server issued, never from anything the request says about itself, so a sender can lower its own
 * trust but cannot raise it.
 */
export type IngressPrincipalKind =
  | "interactive_ui"
  | "cli_session"
  | "voice_token"
  | "mcp_agent"
  | "peer_link"
  | "scheduled"
  | "unknown";

export interface IngressPrincipal {
  readonly kind: IngressPrincipalKind;
  readonly scopes: ReadonlySet<AuthEnvironmentScope>;
}

export interface IngressSessionIdentity {
  readonly subject: string;
  readonly method: string;
  readonly scopes: Iterable<AuthEnvironmentScope>;
}

// Subjects the server gives sessions in `auth/EnvironmentAuth.ts` and `persistence/AuthPairingLinks.ts`.
const MCP_CLIENT_SUBJECT = "mcp-client";
const MCP_APPROVAL_SUBJECT_PREFIX = "mcp-approval:";
/** The pairing link a server prints at startup. */
const STARTUP_LINK_SUBJECT = "administrative-bootstrap";
const CLI_SESSION_SUBJECTS: ReadonlySet<string> = new Set([
  "cli-issued-session",
  STARTUP_LINK_SUBJECT,
]);
/**
 * Sign-ins made only by redeeming a pairing link. `t3 auth session issue` can name any subject, but
 * always issues a plain bearer token.
 */
const PAIRED_ONLY_METHODS: ReadonlySet<string> = new Set([
  "browser-session-cookie",
  "dpop-access-token",
]);
/** A person at a paired or bootstrapped device. Anything not named here fails closed. */
const INTERACTIVE_SUBJECTS: ReadonlySet<string> = new Set([
  "desktop-bootstrap",
  "one-time-token",
  "cloud-connect",
  "reusable-dev-token-child",
]);
/** Voice and scheduled credentials say what they are in their subject, so they cannot pass as a person. */
const VOICE_SUBJECT_PREFIXES = ["voice-", "voice:", "voice_"] as const;
const SCHEDULED_SUBJECT_PREFIXES = ["scheduled-", "scheduled:", "scheduled_"] as const;

const startsWithAny = (value: string, prefixes: ReadonlyArray<string>) =>
  prefixes.some((prefix) => value.startsWith(prefix));

export const classifyIngressSession = (session: IngressSessionIdentity): IngressPrincipal => {
  const scopes = new Set(session.scopes);
  const kind = ((): IngressPrincipalKind => {
    const { subject } = session;
    if (startsWithAny(subject, VOICE_SUBJECT_PREFIXES)) return "voice_token";
    if (startsWithAny(subject, SCHEDULED_SUBJECT_PREFIXES)) return "scheduled";
    if (subject === MCP_CLIENT_SUBJECT) return "mcp_agent";
    if (subject.startsWith(MCP_APPROVAL_SUBJECT_PREFIX)) return "peer_link";
    if (CLI_SESSION_SUBJECTS.has(subject)) return "cli_session";
    if (INTERACTIVE_SUBJECTS.has(subject)) return "interactive_ui";
    return "unknown";
  })();
  return { kind, scopes };
};

/** An MCP call made by an agent in a thread, which has no authenticated session of its own. */
export const AGENT_INGRESS_PRINCIPAL: IngressPrincipal = {
  kind: "mcp_agent",
  scopes: new Set(),
};

const TIER_CEILING: Readonly<Record<IngressPrincipalKind, IngressTrustTier>> = {
  interactive_ui: "interactive_authenticated",
  // Neither can show a person was present, so even a push-to-talk claim stops at ambient voice.
  cli_session: "ambient_voice",
  voice_token: "ambient_voice",
  mcp_agent: "autonomous",
  peer_link: "autonomous",
  scheduled: "autonomous",
  unknown: "unattested",
};

const CHANNELS_BY_KIND: Readonly<Record<IngressPrincipalKind, ReadonlySet<IngressChannel>>> = {
  interactive_ui: new Set([
    "interactive_ui",
    "mobile_ui",
    "voice_ptt",
    "voice_wake",
    "queue_cli",
    "unattested",
  ]),
  cli_session: new Set(["voice_ptt", "voice_wake", "queue_cli", "unattested"]),
  voice_token: new Set(["voice_ptt", "voice_wake", "unattested"]),
  mcp_agent: new Set(["mcp_agent", "unattested"]),
  peer_link: new Set(["mcp_agent", "unattested"]),
  scheduled: new Set(["scheduled", "unattested"]),
  unknown: new Set(["unattested"]),
};

const FALLBACK_CHANNEL: Readonly<Record<IngressPrincipalKind, IngressChannel>> = {
  interactive_ui: "unattested",
  cli_session: "queue_cli",
  voice_token: "unattested",
  mcp_agent: "mcp_agent",
  peer_link: "mcp_agent",
  scheduled: "scheduled",
  unknown: "unattested",
};

const GENERIC_LABEL: Readonly<Record<IngressChannel, string>> = {
  voice_wake: "Voice",
  voice_ptt: "Voice",
  interactive_ui: "Manual",
  mobile_ui: "Mobile",
  queue_cli: "Queue",
  mcp_agent: "Agent",
  scheduled: "Scheduled",
  unattested: "Unattested",
};

export const ingressTrustCeiling = (principal: IngressPrincipal): IngressTrustTier =>
  TIER_CEILING[principal.kind];

/**
 * The record the server keeps for what a sender claimed. The tier is the weakest of what the
 * channel can earn, what the sender wrote and what the principal may hold. A channel the principal
 * cannot speak for is replaced, with a plain label, because its device label is not evidence.
 * A missing claim is unattested.
 */
export const effectiveIngressProvenance = (
  claimed: IngressProvenance | undefined,
  principal: IngressPrincipal,
): IngressProvenance => {
  if (claimed === undefined) return UNATTESTED_INGRESS_PROVENANCE;
  const ceiling = ingressTrustCeiling(principal);
  const allowed = CHANNELS_BY_KIND[principal.kind].has(claimed.channel);
  const channel = allowed ? claimed.channel : FALLBACK_CHANNEL[principal.kind];
  const trustTier = weakerIngressTrustTier(
    weakerIngressTrustTier(ingressTrustTierForChannel(channel), claimed.trustTier),
    ceiling,
  );
  const { channel: _channel, trustTier: _trustTier, originLabel, ...rest } = claimed;
  return allowed
    ? { ...rest, channel, trustTier, originLabel }
    : { channel, trustTier, originLabel: GENERIC_LABEL[channel] };
};

/**
 * Only a person signed in on an interactive device may answer a destructive hold. Voice, scheduled,
 * agent, peer and unknown credentials never can, whatever scopes they carry.
 */
export const mayResolveDestructiveHold = (principal: IngressPrincipal): boolean =>
  principal.kind === "interactive_ui" && principal.scopes.has(AuthOrchestrationOperateScope);

/**
 * A person at a signed-in device who may operate threads. Unlike a destructive hold, this also
 * accepts someone who opened a server's startup link, when their sign-in rules out a command line.
 */
export const isSignedInPerson = (session: IngressSessionIdentity): boolean => {
  const { kind, scopes } = classifyIngressSession(session);
  return (
    scopes.has(AuthOrchestrationOperateScope) &&
    (kind === "interactive_ui" ||
      (session.subject === STARTUP_LINK_SUBJECT && PAIRED_ONLY_METHODS.has(session.method)))
  );
};
