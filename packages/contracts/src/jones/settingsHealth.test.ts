import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { ForwardCompatibleArray, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ServerConfigIssue, ServerConfigStreamEvent } from "../server.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  ServerSettingsError,
  ServerSettingsOperation,
} from "../settings.ts";

// The issue list as clients from before the settings kinds decode it.
const PreSettingsIssues = ForwardCompatibleArray(
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("keybindings.malformed-config"),
      message: TrimmedNonEmptyString,
    }),
    Schema.Struct({
      kind: Schema.Literal("keybindings.invalid-entry"),
      message: TrimmedNonEmptyString,
      index: Schema.Number,
    }),
  ]),
);
const PreSettingsUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("settingsUpdated"),
  payload: Schema.Struct({ settings: ServerSettings }),
});
const encodedSettings = Schema.encodeSync(ServerSettings)(DEFAULT_SERVER_SETTINGS);
const decodePreSettingsIssues = Schema.decodeUnknownSync(PreSettingsIssues);
const decodeIssues = Schema.decodeUnknownSync(ForwardCompatibleArray(ServerConfigIssue));
const decodePreSettingsUpdatedEvent = Schema.decodeUnknownSync(PreSettingsUpdatedEvent);
const decodeStreamEvent = Schema.decodeUnknownSync(ServerConfigStreamEvent);
const encodeSettingsError = Schema.encodeSync(ServerSettingsError);
// The error as a client from before `settingsFileProblem` decodes it.
const decodePreProblemError = Schema.decodeUnknownSync(
  Schema.TaggedStruct("ServerSettingsError", {
    settingsPath: Schema.String,
    operation: ServerSettingsOperation,
  }),
);

const keybindingIssue = { kind: "keybindings.malformed-config", message: "bad keybindings" };
const settingsIssue = {
  kind: "settings.malformed",
  message: "Settings file /x is not valid JSON.",
};

describe("settings file issues on the wire", () => {
  it("are dropped by an older client without losing the other issues", () => {
    const decoded = decodePreSettingsIssues([
      keybindingIssue,
      settingsIssue,
      { kind: "settings.unreadable", message: "Settings file /x cannot be read (EACCES)." },
    ]);
    expect(decoded).toEqual([keybindingIssue]);
  });

  it("decode on a current client, which drops a kind a newer server adds", () => {
    const decoded = decodeIssues([
      keybindingIssue,
      settingsIssue,
      { kind: "settings.future", message: "later" },
    ]);
    expect(decoded).toEqual([keybindingIssue, settingsIssue]);
  });

  it("ride settingsUpdated as an extra field older clients ignore", () => {
    const event = {
      version: 1,
      type: "settingsUpdated",
      payload: { settings: encodedSettings, settingsIssues: [settingsIssue] },
    };
    const older = decodePreSettingsUpdatedEvent(event);
    expect(older.payload).not.toHaveProperty("settingsIssues");

    const current = decodeStreamEvent(event);
    expect(current.type === "settingsUpdated" && current.payload.settingsIssues).toEqual([
      settingsIssue,
    ]);
    const fromOlderServer = decodeStreamEvent({
      ...event,
      payload: { settings: encodedSettings },
    });
    expect(
      fromOlderServer.type === "settingsUpdated" && fromOlderServer.payload.settingsIssues,
    ).toBeUndefined();
  });
});

describe("a save refused over an unparseable settings file", () => {
  const settingsPath = "/home/me/.t3/userdata/settings.json";

  it("names the parse failure and the path", () => {
    const invalidJson = new ServerSettingsError({
      settingsPath,
      operation: "read-file",
      settingsFileProblem: "invalid-json",
    });
    expect(invalidJson.message).toBe(
      `Settings were not saved: ${settingsPath} is not valid JSON. Fix or remove the file, then try again.`,
    );
    const invalidSettings = new ServerSettingsError({
      settingsPath,
      operation: "read-file",
      settingsFileProblem: "invalid-settings",
    });
    expect(invalidSettings.message).toContain("does not match the settings format");
  });

  it("keeps the generic message for an unknown reason or none", () => {
    for (const settingsFileProblem of [undefined, "a-newer-reason"]) {
      const error = new ServerSettingsError({
        settingsPath,
        operation: "read-file",
        ...(settingsFileProblem === undefined ? {} : { settingsFileProblem }),
      });
      expect(error.message).toBe(`Server settings read-file failed at ${settingsPath}.`);
    }
  });

  it("names an unreadable file", () => {
    const error = new ServerSettingsError({
      settingsPath,
      operation: "read-file",
      settingsFileProblem: "unreadable",
    });
    expect(error.message).toBe(
      `Settings were not saved: ${settingsPath} cannot be read. Fix its permissions or replace it, then try again.`,
    );
  });

  it("applies the file reason only to a file read", () => {
    const error = new ServerSettingsError({
      settingsPath,
      operation: "write-file",
      settingsFileProblem: "invalid-json",
    });
    expect(error.message).toBe(`Server settings write-file failed at ${settingsPath}.`);
  });

  it("still decodes on an older client, which shows its generic message", () => {
    const encoded = encodeSettingsError(
      new ServerSettingsError({
        settingsPath,
        operation: "read-file",
        settingsFileProblem: "invalid-json",
      }),
    );
    const older = decodePreProblemError(encoded);
    expect(older).toEqual({ _tag: "ServerSettingsError", settingsPath, operation: "read-file" });
  });
});
