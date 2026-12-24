import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FleetPublicationReceipt } from "@t3tools/client-runtime/jones/fleet-updates";
import {
  describePublication,
  describePublicationReceipt,
  formatFleetTime,
  selectPublicationReceipt,
} from "./publicationStatus";
import { describeFollower } from "./followerStatus";

const source = {
  repository: "Jones-Systems/Jones-Code",
  sha: "a".repeat(40),
  tree: "b".repeat(40),
};
const receipt: FleetPublicationReceipt = {
  enrollment: {
    environmentId: EnvironmentId.make("vps"),
    enrollmentId: "11111111-1111-4111-8111-111111111111",
    enabled: true,
    continueRunningThreads: false,
  },
  outcome: "observed",
  observedAt: "2026-11-12T11:00:00.000Z",
  follower: {
    protocol: 1,
    leaderSource: "c".repeat(40),
    leaderPublishedAt: "2026-10-20T11:00:00.000Z",
    state: "current",
  },
};
const directiveReceipt = {
  ...receipt,
  outcome: "directive-held",
  publicationAcknowledged: true,
  follower: {
    ...receipt.follower!,
    leaderSource: source.sha,
    leaderPublishedAt: "2026-11-10T11:00:00.000Z",
    planDirective: {
      directiveId: "22222222-2222-4222-8222-222222222222",
      mode: "manual-review",
      targetSource: "d".repeat(40),
      targetTree: "e".repeat(40),
      issuedAt: "2026-11-05T11:00:00.000Z",
    },
  },
} satisfies FleetPublicationReceipt;

