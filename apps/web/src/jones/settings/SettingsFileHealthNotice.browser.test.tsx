/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { RegistryContext } from "@effect/atom-react";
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

import "~/index.css";
import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  configs: new Map<string, Atom.Writable<ServerConfig | null>>(),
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

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { SettingsFileHealthNotice } from "./SettingsFileHealthNotice";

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
