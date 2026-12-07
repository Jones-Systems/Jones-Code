import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  INGRESS_TRANSCRIPT_EXCERPT_MAX_LENGTH,
  IngressProvenance,
  IngressChannel,
  IngressTrustTier,
  UNATTESTED_INGRESS_PROVENANCE,
  ingressTrustTierForChannel,
  ingressTrustTierRank,
  isTaintedIngressTrustTier,
  isVoiceIngressChannel,
  weakerIngressTrustTier,
} from "./ingressProvenance.ts";

const decodeIngressChannel = Schema.decodeSync(IngressChannel);
const decodeIngressTrustTier = Schema.decodeSync(IngressTrustTier);

const decode = Schema.decodeUnknownSync(IngressProvenance);
const encode = Schema.encodeSync(IngressProvenance);

describe("IngressProvenance", () => {
  it("round-trips a full voice record", () => {
    const value = {
      channel: "voice_wake",
      trustTier: "ambient_voice",
      originLabel: "Voice · MacBook",
      captureId: "capture-1",
      wakePhrase: "hey jones",
      transcriptExcerpt: "clean up the finished worktrees",
      capturedAt: "2026-12-06T12:00:00.000Z",
      hostPosture: "home",
    } as const;
    expect(encode(decode(value))).toEqual(value);
  });

  it("accepts only the minimal fields for a manual record", () => {
    expect(
      decode({
        channel: "interactive_ui",
        trustTier: "interactive_authenticated",
        originLabel: "Manual · MacBook",
      }),
    ).toEqual({
      channel: "interactive_ui",
      trustTier: "interactive_authenticated",
      originLabel: "Manual · MacBook",
    });
  });

  it("rejects unknown channels, tiers and host postures", () => {
    const base = { channel: "voice_ptt", trustTier: "ptt_present", originLabel: "Voice" };
    expect(() => decode({ ...base, channel: "telepathy" })).toThrow();
    expect(() => decode({ ...base, trustTier: "root" })).toThrow();
    expect(() => decode({ ...base, hostPosture: "office" })).toThrow();
  });

  it("rejects a blank origin label and an over-long transcript excerpt", () => {
    const base = { channel: "voice_ptt", trustTier: "ptt_present", originLabel: "Voice" };
    expect(() => decode({ ...base, originLabel: "   " })).toThrow();
    expect(() =>
      decode({ ...base, transcriptExcerpt: "x".repeat(INGRESS_TRANSCRIPT_EXCERPT_MAX_LENGTH + 1) }),
    ).toThrow();
    expect(
      decode({ ...base, transcriptExcerpt: "x".repeat(INGRESS_TRANSCRIPT_EXCERPT_MAX_LENGTH) }),
    ).toBeDefined();
  });

  it("decodes every declared channel and tier", () => {
    for (const channel of IngressChannel.literals)
      expect(decodeIngressChannel(channel)).toBe(channel);
    for (const tier of IngressTrustTier.literals) expect(decodeIngressTrustTier(tier)).toBe(tier);
  });
});

describe("ingress trust ordering", () => {
  it("orders tiers from interactive to unattested", () => {
    const ordered = [
      "interactive_authenticated",
      "ptt_present",
      "ambient_voice",
      "autonomous",
      "unattested",
    ] as const;
    const ranks = ordered.map(ingressTrustTierRank);
    expect(ranks).toEqual([...ranks].toSorted((left, right) => right - left));
    expect(new Set(ranks).size).toBe(ordered.length);
  });

  it("picks the weaker tier and never upgrades", () => {
    expect(weakerIngressTrustTier("interactive_authenticated", "ambient_voice")).toBe(
      "ambient_voice",
    );
    expect(weakerIngressTrustTier("unattested", "interactive_authenticated")).toBe("unattested");
    expect(weakerIngressTrustTier("ptt_present", "ptt_present")).toBe("ptt_present");
  });

  it("maps each channel to its best attainable tier", () => {
    expect(ingressTrustTierForChannel("interactive_ui")).toBe("interactive_authenticated");
    expect(ingressTrustTierForChannel("mobile_ui")).toBe("interactive_authenticated");
    expect(ingressTrustTierForChannel("voice_ptt")).toBe("ptt_present");
    expect(ingressTrustTierForChannel("voice_wake")).toBe("ambient_voice");
    expect(ingressTrustTierForChannel("mcp_agent")).toBe("autonomous");
    expect(ingressTrustTierForChannel("scheduled")).toBe("autonomous");
    expect(ingressTrustTierForChannel("queue_cli")).toBe("unattested");
    expect(ingressTrustTierForChannel("unattested")).toBe("unattested");
  });

  it("taints everything except authenticated interactive input", () => {
    expect(isTaintedIngressTrustTier("interactive_authenticated")).toBe(false);
    for (const tier of ["ptt_present", "ambient_voice", "autonomous", "unattested"] as const)
      expect(isTaintedIngressTrustTier(tier)).toBe(true);
  });

  it("recognises only the two voice channels", () => {
    expect(IngressChannel.literals.filter(isVoiceIngressChannel)).toEqual([
      "voice_wake",
      "voice_ptt",
    ]);
  });

  it("gives queue dispatches without provenance the unattested record", () => {
    expect(decode(UNATTESTED_INGRESS_PROVENANCE)).toEqual(UNATTESTED_INGRESS_PROVENANCE);
    expect(UNATTESTED_INGRESS_PROVENANCE.trustTier).toBe("unattested");
  });
});
