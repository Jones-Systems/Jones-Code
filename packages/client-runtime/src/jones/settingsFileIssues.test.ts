import type {
  ServerConfig,
  ServerConfigIssue,
  ServerConfigStreamEvent,
} from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { applyServerConfigProjection } from "../state/serverConfigProjection.ts";
import { replaceIssues, settingsFileIssuesOf } from "./settingsFileIssues.ts";

const keybindingIssue: ServerConfigIssue = {
  kind: "keybindings.malformed-config",
  message: "bad keybindings",
};
const settingsIssue: ServerConfigIssue = {
  kind: "settings.malformed",
  message: "Settings file /x is not valid JSON.",
};

const projection = (issues: ReadonlyArray<ServerConfigIssue>) =>
  Option.some({
    config: { settings: {}, keybindings: [], observability: {}, issues } as unknown as ServerConfig,
    latestEvent: {} as ServerConfigStreamEvent,
    source: "live" as const,
  });

const settingsUpdated = (settingsIssues?: ReadonlyArray<ServerConfigIssue>) =>
  ({
    version: 1,
    type: "settingsUpdated",
    payload: { settings: {}, ...(settingsIssues === undefined ? {} : { settingsIssues }) },
  }) as unknown as ServerConfigStreamEvent;

const issuesAfter = (
  current: ReturnType<typeof projection>,
  event: ServerConfigStreamEvent,
): ReadonlyArray<ServerConfigIssue> =>
  Option.getOrThrow(applyServerConfigProjection(current, event)).config.issues;

describe("settings file issues in the config projection", () => {
  it("adds and clears settings issues from settings events, keeping keybinding issues", () => {
    const withIssue = issuesAfter(projection([keybindingIssue]), settingsUpdated([settingsIssue]));
    expect(withIssue).toEqual([keybindingIssue, settingsIssue]);
    expect(issuesAfter(projection(withIssue), settingsUpdated([]))).toEqual([keybindingIssue]);
  });

  it("leaves issues alone when an older server's settings event has none", () => {
    const current = projection([keybindingIssue, settingsIssue]);
    const next = Option.getOrThrow(applyServerConfigProjection(current, settingsUpdated()));
    expect(next.config).toBe(Option.getOrThrow(current).config);
  });

  it("keeps settings issues through a keybindings update", () => {
    const event = {
      version: 1,
      type: "keybindingsUpdated",
      payload: { keybindings: [], issues: [] },
    } as unknown as ServerConfigStreamEvent;
    expect(issuesAfter(projection([keybindingIssue, settingsIssue]), event)).toEqual([
      settingsIssue,
    ]);
  });

  it("returns the same list when the issues did not change", () => {
    const current = [keybindingIssue, settingsIssue];
    expect(replaceIssues(current, [{ ...settingsIssue }], "settings")).toBe(current);
  });
});

describe("settingsFileIssuesOf", () => {
  it("keeps only the settings file issues", () => {
    expect(settingsFileIssuesOf([keybindingIssue, settingsIssue])).toEqual([settingsIssue]);
  });

  it("returns the same empty list when there are none, including for an older server", () => {
    const none = settingsFileIssuesOf([keybindingIssue]);
    expect(none).toEqual([]);
    expect(settingsFileIssuesOf(undefined)).toBe(none);
    expect(settingsFileIssuesOf([])).toBe(none);
  });
});