describe("fleet publication copy", () => {
  it.each([
    ["plan-managed", "update plan"],
    ["unproved", "native proof missing"],
    ["blocked", "native verification blocked"],
    ["unavailable", "native proof unavailable"],
  ] as const)("shows the %s publication hold separately from native identity", (code, reason) => {
    expect(
      describePublication({ kind: "withheld", code, message: "Native detail." }, source.sha),
    ).toContain(
      `Automatic publication withheld (${reason}). Verified running laptop build aaaaaaa.`,
    );
  });

  it("distinguishes native authorization from the host's older receipt", () => {
    expect(
      describePublication(
        {
          kind: "ordinary-verified",
          source: { ...source, repository: "Jones-Systems/Jones-Code" },
        },
        source.sha,
      ),
    ).toBe("Verified running laptop build aaaaaaa. Publication authorized for aaaaaaa.");
    expect(describePublicationReceipt("VPS", receipt, source.sha)).toBe(
      "VPS: last reported laptop build ccccccc, published Oct 20, 2026, 7:00 AM EDT · report is stale · host status observed.",
    );
    expect(describePublicationReceipt("VPS", receipt)).not.toContain("report is stale");
  });

  it("gives an unproved laptop a verification path and keeps older grants historical", () => {
    expect(
      describePublication({ kind: "withheld", code: "unproved", message: "Native detail." }),
    ).toContain("Open Install status to check laptop verification.");
    expect(
      describePublication({
        kind: "committed",
        source: { ...source, repository: "Jones-Systems/Jones-Code" },
      }),
    ).toBe(
      "Laptop running build verification is unavailable. Publication was last authorized for aaaaaaa.",
    );
  });

  it("keeps missing/offline acknowledgement and missing timestamps explicit", () => {
    expect(describePublicationReceipt("VPS", undefined)).toBe(
      "VPS: host report unknown; not reached yet.",
    );
    expect(describePublicationReceipt("VPS", { ...receipt, outcome: "unknown" })).toContain(
      "latest host acknowledgement could not be confirmed",
    );
    const unreachable = describePublicationReceipt(
      "VPS",
      { ...receipt, outcome: "unknown", failure: "unreachable" },
      source.sha,
    );
    expect(unreachable).toContain("host status could not be read");
    expect(unreachable).not.toContain("report is stale");
    expect(
      describePublicationReceipt("VPS", {
        ...receipt,
        follower: { protocol: 1, leaderSource: source.sha, state: "current" },
      }),
    ).toContain("aaaaaaa, published time unknown");
    expect(
      describePublicationReceipt("VPS", {
        ...receipt,
        follower: { protocol: 1, leaderSource: null, state: "waiting-for-leader" },
      }),
    ).toContain("last reported laptop build unknown");
    expect(
      describePublicationReceipt("VPS", {
        ...receipt,
        outcome: "directive-held",
        publicationAcknowledged: true,
      }),
    ).toContain("publication acknowledged · manual review directive retained");
  });

  it("shows the retained directive target and issue time beside a newer Laptop publication", () => {
    expect(describePublicationReceipt("VPS", directiveReceipt, source.sha)).toBe(
      "VPS: last reported laptop build aaaaaaa, published Nov 10, 2026, 6:00 AM EST · publication acknowledged · manual review directive retained for ddddddd, issued Nov 5, 2026, 6:00 AM EST.",
    );
  });

  it("keeps both receipts visible when the running Laptop matches the directive target", () => {
    const { targetSource } = directiveReceipt.follower.planDirective;
    const description = describePublicationReceipt("VPS", directiveReceipt, targetSource);
    expect(description).toContain("last reported laptop build aaaaaaa");
    expect(description).toContain("manual review directive retained for ddddddd, issued Nov 5");
    expect(description).not.toContain("report is stale");
  });

  it("labels retained directive details as historical after an unavailable host read", () => {
    const unavailable = selectPublicationReceipt(receipt.enrollment, [directiveReceipt], {
      status: null,
      observedAt: "2026-11-13T11:00:00.000Z",
      unavailable: true,
    });
    expect(describePublicationReceipt("VPS", unavailable, source.sha)).toBe(
      "VPS: last reported laptop build aaaaaaa, published Nov 10, 2026, 6:00 AM EST · host status could not be read · manual review directive last reported for ddddddd, issued Nov 5, 2026, 6:00 AM EST.",
    );
  });

  it("leaves a legacy hold's missing directive details unknown", () => {
    const description = describePublicationReceipt("VPS", {
      ...receipt,
      outcome: "directive-held",
      follower: { protocol: 1, leaderSource: source.sha, state: "current" },
    });
    expect(description).toBe(
      "VPS: last reported laptop build aaaaaaa, published time unknown · manual review directive retained.",
    );
  });

  it("uses Eastern time with the correct seasonal abbreviation", () => {
    expect(formatFleetTime("2026-10-20T11:00:00.000Z")).toBe("Oct 20, 2026, 7:00 AM EDT");
    expect(formatFleetTime("2026-11-12T11:00:00.000Z")).toBe("Nov 12, 2026, 6:00 AM EST");
    expect(formatFleetTime("invalid")).toBe("time unknown");
  });

  it("rejects late reports for retired enrollments and gives a newer failed read precedence", () => {
    const enrollment = receipt.enrollment;
    const local = { status: null, observedAt: undefined, unavailable: false };
    expect(
      selectPublicationReceipt({ ...enrollment, enabled: false }, [receipt], local),
    ).toBeUndefined();
    expect(
      selectPublicationReceipt({ ...enrollment, enrollmentId: "new-enrollment" }, [receipt], local),
    ).toBeUndefined();
    expect(
      selectPublicationReceipt({ ...enrollment, continueRunningThreads: true }, [receipt], local),
    ).toBeUndefined();
    expect(selectPublicationReceipt(enrollment, [receipt], local)).toBe(receipt);
    expect(
      selectPublicationReceipt(enrollment, [receipt], {
        status: null,
        observedAt: "2026-11-12T12:00:00.000Z",
        unavailable: true,
      }),
    ).toMatchObject({ outcome: "unknown", enrollment });
    expect(
      selectPublicationReceipt(enrollment, [receipt], {
        status: null,
        observedAt: "2026-11-12T10:00:00.000Z",
        unavailable: true,
      }),
    ).toBe(receipt);
  });

  it("keeps the laptop's plan hold visible after a newer successful host status read", () => {
    const { enrollment } = receipt;
    const held = selectPublicationReceipt(enrollment, [{ ...receipt, outcome: "plan-held" }], {
      status: {
        operationProtocol: 1,
        environmentId: enrollment.environmentId,
        enrollment,
        operation: null,
        update: null,
        follower: receipt.follower!,
      },
      observedAt: "2026-11-12T12:00:00.000Z",
      unavailable: false,
    });
    expect(held?.outcome).toBe("plan-held");
    expect(describePublicationReceipt("VPS", held, source.sha)).toContain(
      "publication waits for this host's plan",
    );
    expect(describePublicationReceipt("VPS", held, source.sha)).not.toContain("report is stale");
  });
});

const leaderSource = "b".repeat(40);
const time = (iso: string) => iso.slice(11, 16);

describe("following host status line", () => {
  it("names the laptop's build and why an install waits", () => {
    expect(
      describeFollower({ protocol: 1, leaderSource: null, state: "waiting-for-leader" }, time),
    ).toBe("Waiting for the laptop to report a build");
    expect(
      describeFollower({
        protocol: 1,
        leaderSource,
        state: "waiting-for-leader",
        reason: "This host runs a newer build than the last one the laptop reported.",
      }),
    ).toBe("This host runs a newer build than the last one the laptop reported.");
    expect(
      describeFollower(
        {
          protocol: 1,
          leaderSource,
          state: "waiting-for-quiet",
          reason: "Waiting for terminal commands (1) to finish.",
          notBefore: "2026-10-20T10:30:00.000Z",
        },
        time,
      ),
    ).toBe(
      "Ready to install bbbbbbb when the host is quiet · Waiting for terminal commands (1) to finish. · not before 10:30",
    );
    expect(describeFollower({ protocol: 1, leaderSource, state: "current" }, time)).toBe(
      "On the last build the laptop reported bbbbbbb",
    );
    expect(
      describeFollower(
        { protocol: 1, leaderSource, state: "prepare-blocked", reason: "Not qualified." },
        time,
      ),
    ).toBe("Couldn't prepare bbbbbbb · Not qualified.");
  });
});
