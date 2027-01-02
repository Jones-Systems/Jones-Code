/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { RegistryContext } from "@effect/atom-react";
import type {
  EnvironmentConnectionPhase,
  EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import {
  applyServerConfigProjection,
  type ServerConfigProjection,
} from "@t3tools/client-runtime/state/server-config-projection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerConfig,
  ServerConfigIssue,
  ServerConfigStreamEvent,
} from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import type * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { SidebarMenu, SidebarMenuItem, SidebarProvider } from "~/components/ui/sidebar";
import { acknowledgeRpcRequest, trackRpcRequestSent } from "~/jones/hostStatus/requestLatencyState";
import { SidebarSlowRequestWarning } from "~/jones/hostStatus/SidebarSlowRequestWarning";
import { act, fakeTimers, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  configs: new Map<string, Atom.Writable<ServerConfig | null>>(),
  presentations: null as Atom.Writable<ReadonlyMap<EnvironmentId, EnvironmentPresentation>> | null,
}));

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      // One config atom per environment, as the real state has.
      configValueAtom: ((environmentId: string) => {
        const existing = state.configs.get(environmentId);
        if (existing !== undefined) return existing;
        const created = Atom.make<ServerConfig | null>(null).pipe(Atom.keepAlive);
        state.configs.set(environmentId, created);
        return created;
      }) as never,
    } as never,
  };
});

vi.mock(import("~/state/presentation"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  state.presentations = Atom.make<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>(
    new Map(),
  ).pipe(Atom.keepAlive);
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: state.presentations,
    },
  };
});

import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  SettingsFileHealthNotice,
  SidebarPullRequestWatchWarning,
} from "./SettingsFileHealthNotice";

const broken = EnvironmentId.make("broken-laptop");
const healthy = EnvironmentId.make("healthy-desktop");

const malformed: ServerConfigIssue = {
  kind: "settings.malformed",
  message: "Settings file /home/me/.t3/settings.json is not valid JSON.",
};
const keybindings: ServerConfigIssue = {
  kind: "keybindings.malformed-config",
  message: "bad keybindings",
};
const watchUnavailable: ServerConfigIssue = {
  kind: "pull-request-watch.unavailable",
  message: "The pull request watcher could not recover after repeated restarts.",
};

const settingsPatched = (
  settingsIssues: ReadonlyArray<ServerConfigIssue>,
): ServerConfigStreamEvent => ({
  version: 1,
  type: "settingsPatched",
  payload: { set: {}, settingsIssues },
});

const settingsUpdated = (settingsIssues?: ReadonlyArray<ServerConfigIssue>) =>
  ({
    version: 1,
    type: "settingsUpdated",
    payload: { settings: {}, ...(settingsIssues === undefined ? {} : { settingsIssues }) },
  }) as unknown as ServerConfigStreamEvent;

/** An environment's config, moved by the same projection the app applies to its stream. */
function connect(environmentId: EnvironmentId, issues: ReadonlyArray<ServerConfigIssue> = []) {
  let projection: Option.Option<ServerConfigProjection> = Option.some({
    config: { settings: {}, keybindings: [], issues } as unknown as ServerConfig,
    latestEvent: {} as ServerConfigStreamEvent,
    source: "live" as const,
  });
  const publish = (config: ServerConfig) => {
    const atom = state.configs.get(environmentId);
    if (atom === undefined) throw new Error(`No config atom was read for ${environmentId}`);
    return act(async () => appAtomRegistry.set(atom, config));
  };
  return {
    receive: async (event: ServerConfigStreamEvent) => {
      projection = applyServerConfigProjection(projection, event);
      await publish(Option.getOrThrow(projection).config);
    },
    publishCurrent: () => publish(Option.getOrThrow(projection).config),
  };
}

const notices = (
  <RegistryContext.Provider value={appAtomRegistry}>
    <SettingsFileHealthNotice environmentId={broken} environmentLabel="Broken laptop" />
    <SettingsFileHealthNotice environmentId={healthy} environmentLabel="Healthy desktop" />
  </RegistryContext.Provider>
);

