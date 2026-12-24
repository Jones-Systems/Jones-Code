import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

import {
  canOneClickUpdateProviderCandidate,
  collectProviderUpdateCandidates,
  hasOneClickUpdateProviderCandidate,
  propagateFleetProviderLatestVersions,
  providerUpdateNotificationKey,
  type ProviderUpdateCandidate,
} from "./index.ts";

const checkedAt = "2026-10-16T10:00:00.000Z";
const laterCheckedAt = "2026-10-16T10:01:00.000Z";

function provider(id: string, overrides: Partial<ServerProvider> = {}): ProviderUpdateCandidate {
  return {
    driver: ProviderDriverKind.make("codex"),
    instanceId: ProviderInstanceId.make(id),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      canUpdate: true,
      updateCommand: "npm install -g provider",
      checkedAt,
      message: "Update available.",
    },
    ...overrides,
  } as ProviderUpdateCandidate;
}

function targets(providers: ReadonlyArray<ServerProvider>) {
  return collectProviderUpdateCandidates(providers)
    .filter((candidate) => canOneClickUpdateProviderCandidate(candidate, providers))
    .map((candidate) => candidate.instanceId);
}

describe("provider update instance selection", () => {
  it.each(["npm install -g provider", "bun add -g provider"])(
    "keeps both instances when the sibling command is %s",
    (updateCommand) => {
      const first = provider("personal");
      const second = provider("work", {
        versionAdvisory: { ...first.versionAdvisory, updateCommand },
      });
      expect(targets([first, second, first])).toEqual(["personal", "work"]);
    },
  );

  it.each(["manual", "disabled", "broken", "unsupported", "queued", "running"] as const)(
    "excludes only the %s sibling",
    (guard) => {
      const valid = provider("valid");
      const sibling = provider("sibling", {
        ...(guard === "manual"
          ? {
              versionAdvisory: { ...valid.versionAdvisory, canUpdate: false, updateCommand: null },
            }
          : {}),
        ...(guard === "disabled" ? { enabled: false } : {}),
        ...(guard === "broken" || guard === "unsupported"
          ? {
              compatibilityAdvisory: {
                status: "supported",
                latestVersionStatus: guard,
                message: null,
                recommendedRange: null,
                recommendedVersion: null,
              },
            }
          : {}),
        ...(guard === "queued" || guard === "running"
          ? {
              updateState: {
                status: guard,
                startedAt: checkedAt,
                finishedAt: null,
                message: "Updating provider.",
                output: null,
              },
            }
          : {}),
      });
      expect(targets([valid, sibling])).toEqual(["valid"]);
      expect(targets([sibling, valid])).toEqual(["valid"]);
    },
  );

  it("offers a managed runtime that has no update command, but not a manual one", () => {
    const snapshot = provider("managed");
    const manual = provider("manual", {
      versionAdvisory: { ...snapshot.versionAdvisory, canUpdate: false, updateCommand: null },
    });
    expect(
      targets([
        {
          ...snapshot,
          versionAdvisory: { ...snapshot.versionAdvisory, updateCommand: null },
        },
        manual,
      ]),
    ).toEqual(["managed"]);
  });

  it.each([false, true])("uses the newest snapshot before filtering (reverse=%s)", (reverse) => {
    const old = provider("personal");
    const current: ServerProvider = {
      ...old,
      checkedAt: laterCheckedAt,
      versionAdvisory: { ...old.versionAdvisory, status: "current" },
    };
    const snapshots = reverse ? [old, current] : [current, old];
    expect(targets(snapshots)).toEqual([]);
    expect(canOneClickUpdateProviderCandidate(old, snapshots)).toBe(false);
  });

  it("uses the newest busy state even when the caller retains an older candidate", () => {
    const old = provider("personal");
    const busy = provider("personal", {
      checkedAt: laterCheckedAt,
      updateState: {
        status: "running",
        startedAt: checkedAt,
        finishedAt: null,
        message: "Updating provider.",
        output: null,
      },
    });
    expect(hasOneClickUpdateProviderCandidate(old, [old, busy])).toBe(true);
    expect(canOneClickUpdateProviderCandidate(old, [old, busy])).toBe(false);
  });

  it("does not borrow eligibility from another instance", () => {
    expect(canOneClickUpdateProviderCandidate(provider("missing"), [provider("other")])).toBe(
      false,
    );
  });

  it("tracks membership and action availability without depending on snapshot order", () => {
    const first = provider("personal");
    const second = provider("work");
    expect(providerUpdateNotificationKey([first, second])).toBe(
      providerUpdateNotificationKey([second, first, first]),
    );
    expect(providerUpdateNotificationKey([first])).not.toBe(
      providerUpdateNotificationKey([second]),
    );
    expect(providerUpdateNotificationKey([first])).not.toBe(
      providerUpdateNotificationKey([
        { ...first, versionAdvisory: { ...first.versionAdvisory, canUpdate: false } },
      ]),
    );
  });
});

