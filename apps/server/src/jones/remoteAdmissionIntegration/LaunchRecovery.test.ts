import { describe, expect, it } from "@effect/vitest";
import {
  classifyLaunchEvidence,
  launchAttribution,
  recoveryIdentities,
  type LaunchAttributionInput,
  type LaunchEvidenceInput,
} from "./LaunchRecovery.ts";
const ids = recoveryIdentities("receiver-session", "request");
const base = (): LaunchEvidenceInput => ({
  keyed: true,
  abandonedClaim: true,
  readsComplete: true,
  liveClaim: false,
  expectedProjectId: "project",
  initialMessageRequested: true,
  observedAt: "2026-11-16T00:00:00.000Z",
  hashed: {
    commandId: ids.hashed,
    creation: null,
    creationProjectId: null,
    message: null,
    shell: null,
    claimMatches: true,
  },
  legacy: {
    commandId: ids.legacy,
    creation: null,
    creationProjectId: null,
    message: null,
    shell: null,
    claimMatches: true,
  },
});
const accepted = () => {
  const input = base();
  return {
    ...input,
    hashed: {
      ...input.hashed,
      creationProjectId: "project",
      creation: {
        commandId: ids.hashed,
        threadId: ids.hashed,
        commandType: "thread.create",
        status: "accepted" as const,
      },
    },
  };
};
describe("receipt-grounded receiver recovery", () => {
  it("uses the receiver namespace and exact initial message command", () => {
    expect(ids.legacy).toBe("mcp:launch:client%3Areceiver-session:request");
    expect(classifyLaunchEvidence(accepted()).evidence.initialMessageCommandId).toBe(
      `${ids.hashed}:initial-message`,
    );
  });
  it("missing projection confirms creation but never deletion", () => {
    const result = classifyLaunchEvidence(accepted()).result;
    expect(result.outcome).toBe("created");
    expect(result.stages.availability).toBe("unknown");
  });
  it("absence proves no thread only for a complete abandoned claim", () => {
    expect(classifyLaunchEvidence(base()).result.outcome).toBe("not_created");
    for (const override of [
      { abandonedClaim: false },
      { readsComplete: false },
      { keyed: false },
      { liveClaim: true },
    ])
      expect(classifyLaunchEvidence({ ...base(), ...override }).result.outcome).toBe("unknown");
  });
  it("contradictions beat positive evidence", () => {
    const input = accepted();
    expect(
      classifyLaunchEvidence({
        ...input,
        legacy: {
          ...input.legacy,
          shell: { id: ids.legacy, projectId: "project", deletedAt: null },
        },
      }).result.outcome,
    ).toBe("unknown");
    expect(
      classifyLaunchEvidence({ ...input, hashed: { ...input.hashed, claimMatches: false } }).result
        .outcome,
    ).toBe("unknown");
    expect(
      classifyLaunchEvidence({
        ...input,
        hashed: { ...input.hashed, shell: { id: ids.hashed, projectId: "wrong", deletedAt: null } },
      }).result.outcome,
    ).toBe("unknown");
  });
  it("scratch project identity comes from exact creation evidence and remains mandatory", () => {
    const input = { ...accepted(), expectedProjectId: null };
    expect(classifyLaunchEvidence(input).result.outcome).toBe("created");
    expect(
      classifyLaunchEvidence({
        ...input,
        hashed: { ...input.hashed, creationProjectId: null },
      }).result.outcome,
    ).toBe("unknown");
    expect(
      classifyLaunchEvidence({
        ...input,
        expectedProjectId: "another-request-project",
      }).evidence.contradictions,
    ).toContain("project_mismatch");
  });
  it("positive deletedAt is distinct from absence", () => {
    const input = accepted();
    const result = classifyLaunchEvidence({
      ...input,
      hashed: {
        ...input.hashed,
        shell: { id: ids.hashed, projectId: "project", deletedAt: "2026-11-16T01:00:00Z" },
      },
    }).result;
    expect(result.outcome).toBe("created");
    expect(result.stages.availability).toBe("deleted");
  });
  it("message receipt without creation is unknown", () => {
    const input = base();
    expect(
      classifyLaunchEvidence({
        ...input,
        hashed: {
          ...input.hashed,
          message: {
            commandId: `${ids.hashed}:initial-message`,
            threadId: ids.hashed,
            commandType: "message.dispatch",
            status: "accepted",
          },
        },
      }).result.outcome,
    ).toBe("unknown");
  });
});

describe("rejected creation and combined prompt classification", () => {
  const rejected = () => {
    const input = base();
    // A rejection writes no birth or link, so attribution is never established for it.
    return {
      ...input,
      hashed: {
        ...input.hashed,
        claimMatches: false,
        creation: {
          commandId: ids.hashed,
          threadId: ids.hashed,
          commandType: "thread.create",
          status: "rejected" as const,
        },
      },
    };
  };
  it("classifies a rejected creation as a clean refusal without attribution", () => {
    const proof = classifyLaunchEvidence(rejected());
    expect(proof.evidence.contradictions).toEqual([]);
    expect(proof.result).toMatchObject({
      outcome: "refused",
      reasonCode: "creation_rejected",
      stages: { creation: "refused", initialMessage: "unconfirmed" },
    });
  });
  it("still contradicts a rejection that also has a shell or message", () => {
    const input = rejected();
    expect(
      classifyLaunchEvidence({
        ...input,
        hashed: {
          ...input.hashed,
          shell: { id: ids.hashed, projectId: "project", deletedAt: null },
        },
      }).evidence.contradictions,
    ).toContain("rejected_creation_with_effect");
  });
  it("an accepted creation without attribution remains an invalid receipt", () => {
    const input = accepted();
    const proof = classifyLaunchEvidence({
      ...input,
      hashed: { ...input.hashed, claimMatches: false },
    });
    expect(proof.evidence.contradictions).toContain("invalid_receipt");
    expect(proof.result.outcome).toBe("unknown");
  });
  it("counts a prompt carried by the creation only when no separate message receipt exists", () => {
    const input = accepted();
    const carried = (hashed: Partial<typeof input.hashed>) =>
      classifyLaunchEvidence({
        ...input,
        hashed: { ...input.hashed, creationCarriesInitialMessage: true, ...hashed },
      }).result.stages.initialMessage;
    expect(carried({})).toBe("accepted");
    expect(
      carried({
        message: {
          commandId: `${ids.hashed}:initial-message`,
          threadId: ids.hashed,
          commandType: "message.dispatch",
          status: "rejected",
        },
      }),
    ).toBe("refused");
    expect(
      classifyLaunchEvidence({
        ...input,
        initialMessageRequested: false,
        hashed: { ...input.hashed, creationCarriesInitialMessage: true },
      }).result.stages.initialMessage,
    ).toBe("none");
    expect(classifyLaunchEvidence(input).result.stages.initialMessage).toBe("unconfirmed");
  });
});

