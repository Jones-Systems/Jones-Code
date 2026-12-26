import {
  type ServerConfig,
  type ServerConfigIssue,
  ServerConfigStreamEvent,
  replaceServerConfigIssues,
} from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { applyServerConfigProjection } from "../state/serverConfigProjection.ts";
import { pullRequestWatchIssueOf, settingsFileIssuesOf } from "./settingsFileIssues.ts";

const decodeConfigEvent = Schema.decodeSync(ServerConfigStreamEvent);

const keybindingIssue: ServerConfigIssue = {
  kind: "keybindings.malformed-config",
  message: "bad keybindings",
};
const settingsIssue: ServerConfigIssue = {
  kind: "settings.malformed",
  message: "Settings file /x is not valid JSON.",
};
const watchIssue: ServerConfigIssue = {
  kind: "pull-request-watch.unavailable",
  message: "The pull request watcher could not recover after repeated restarts.",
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
    expect(replaceServerConfigIssues(current, [{ ...settingsIssue }], "settings")).toBe(current);
  });

  it("keeps a watch outage through keybinding updates and clears it with a settings patch", () => {
    const settingsPatched = (settingsIssues: ReadonlyArray<ServerConfigIssue>) =>
      decodeConfigEvent({
        version: 1,
        type: "settingsPatched",
        payload: { set: {}, settingsIssues },
      });
    const down = issuesAfter(
      projection([keybindingIssue, settingsIssue]),
      settingsPatched([settingsIssue, watchIssue]),
    );
    expect(down).toEqual([keybindingIssue, settingsIssue, watchIssue]);
    expect(pullRequestWatchIssueOf(down)).toEqual(watchIssue);
    const keybindingsUpdated: ServerConfigStreamEvent = {
      version: 1,
      type: "keybindingsUpdated",
      payload: { keybindings: [], issues: [] },
    };
    const afterKeybindings = issuesAfter(projection(down), keybindingsUpdated);
    expect(afterKeybindings).toEqual([settingsIssue, watchIssue]);
    expect(pullRequestWatchIssueOf(afterKeybindings)).toEqual(watchIssue);
    const recovered = issuesAfter(projection(afterKeybindings), settingsPatched([settingsIssue]));
    expect(settingsFileIssuesOf(recovered)).toEqual([settingsIssue]);
    expect(pullRequestWatchIssueOf(recovered)).toBeUndefined();
    expect(pullRequestWatchIssueOf(undefined)).toBeUndefined();
  });
});

describe("settingsFileIssuesOf", () => {
  it("keeps only the settings file issues", () => {
    expect(settingsFileIssuesOf([keybindingIssue, settingsIssue, watchIssue])).toEqual([
      settingsIssue,
    ]);
  });

  it("returns the same empty list when there are none, including for an older server", () => {
    const none = settingsFileIssuesOf([keybindingIssue]);
    expect(none).toEqual([]);
    expect(settingsFileIssuesOf(undefined)).toBe(none);
    expect(settingsFileIssuesOf([])).toBe(none);
  });
});