const mini = EnvironmentId.make("mini");
const vps = EnvironmentId.make("vps");

function currentProvider(
  id: string,
  advisory: Partial<NonNullable<ServerProvider["versionAdvisory"]>> = {},
  overrides: Partial<Omit<ServerProvider, "versionAdvisory">> = {},
) {
  const snapshot = provider(id);
  return {
    ...snapshot,
    version: "0.117.0",
    ...overrides,
    versionAdvisory: {
      ...snapshot.versionAdvisory,
      status: "current",
      currentVersion: "0.117.0",
      latestVersion: "0.117.0",
      message: "Up to date.",
      ...advisory,
    },
  } satisfies ServerProvider;
}

function latestProvider(latestVersion = "0.118.0") {
  return currentProvider("wallace", { status: "behind_latest", latestVersion });
}

function propagate(
  miniProviders: ReadonlyArray<ServerProvider>,
  vpsProviders: ReadonlyArray<ServerProvider>,
) {
  return propagateFleetProviderLatestVersions(
    new Map([
      [mini, miniProviders],
      [vps, vpsProviders],
    ]),
  );
}

function compatibility(latestVersionStatus: "broken" | "unsupported") {
  return {
    status: "supported",
    latestVersionStatus,
    message: null,
    recommendedRange: null,
    recommendedVersion: null,
  } satisfies ServerProvider["compatibilityAdvisory"];
}

