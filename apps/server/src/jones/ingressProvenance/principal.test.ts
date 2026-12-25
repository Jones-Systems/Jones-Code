import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { IngressProvenance } from "@t3tools/contracts/jones/ingressProvenance";
import { describe, expect, it } from "vite-plus/test";

import {
  AGENT_INGRESS_PRINCIPAL,
  classifyIngressSession,
  effectiveIngressProvenance,
  ingressTrustCeiling,
  isSignedInPerson,
  mayResolveDestructiveHold,
} from "./principal.ts";

const session = (subject: string, scopes = [AuthOrchestrationOperateScope]) =>
  classifyIngressSession({ subject, method: "bearer-access-token", scopes });

describe("classifyIngressSession", () => {
  it("treats paired and bootstrapped devices as interactive", () => {
    for (const subject of ["desktop-bootstrap", "one-time-token", "cloud-connect"])
      expect(session(subject).kind).toBe("interactive_ui");
  });

  it("keeps CLI, agent, peer, voice and scheduled credentials out of the interactive class", () => {
    expect(session("cli-issued-session").kind).toBe("cli_session");
    expect(session("administrative-bootstrap").kind).toBe("cli_session");
    expect(session("mcp-client").kind).toBe("mcp_agent");
    expect(session("mcp-approval:peer-link:abc").kind).toBe("peer_link");
    expect(session("voice-capture").kind).toBe("voice_token");
    expect(session("voice:superwhisper").kind).toBe("voice_token");
    expect(session("scheduled-task:1").kind).toBe("scheduled");
  });

  it("fails closed for a subject it does not know", () => {
    expect(session("brand-new-credential").kind).toBe("unknown");
    expect(ingressTrustCeiling(session("brand-new-credential"))).toBe("unattested");
  });
});

describe("mayResolveDestructiveHold", () => {
  it("allows an interactive session that can operate orchestration", () => {
    expect(mayResolveDestructiveHold(session("desktop-bootstrap"))).toBe(true);
  });

  it("refuses an interactive session without the operate scope", () => {
    expect(
      mayResolveDestructiveHold(
        session("desktop-bootstrap", [AuthOrchestrationReadScope as never]),
      ),
    ).toBe(false);
  });

  it("refuses voice tokens, scheduled tasks, agents, peers, CLI and unknown credentials", () => {
    for (const subject of [
      "voice-capture",
      "scheduled-task:1",
      "mcp-client",
      "mcp-approval:peer-link:abc",
      "cli-issued-session",
      "mystery",
    ])
      expect(mayResolveDestructiveHold(session(subject))).toBe(false);
    expect(mayResolveDestructiveHold(AGENT_INGRESS_PRINCIPAL)).toBe(false);
  });
});

describe("isSignedInPerson", () => {
  const person = (subject: string, method: string, scopes = [AuthOrchestrationOperateScope]) =>
    isSignedInPerson({ subject, method, scopes });

  it("allows the devices that may answer a destructive hold", () => {
    for (const subject of ["desktop-bootstrap", "one-time-token", "cloud-connect"])
      expect(person(subject, "bearer-access-token")).toBe(true);
  });

  it("allows a startup link only through a sign-in that no command line can issue", () => {
    expect(person("administrative-bootstrap", "browser-session-cookie")).toBe(true);
    expect(person("administrative-bootstrap", "dpop-access-token")).toBe(true);
    expect(person("administrative-bootstrap", "bearer-access-token")).toBe(false);
    expect(person("administrative-bootstrap", "brand-new-method")).toBe(false);
  });

  it("refuses everyone else, whatever their sign-in method", () => {
    for (const subject of [
      "voice-capture",
      "scheduled-task:1",
      "mcp-client",
      "mcp-approval:peer-link:abc",
      "cli-issued-session",
      "mystery",
    ])
      for (const method of ["browser-session-cookie", "dpop-access-token", "bearer-access-token"])
        expect(person(subject, method)).toBe(false);
  });

  it("refuses a person who may not operate threads", () => {
    const readOnly = [AuthOrchestrationReadScope as never];
    expect(person("one-time-token", "browser-session-cookie", readOnly)).toBe(false);
    expect(person("administrative-bootstrap", "browser-session-cookie", readOnly)).toBe(false);
  });
});

describe("effectiveIngressProvenance", () => {
  const voice: IngressProvenance = {
    channel: "voice_wake",
    trustTier: "ambient_voice",
    originLabel: "Voice · MacBook",
    transcriptExcerpt: "clear the merged worktrees",
  };

  it("records unattested when the sender gives nothing", () => {
    expect(effectiveIngressProvenance(undefined, session("desktop-bootstrap")).trustTier).toBe(
      "unattested",
    );
  });

  it("keeps an honest interactive claim from an interactive device", () => {
    const claim: IngressProvenance = {
      channel: "interactive_ui",
      trustTier: "interactive_authenticated",
      originLabel: "Manual · MacBook",
    };
    expect(effectiveIngressProvenance(claim, session("desktop-bootstrap"))).toEqual(claim);
  });

  it("never raises a claim: a CLI session that claims an interactive tier is not interactive", () => {
    const claim: IngressProvenance = {
      channel: "interactive_ui",
      trustTier: "interactive_authenticated",
      originLabel: "Manual · MacBook",
    };
    const effective = effectiveIngressProvenance(claim, session("cli-issued-session"));
    expect(effective.trustTier).not.toBe("interactive_authenticated");
    expect(effective.channel).toBe("queue_cli");
    expect(effective.originLabel).toBe("Queue");
  });

  it("caps a push-to-talk claim from a credential that cannot show presence", () => {
    const claim: IngressProvenance = { ...voice, channel: "voice_ptt", trustTier: "ptt_present" };
    expect(effectiveIngressProvenance(claim, session("voice-capture")).trustTier).toBe(
      "ambient_voice",
    );
    expect(effectiveIngressProvenance(claim, session("desktop-bootstrap")).trustTier).toBe(
      "ptt_present",
    );
  });

  it("lets a claim lower its own tier", () => {
    const claim: IngressProvenance = { ...voice, trustTier: "unattested" };
    expect(effectiveIngressProvenance(claim, session("desktop-bootstrap")).trustTier).toBe(
      "unattested",
    );
  });

  it("lowers a channel's best tier below what the sender wrote", () => {
    const claim: IngressProvenance = {
      channel: "voice_wake",
      trustTier: "interactive_authenticated",
      originLabel: "Voice · MacBook",
    };
    expect(effectiveIngressProvenance(claim, session("desktop-bootstrap")).trustTier).toBe(
      "ambient_voice",
    );
  });

  it("keeps the excerpt and capture details of a claim the principal can make", () => {
    expect(effectiveIngressProvenance(voice, session("voice-capture"))).toEqual(voice);
  });

  it("drops capture details of a channel the principal cannot speak for", () => {
    const effective = effectiveIngressProvenance(voice, AGENT_INGRESS_PRINCIPAL);
    expect(effective.channel).toBe("mcp_agent");
    expect(effective.trustTier).toBe("autonomous");
    expect(effective).not.toHaveProperty("transcriptExcerpt");
  });
});
