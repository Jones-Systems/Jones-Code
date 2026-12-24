/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import {
  applyServerConfigProjection,
  type ServerConfigProjection,
} from "@t3tools/client-runtime/state/server-config-projection";
import type {
  ServerConfig,
  ServerConfigIssue,
  ServerConfigStreamEvent,
} from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
}));

vi.mock("react-native", () => ({ View: Children }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));

import type { SettingsTarget } from "../../features/settings/settings-environment-filter";
import { SettingsFileHealthNotice } from "./SettingsFileHealthNotice";

const malformed: ServerConfigIssue = {
  kind: "settings.malformed",
  message: "Settings file /home/me/.t3/settings.json is not valid JSON.",
};
const keybindings: ServerConfigIssue = {
  kind: "keybindings.malformed-config",
  message: "bad keybindings",
};

const settingsUpdated = (settingsIssues?: ReadonlyArray<ServerConfigIssue>) =>
  ({
    version: 1,
    type: "settingsUpdated",
    payload: { settings: {}, ...(settingsIssues === undefined ? {} : { settingsIssues }) },
  }) as unknown as ServerConfigStreamEvent;

/** An environment whose config moves by the projection the app applies to its stream. */
function environment(
  environmentId: string,
  label: string,
  issues: ReadonlyArray<ServerConfigIssue> = [],
) {
  let projection: Option.Option<ServerConfigProjection> = Option.some({
    config: { settings: {}, keybindings: [], issues } as unknown as ServerConfig,
    latestEvent: {} as ServerConfigStreamEvent,
    source: "live" as const,
  });
  return {
    receive(event: ServerConfigStreamEvent) {
      projection = applyServerConfigProjection(projection, event);
    },
    target: (): SettingsTarget =>
      ({
        environmentId,
        label,
        serverConfig: Option.getOrThrow(projection).config,
      }) as unknown as SettingsTarget,
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
});

const show = (...environments: ReadonlyArray<ReturnType<typeof environment>>) =>
  act(() =>
    root.render(<SettingsFileHealthNotice targets={environments.map((entry) => entry.target())} />),
  );

describe("SettingsFileHealthNotice", () => {
  it("names the environment whose settings file cannot be used, and only that one", () => {
    show(
      environment("laptop", "Laptop", [keybindings, malformed]),
      environment("desktop", "Desktop"),
    );

    expect(container.textContent).toContain("The settings file on Laptop cannot be used");
    expect(container.textContent).toContain(malformed.message);
    expect(container.textContent).not.toContain("Desktop");
    expect(container.textContent).not.toContain(keybindings.message);
  });

  it("says nothing for an environment with a usable file, or a server that reports no issues", () => {
    const olderServer = environment("old", "Old server");
    // An older server's config has no issues at all.
    const config = olderServer.target().serverConfig as { issues?: unknown };
    delete config.issues;

    show(environment("desktop", "Desktop"), olderServer);

    expect(container.textContent).toBe("");
  });

  it("clears when the environment's next settings update carries no issues", () => {
    const laptop = environment("laptop", "Laptop");
    laptop.receive(settingsUpdated([malformed]));
    show(laptop);
    expect(container.textContent).toContain(malformed.message);

    laptop.receive(settingsUpdated([]));
    show(laptop);

    expect(container.textContent).toBe("");
  });

  it("keeps the warning through an older server's settings update that omits the issues", () => {
    const laptop = environment("laptop", "Laptop", [malformed]);
    show(laptop);

    laptop.receive(settingsUpdated());
    show(laptop);

    expect(container.textContent).toContain(malformed.message);
  });
});