describe("fleet provider latest versions", () => {
  it("promotes stale advisories on another machine while preserving local update settings", () => {
    const source = latestProvider();
    const remote = currentProvider("codex", { canInstallVersion: true });
    const manual = currentProvider("manual", { canUpdate: false, updateCommand: null });
    const result = propagate([source], [remote, manual]);

    expect(result.get(mini)?.[0]).toBe(source);
    expect(result.get(vps)).toEqual(
      [remote, manual].map((snapshot) => ({
        ...snapshot,
        versionAdvisory: {
          ...snapshot.versionAdvisory,
          status: "behind_latest",
          latestVersion: "0.118.0",
        },
      })),
    );
    expect(remote.versionAdvisory.status).toBe("current");
  });

  it("promotes sibling instances on the same machine", () => {
    const source = latestProvider();
    const sibling = currentProvider("malcolm");
    const result = propagate([source, sibling], []);

    expect(
      collectProviderUpdateCandidates(result.get(mini) ?? []).map((entry) => entry.instanceId),
    ).toEqual(["wallace", "malcolm"]);
  });

  it("shares the highest stable release even when its source is already current", () => {
    const updated = currentProvider("updated", {
      currentVersion: "0.120.0",
      latestVersion: "0.120.0",
    });
    const result = propagate([updated, latestProvider("0.119.0")], [currentProvider("codex")]);

    expect(result.get(mini)?.[0]).toBe(updated);
    expect(result.get(vps)?.[0]?.versionAdvisory).toMatchObject({
      status: "behind_latest",
      latestVersion: "0.120.0",
    });
  });

  it("keeps release evidence isolated by driver", () => {
    const claude = currentProvider(
      "claude",
      {},
      { driver: ProviderDriverKind.make("claudeAgent") },
    );
    expect(propagate([latestProvider()], [claude]).get(vps)?.[0]).toBe(claude);
  });

  it.each([
    { label: "disabled", snapshot: { ...latestProvider(), enabled: false } },
    {
      label: "broken",
      snapshot: { ...latestProvider(), compatibilityAdvisory: compatibility("broken") },
    },
    {
      label: "unsupported",
      snapshot: { ...latestProvider(), compatibilityAdvisory: compatibility("unsupported") },
    },
    { label: "prerelease", snapshot: latestProvider("0.119.0-beta.1") },
    { label: "unparseable", snapshot: latestProvider("rolling") },
  ])("does not share a $label release", ({ snapshot }) => {
    const remote = currentProvider("codex");
    expect(propagate([snapshot], [remote]).get(vps)?.[0]).toBe(remote);
  });

  it.each([
    currentProvider("disabled", {}, { enabled: false }),
    currentProvider("broken", {}, { compatibilityAdvisory: compatibility("broken") }),
    currentProvider("unsupported", {}, { compatibilityAdvisory: compatibility("unsupported") }),
    currentProvider("no-release-check", { latestVersion: null }),
    currentProvider("unversioned", { currentVersion: null }, { installedVersion: null }),
    currentProvider("unparseable", { currentVersion: "unknown" }),
    currentProvider("already-current", { currentVersion: "0.118.0" }),
    currentProvider("installed-newer", { currentVersion: "0.119.0" }),
    currentProvider("already-advertised", { latestVersion: "0.118.0" }),
    currentProvider("newer-prerelease-advertised", { latestVersion: "0.119.0-beta.1" }),
  ])("leaves $instanceId unchanged", (snapshot) => {
    expect(propagate([latestProvider()], [snapshot]).get(vps)?.[0]).toBe(snapshot);
  });

  it("preserves snapshots without a version advisory", () => {
    const { versionAdvisory: _, ...snapshot } = currentProvider("legacy");
    expect(propagate([latestProvider()], [snapshot]).get(vps)?.[0]).toBe(snapshot);
  });

  it("uses the installed version when present and the legacy version when absent", () => {
    const installed = currentProvider(
      "installed",
      { currentVersion: null },
      { installedVersion: "0.117.1", version: "0.117.2" },
    );
    const legacy = currentProvider("legacy", { currentVersion: null }, { version: "0.117.2" });

    expect(
      propagate([latestProvider()], [installed, legacy])
        .get(vps)
        ?.map((snapshot) => snapshot.versionAdvisory?.currentVersion),
    ).toEqual(["0.117.1", "0.117.2"]);
  });

  it("uses the freshest snapshot per instance within each environment", () => {
    const oldest = latestProvider("0.120.0");
    const freshest = { ...latestProvider(), checkedAt: laterCheckedAt };
    const remote = currentProvider("wallace");
    const latestRemote = { ...remote, checkedAt: laterCheckedAt };

    const result = propagate([freshest, oldest], [remote, latestRemote]);
    expect(result.get(mini)).toEqual([freshest]);
    expect(result.get(vps)).toEqual([
      {
        ...latestRemote,
        versionAdvisory: {
          ...latestRemote.versionAdvisory,
          status: "behind_latest",
          latestVersion: "0.118.0",
        },
      },
    ]);
  });

  it("holds an already-up-to-date result through later observations of the same release", () => {
    const firstReport = { ...latestProvider(), checkedAt: laterCheckedAt };
    const laterReport = currentProvider("later", {
      currentVersion: "v0.118.0",
      latestVersion: "v0.118.0",
      checkedAt: laterCheckedAt,
    });
    const remote = currentProvider(
      "codex",
      {},
      {
        updateState: {
          status: "succeeded",
          startedAt: checkedAt,
          finishedAt: checkedAt,
          message: "Already up to date.",
          output: null,
        },
      },
    );

    expect(propagate([laterReport, firstReport], [remote]).get(vps)?.[0]).toBe(remote);
    expect(propagate([firstReport, laterReport], [remote]).get(vps)?.[0]).toBe(remote);

    const newRelease = currentProvider(
      "later",
      {
        currentVersion: "0.119.0",
        latestVersion: "0.119.0",
        checkedAt: null,
      },
      { checkedAt: laterCheckedAt },
    );
    expect(
      propagate([firstReport, newRelease], [remote]).get(vps)?.[0]?.versionAdvisory,
    ).toMatchObject({ status: "behind_latest", latestVersion: "0.119.0" });
  });
});