const noticeCount = (screen: { readonly container: HTMLElement }) =>
  screen.container.querySelectorAll("[data-testid='settings-file-health-notice']").length;

describe("SettingsFileHealthNotice", () => {
  it("shows the affected environment's watcher outage until a patch clears it", async () => {
    state.configs.clear();
    await using screen = await render(notices);
    const laptop = connect(broken);
    const desktop = connect(healthy, [malformed]);
    await laptop.publishCurrent();
    await desktop.publishCurrent();

    await laptop.receive(settingsPatched([watchUnavailable]));
    const watchNotice = screen.getByTestId("pull-request-watch-health-notice");
    await expect.element(watchNotice).toBeVisible();
    await expect.element(watchNotice).toHaveTextContent(`Broken laptop${watchUnavailable.message}`);
    await expect
      .element(screen.getByText("The settings file on Broken laptop cannot be used"))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByText("The settings file on Healthy desktop cannot be used"))
      .toBeVisible();

    await laptop.receive(settingsPatched([]));
    await expect.element(watchNotice).not.toBeInTheDocument();
    await expect.element(screen.getByText(malformed.message)).toBeVisible();
  });

  it("warns about the environment whose settings file cannot be used, and only that one", async () => {
    state.configs.clear();
    await using screen = await render(notices);
    const laptop = connect(broken, [keybindings, malformed]);
    const desktop = connect(healthy);
    await laptop.publishCurrent();
    await desktop.publishCurrent();

    await expect
      .element(screen.getByText("The settings file on Broken laptop cannot be used"))
      .toBeVisible();
    await expect.element(screen.getByText(malformed.message)).toBeVisible();
    await expect
      .element(screen.getByText("The settings file on Healthy desktop cannot be used"))
      .not.toBeInTheDocument();
    // A keybindings issue is not a settings file issue.
    await expect.element(screen.getByText(keybindings.message)).not.toBeInTheDocument();
    expect(noticeCount(screen)).toBe(1);
  });

  it("appears when a settings update carries an issue, and clears when it carries none", async () => {
    state.configs.clear();
    await using screen = await render(notices);
    const laptop = connect(broken);
    await laptop.publishCurrent();
    expect(noticeCount(screen)).toBe(0);

    await laptop.receive(settingsUpdated([malformed]));
    await expect.element(screen.getByText(malformed.message)).toBeVisible();

    await laptop.receive(settingsUpdated([]));
    await expect.element(screen.getByText(malformed.message)).not.toBeInTheDocument();
    expect(noticeCount(screen)).toBe(0);
  });

  it("keeps the warning through an older server's settings update that omits the issues", async () => {
    state.configs.clear();
    await using screen = await render(notices);
    const laptop = connect(broken, [malformed]);
    await laptop.publishCurrent();
    await expect.element(screen.getByText(malformed.message)).toBeVisible();

    await laptop.receive(settingsUpdated());

    await expect.element(screen.getByText(malformed.message)).toBeVisible();
    expect(noticeCount(screen)).toBe(1);
  });

  it("shows nothing before the environment has reported a config", async () => {
    state.configs.clear();
    await using screen = await render(notices);
    expect(noticeCount(screen)).toBe(0);
  });
});

const remote = EnvironmentId.make("remote-build-box");

const primaryWatchUnavailable: ServerConfigIssue = {
  kind: "pull-request-watch.unavailable",
  message: "The pull request watcher on the primary host stopped polling GitHub.",
};