describe("launch attribution", () => {
  const delegated = { environmentId: "sender", threadId: "origin" };
  const attribution = (override: Partial<LaunchAttributionInput> = {}): LaunchAttributionInput => ({
    sessionId: "session",
    threadId: "thread",
    birth: {
      threadId: "thread",
      projectId: "project",
      linkOriginSessionId: "session",
      delegatedFrom: null,
    },
    shellLinkOriginSessionId: null,
    claimedDelegation: null,
    links: [],
    expectedLink: {
      fromEnvironmentId: "sender",
      fromThreadId: "origin",
      toEnvironmentId: "receiver",
      assertedBy: "link:session",
    },
    ...override,
  });
  const link = (override: Record<string, string> = {}) => ({
    from_environment_id: "sender",
    from_thread_id: "origin",
    to_environment_id: "receiver",
    to_thread_id: "thread",
    asserted_by: "link:session",
    ...override,
  });
  const legacyBirth = {
    threadId: "thread",
    projectId: "project",
    linkOriginSessionId: null,
    delegatedFrom: null,
  };
  it("accepts a stamped birth with or without a corroborating link", () => {
    expect(launchAttribution(attribution())).toBe(true);
    expect(launchAttribution(attribution({ links: [link()] }))).toBe(true);
    expect(launchAttribution(attribution({ expectedLink: null }))).toBe(true);
  });
  it("fails on a missing or foreign birth, or another session's stamp", () => {
    expect(launchAttribution(attribution({ birth: null }))).toBe(false);
    expect(
      launchAttribution(attribution({ birth: { ...attribution().birth!, threadId: "other" } })),
    ).toBe(false);
    expect(
      launchAttribution(
        attribution({ birth: { ...attribution().birth!, linkOriginSessionId: "intruder" } }),
      ),
    ).toBe(false);
    expect(launchAttribution(attribution({ shellLinkOriginSessionId: "intruder" }))).toBe(false);
    expect(launchAttribution(attribution({ shellLinkOriginSessionId: "session" }))).toBe(true);
  });
  it("requires request and birth delegation to agree in both directions", () => {
    const birth = { ...attribution().birth!, delegatedFrom: delegated };
    expect(launchAttribution(attribution({ birth, claimedDelegation: delegated }))).toBe(true);
    expect(launchAttribution(attribution({ birth }))).toBe(false);
    expect(launchAttribution(attribution({ claimedDelegation: delegated }))).toBe(false);
    expect(
      launchAttribution(
        attribution({ birth, claimedDelegation: { ...delegated, threadId: "other" } }),
      ),
    ).toBe(false);
    expect(
      launchAttribution(
        attribution({ birth, claimedDelegation: { ...delegated, environmentId: "other" } }),
      ),
    ).toBe(false);
    expect(launchAttribution(attribution({ birth, claimedDelegation: "malformed" }))).toBe(false);
    // Keyed observation has no request payload to compare, so only the birth speaks.
    expect(launchAttribution(attribution({ birth, claimedDelegation: undefined }))).toBe(true);
  });
  it("fails any retained link that disagrees, but never one that is absent", () => {
    for (const override of [
      { asserted_by: "link:other" },
      { from_thread_id: "elsewhere" },
      { from_environment_id: "elsewhere" },
      { to_environment_id: "elsewhere" },
      { to_thread_id: "elsewhere" },
    ])
      expect(launchAttribution(attribution({ links: [link(override)] }))).toBe(false);
    expect(launchAttribution(attribution({ links: [link(), link({ asserted_by: "x" })] }))).toBe(
      false,
    );
    // A request with no origin thread cannot own a navigation link.
    expect(launchAttribution(attribution({ expectedLink: null, links: [link()] }))).toBe(false);
  });
  it("attributes an unstamped older birth only through its exact link and never when delegated", () => {
    expect(launchAttribution(attribution({ birth: legacyBirth, links: [link()] }))).toBe(true);
    expect(launchAttribution(attribution({ birth: legacyBirth }))).toBe(false);
    expect(
      launchAttribution(attribution({ birth: legacyBirth, links: [link({ asserted_by: "x" })] })),
    ).toBe(false);
    expect(
      launchAttribution(
        attribution({ birth: legacyBirth, links: [link()], claimedDelegation: delegated }),
      ),
    ).toBe(false);
    expect(
      launchAttribution(
        attribution({
          birth: { ...legacyBirth, delegatedFrom: delegated },
          links: [link()],
          claimedDelegation: delegated,
        }),
      ),
    ).toBe(false);
  });
});
