import type { PullRequestWatchUnavailableIssue } from "@t3tools/contracts/jones/pullRequestCheckObservation";
import type { ServerConfigIssue } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

/**
 * What is wrong with settings.json, as clients and refused saves describe it. Only the path and
 * the failure class are kept: never the file's contents, which can hold credentials.
 */
export type SettingsFileProblem =
  | { readonly kind: "malformed"; readonly reason: "invalid-json" | "invalid-settings" }
  | { readonly kind: "unreadable"; readonly code: string };

const parsesAsJson = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown));

/** A file the server decoded but did not trust: broken JSON, or JSON the settings schema rejects. */
export const malformedReason = (raw: string): "invalid-json" | "invalid-settings" =>
  Exit.isSuccess(parsesAsJson(raw)) ? "invalid-settings" : "invalid-json";

/** The errno code (EACCES, EISDIR, ...) when the platform kept one, else its normalized tag. */
export const readFailureCode = (cause: unknown): string => {
  const reason = PlatformError.isPlatformError(cause) ? cause.reason : cause;
  const native = Predicate.hasProperty(reason, "cause") ? reason.cause : undefined;
  if (Predicate.hasProperty(native, "code") && typeof native.code === "string") {
    if (/^E[A-Z0-9]+$/.test(native.code)) return native.code;
  }
  if (Predicate.hasProperty(reason, "_tag") && typeof reason._tag === "string") return reason._tag;
  return "Unknown";
};

export const settingsFileIssue = (
  problem: SettingsFileProblem,
  settingsPath: string,
): ServerConfigIssue =>
  problem.kind === "unreadable"
    ? {
        kind: "settings.unreadable",
        message: `Settings file ${settingsPath} cannot be read (${problem.code}). Settings cannot be loaded or saved until it can be read.`,
      }
    : {
        kind: "settings.malformed",
        message:
          problem.reason === "invalid-json"
            ? `Settings file ${settingsPath} is not valid JSON. The server is using safe defaults and will not save settings until the file is fixed or removed.`
            : `Settings file ${settingsPath} does not match the settings format. The server is using safe defaults and will not save settings until the file is fixed or removed.`,
      };

/**
 * Settings as published to subscribers, with config issues as they stood when that
 * revision was published. A subscriber that reads health later cannot tell which revision it
 * describes, so every publication carries its own.
 */
export interface SettingsRevision {
  readonly settings: ServerSettings;
  readonly issues: ReadonlyArray<ServerConfigIssue>;
}

export type SettingsChange =
  | SettingsRevision
  | { readonly pullRequestWatchIssue: PullRequestWatchUnavailableIssue | null };

/** A watcher-only update preserves the settings and file issues already sent to this subscriber. */
export function applySettingsChange(
  previous: SettingsRevision,
  change: SettingsChange,
): SettingsRevision {
  if ("settings" in change) return change;
  const issues = previous.issues.filter(({ kind }) => kind !== "pull-request-watch.unavailable");
  return {
    settings: previous.settings,
    issues:
      change.pullRequestWatchIssue === null ? issues : [...issues, change.pullRequestWatchIssue],
  };
}

interface SettingsChangeSource {
  readonly subscribeChanges: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
  readonly subscribeChangesWithIssues?: Effect.Effect<
    Stream.Stream<SettingsChange>,
    never,
    Scope.Scope
  >;
}

/**
 * Subscribes to settings and config issue changes. Test services that publish only settings
 * send an empty list of issues.
 */
export const subscribeSettingsChanges = (
  service: SettingsChangeSource,
): Effect.Effect<Stream.Stream<SettingsChange>, never, Scope.Scope> =>
  service.subscribeChangesWithIssues ??
  Effect.map(
    service.subscribeChanges,
    Stream.map((settings) => ({ settings, issues: [] })),
  );

/**
 * The settings file's state as of the last load. The settings service records every load
 * outcome here; the file watcher's reload is what clears a problem once the file is fixed.
 */
export const makeSettingsFileHealth = (settingsPath: string) => {
  let problem: SettingsFileProblem | null = null;
  // Set when a read ends an unreadable state, until a publication carries the new health.
  let recoveryUnpublished = false;
  const currentIssues = (): ReadonlyArray<ServerConfigIssue> =>
    problem === null ? [] : [settingsFileIssue(problem, settingsPath)];
  return {
    /**
     * A load that read the file (or found none); `decodeCause` is set when it was not trusted.
     * Returns whether the read ended an unreadable state, whose end subscribers have not seen.
     */
    recordRead: (raw: string | undefined, decodeCause: unknown) =>
      Effect.sync(() => {
        const endsUnreadable = problem?.kind === "unreadable";
        problem =
          raw === undefined || decodeCause === undefined
            ? null
            : { kind: "malformed", reason: malformedReason(raw) };
        if (endsUnreadable) recoveryUnpublished = true;
        return endsUnreadable;
      }),
    /**
     * A file that vanished between the existence check and the read (a replace in progress) is
     * not unreadable; the next load sees the replacement, so the state is left as it was.
     */
    recordReadFailure: (cause: unknown) =>
      Effect.sync(() => {
        const code = readFailureCode(cause);
        if (code === "ENOENT" || code === "NotFound") return;
        problem = { kind: "unreadable", code };
      }),
    /** The parse failure a refused save names, when the file is malformed. */
    get malformedReason() {
      return problem?.kind === "malformed" ? problem.reason : undefined;
    },
    get unreadable() {
      return problem?.kind === "unreadable";
    },
    /** Whether the end of an unreadable state still needs a publication. */
    get recoveryUnpublished() {
      return recoveryUnpublished;
    },
    issues: Effect.sync(currentIssues),
    /** The issues to publish with a settings revision. Publishing them settles a pending recovery. */
    publishedIssues: Effect.sync(() => {
      recoveryUnpublished = false;
      return currentIssues();
    }),
  };
};
export type SettingsFileHealth = ReturnType<typeof makeSettingsFileHealth>;