function makePresentation(
  environmentId: EnvironmentId,
  label: string,
  {
    phase = "connected",
    issues,
    serverLabel = label,
    includeServerConfig = true,
  }: {
    readonly phase?: EnvironmentConnectionPhase;
    readonly issues?: ReadonlyArray<ServerConfigIssue>;
    readonly serverLabel?: string;
    readonly includeServerConfig?: boolean;
  } = {},
): readonly [EnvironmentId, EnvironmentPresentation] {
  return [
    environmentId,
    {
      connection: { phase, error: null, traceId: null },
      entry: { target: { label } },
      serverConfig: includeServerConfig
        ? ({
            environment: { label: serverLabel },
            settings: {},
            keybindings: [],
            issues: issues ?? [],
          } as unknown as ServerConfig)
        : null,
    } as unknown as EnvironmentPresentation,
  ];
}

async function setPresentations(
  entries: ReadonlyArray<readonly [EnvironmentId, EnvironmentPresentation]>,
) {
  if (state.presentations === null) throw new Error("presentations atom not initialized");
  await act(async () => appAtomRegistry.set(state.presentations!, new Map(entries)));
}

const sidebarWarning = (
  <RegistryContext.Provider value={appAtomRegistry}>
    <SidebarProvider>
      <SidebarMenu>
        <SidebarPullRequestWatchWarning />
      </SidebarMenu>
      <span>sidebar-ready</span>
    </SidebarProvider>
  </RegistryContext.Provider>
);

