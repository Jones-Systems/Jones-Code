import { assert, describe, it } from "@effect/vitest";

import { UNATTESTED_INGRESS_PROVENANCE } from "@t3tools/contracts/jones/ingressProvenance";
import type { ResolvedRunLineage } from "../ingressProvenance/IngressProvenanceService.ts";
import { REQUEST_DESTRUCTIVE_BATCH_APPROVAL_TOOL, holdOriginFor, toolkit } from "./tools.ts";

const lineage = (channel: ResolvedRunLineage["channel"], excerpt?: string): ResolvedRunLineage => ({
  rootIngressId: "cmd-1",
  channel,
  trustTier: "ambient_voice",
  originLabel: "Voice · MacBook",
  provenance: {
    channel,
    trustTier: "ambient_voice",
    originLabel: "Voice · MacBook",
    ...(excerpt === undefined ? {} : { transcriptExcerpt: excerpt }),
  },
  viaTool: null,
});

describe("holdOriginFor", () => {
  it("calls a run with no recorded lineage manual and carries no excerpt", () => {
    assert.deepStrictEqual(holdOriginFor(undefined), {
      origin: { channel: "interactive_ui", originLabel: "Manual", isVoice: false },
      transcriptExcerpt: undefined,
    });
  });

  it("carries the short excerpt for a voice run", () => {
    assert.deepStrictEqual(holdOriginFor(lineage("voice_wake", "clean up the worktrees")), {
      origin: { channel: "voice_wake", originLabel: "Voice · MacBook", isVoice: true },
      transcriptExcerpt: "clean up the worktrees",
    });
    assert.strictEqual(holdOriginFor(lineage("voice_ptt")).origin.isVoice, true);
  });

  it("never carries an excerpt for a run that did not come from voice", () => {
    const result = holdOriginFor(lineage("mcp_agent", "should not appear"));
    assert.isFalse(result.origin.isVoice);
    assert.isUndefined(result.transcriptExcerpt);
    assert.isUndefined(holdOriginFor({ ...lineage("scheduled", "x") }).transcriptExcerpt);
  });

  it("does not claim any speaker verification in what the owner reads", () => {
    const origin = JSON.stringify(holdOriginFor(lineage("voice_wake")).origin);
    assert.notMatch(origin, /verif|speaker/i);
    assert.notMatch(JSON.stringify(UNATTESTED_INGRESS_PROVENANCE), /verif|speaker/i);
  });
});

describe("t3_request_destructive_batch_approval", () => {
  const tool = toolkit.tools[REQUEST_DESTRUCTIVE_BATCH_APPROVAL_TOOL];

  it("is registered under its published name", () => {
    assert.strictEqual(
      REQUEST_DESTRUCTIVE_BATCH_APPROVAL_TOOL,
      "t3_request_destructive_batch_approval",
    );
    assert.strictEqual(tool.name, REQUEST_DESTRUCTIVE_BATCH_APPROVAL_TOOL);
  });

  it("tells the agent how to group and who may answer", () => {
    const description = tool.description ?? "";
    assert.include(description, "ONE item with `members`");
    assert.include(description, "distinct risk");
    assert.include(description, "`riskLabel`");
    assert.include(description, "Agents, scheduled tasks and voice cannot answer a hold");
    assert.include(description, "clientRequestId");
    assert.notMatch(description, /speaker|verified/i);
  });
});