describe("SidebarPullRequestWatchWarning", () => {
  it("shows the sidebar warning icon for connected primary and remote environments with watcher outages", async () => {
    await setPresentations([
      makePresentation(healthy, "Primary laptop", { issues: [] }),
      makePresentation(remote, "Remote build box", { issues: [watchUnavailable] }),
    ]);
    await using screen = await render(sidebarWarning);

    const warning = screen.getByTestId("sidebar-pull-request-watch-warning");
    await expect.element(warning).toBeVisible();
    expect(warning.element().getAttribute("aria-label")).toContain("Pull Requests");
    expect(warning.element().getAttribute("aria-label")).toContain("Remote build box");

    await warning.click();
    await expect.element(page.getByText("Remote build box", { exact: true })).toBeVisible();
    await expect.element(page.getByText(watchUnavailable.message)).toBeVisible();

    await setPresentations([
      makePresentation(healthy, "Primary laptop", { issues: [primaryWatchUnavailable] }),
      makePresentation(remote, "Remote build box", { issues: [watchUnavailable] }),
    ]);
    expect(warning.element().getAttribute("aria-label")).toContain("Primary laptop");
    expect(warning.element().getAttribute("aria-label")).toContain("Remote build box");
    await expect.element(page.getByText("Primary laptop", { exact: true })).toBeVisible();
    await expect.element(page.getByText(primaryWatchUnavailable.message)).toBeVisible();
    await expect.element(page.getByText(watchUnavailable.message)).toBeVisible();
  });

  it("ignores disconnected environments with stale pull-request-watch.unavailable issues", async () => {
    await setPresentations([
      makePresentation(healthy, "Primary laptop", { issues: [] }),
      makePresentation(broken, "Offline laptop", {
        phase: "offline",
        issues: [watchUnavailable],
      }),
      makePresentation(remote, "Reconnecting remote", {
        phase: "reconnecting",
        issues: [watchUnavailable],
      }),
    ]);
    await using screen = await render(sidebarWarning);
    await expect.element(screen.getByText("sidebar-ready")).toBeVisible();
    await expect
      .element(screen.getByTestId("sidebar-pull-request-watch-warning"))
      .not.toBeInTheDocument();

    // A previously connected affected environment clears once it disconnects.
    await setPresentations([
      makePresentation(remote, "Remote build box", {
        phase: "connected",
        issues: [watchUnavailable],
      }),
    ]);
    await expect.element(screen.getByTestId("sidebar-pull-request-watch-warning")).toBeVisible();

    await setPresentations([
      makePresentation(remote, "Remote build box", {
        phase: "offline",
        issues: [watchUnavailable],
      }),
    ]);
    await expect
      .element(screen.getByTestId("sidebar-pull-request-watch-warning"))
      .not.toBeInTheDocument();
  });

  it("clears automatically when pull-request-watch.unavailable disappears from serverConfig.issues", async () => {
    let projection: Option.Option<ServerConfigProjection> = Option.some({
      config: {
        environment: { label: "Remote build box" },
        settings: {},
        keybindings: [],
        issues: [],
      } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });
    const publishProjection = async () => {
      const config = Option.getOrThrow(projection).config;
      await setPresentations([
        makePresentation(remote, "Remote build box", {
          issues: config.issues,
        }),
      ]);
    };

    await publishProjection();
    await using screen = await render(sidebarWarning);
    const warning = screen.getByTestId("sidebar-pull-request-watch-warning");
    await expect.element(warning).not.toBeInTheDocument();

    projection = applyServerConfigProjection(projection, settingsPatched([watchUnavailable]));
    await publishProjection();
    await expect.element(warning).toBeVisible();

    projection = applyServerConfigProjection(projection, settingsPatched([]));
    await publishProjection();
    await expect.element(warning).not.toBeInTheDocument();
  });

  it("does not appear for settings.malformed or keybindings.malformed-config alone", async () => {
    await setPresentations([
      makePresentation(broken, "Broken laptop", { issues: [malformed, keybindings] }),
      makePresentation(healthy, "Healthy desktop", { includeServerConfig: false }),
    ]);
    await using screen = await render(sidebarWarning);
    await expect.element(screen.getByText("sidebar-ready")).toBeVisible();
    await expect
      .element(screen.getByTestId("sidebar-pull-request-watch-warning"))
      .not.toBeInTheDocument();
  });

  it("prefers serverConfig environment label and stays right-aligned beside slow request and update controls", async () => {
    await setPresentations([
      makePresentation(remote, "Target fallback label", {
        serverLabel: "Server authoritative label",
        issues: [watchUnavailable],
      }),
    ]);

    const footerRow = (showUpdatePill: boolean) => (
      <RegistryContext.Provider value={appAtomRegistry}>
        <SidebarProvider>
          <SidebarMenu className="w-80 flex-row items-center justify-end">
            {showUpdatePill ? (
              <SidebarMenuItem data-sidebar-update="" className="ms-auto shrink-0">
                <span>Update</span>
              </SidebarMenuItem>
            ) : null}
            <SidebarSlowRequestWarning />
            <SidebarPullRequestWatchWarning />
          </SidebarMenu>
        </SidebarProvider>
      </RegistryContext.Provider>
    );

    try {
      await act(() => {
        using _timers = fakeTimers({ now: new Date("2027-01-02T12:00:00Z") });
        trackRpcRequestSent("watch-layout-1", {
          environmentId: remote,
          environmentLabel: "Server authoritative label",
          method: "pullRequest.list",
        });
        vi.advanceTimersByTime(15_000);
      });

      for (const showUpdatePill of [false, true]) {
        await using screen = await render(footerRow(showUpdatePill));
        const watchButton = screen.getByTestId("sidebar-pull-request-watch-warning");
        await expect.element(watchButton).toBeVisible();
        expect(watchButton.element().getAttribute("aria-label")).toContain(
          "Server authoritative label",
        );
        expect(watchButton.element().getAttribute("aria-label")).not.toContain(
          "Target fallback label",
        );

        const slowButton = screen.container.querySelector("[data-slow-requests]");
        expect(slowButton).not.toBeNull();
        const slowRect = slowButton!.getBoundingClientRect();
        const watchRect = watchButton.element().getBoundingClientRect();
        // Both warnings stay clustered flush-right instead of splitting across an ms-auto gap.
        expect(watchRect.left - slowRect.right).toBeGreaterThanOrEqual(0);
        expect(watchRect.left - slowRect.right).toBeLessThanOrEqual(16);
        expect(slowRect.left).toBeGreaterThan(160);
      }
    } finally {
      acknowledgeRpcRequest("watch-layout-1");
    }
  });
});
