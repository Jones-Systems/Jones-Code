import {
  previewEngineLabel,
  type PreviewStreamControl,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import { DEFAULT_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { type M, mSource, msg } from "gt-react";

export type StreamState =
  | "connecting"
  | "disconnected"
  | "waiting"
  | "refreshing"
  | "presenting"
  | "fresh"
  | "stalled"
  | "stale";
export type SessionAction =
  | "reconnect"
  | "closeTab"
  | "endPrivateSignIn"
  | "cancelRelease"
  | "takeControl"
  | "releaseControl"
  | "openOnHost";

export interface SessionButton {
  readonly action?: SessionAction;
  readonly label?: string;
  readonly reason?: string;
}

export interface SessionState extends SessionButton {
  readonly status: string;
  readonly secondary?: SessionButton;
}

export interface SessionInput {
  readonly host: string;
  readonly stream: StreamState | null;
  readonly control: PreviewStreamControl | null;
  readonly privateSignIn: boolean;
  readonly privateWarning?: string | undefined;
  readonly canClose?: boolean;
  readonly tunnelHost: string | null;
  readonly desktopAgent?: boolean;
}

export function navigationBlockReason(control: PreviewStreamControl | null, m: M = mSource) {
  if (!control) return m(msg("Wait for the browser to connect."));
  if (!control.canOperate) return m(msg("This browser is read-only."));
  if (control.controller === "another-viewer") return m(msg("Another viewer has control."));
  if (control.phase && control.phase !== "idle")
    return m(msg("Wait for the handoff or resume control."));
  return null;
}

export function resolveSessionState(input: SessionInput, m: M = mSource): SessionState {
  const { host, stream } = input;
  if (input.privateSignIn && input.privateWarning) {
    const end = { action: "endPrivateSignIn", label: m(msg("End private sign-in")) } as const;
    return {
      status: input.privateWarning,
      ...(stream === "disconnected"
        ? { action: "reconnect" as const, label: m(msg("Reconnect")), secondary: end }
        : end),
    };
  }
  if (stream === "disconnected")
    return {
      status: m(msg`Reconnecting to ${{ host }}…`),
      action: "reconnect",
      label: m(msg("Reconnect")),
    };
  if (input.privateSignIn && input.control?.canOperate === false)
    return {
      status: m(msg("Private sign-in is active in another viewer.")),
      ...(input.canClose ? { action: "closeTab" as const, label: m(msg("Close tab")) } : {}),
    };
  // A connected viewer can still hand back control even when no pixels arrive.
  const control = resolveControlState(input, m);
  if (input.privateSignIn && input.control?.controller === "unclaimed") return control;
  if (stream === "stalled" || stream === "stale")
    return {
      status:
        stream === "stalled"
          ? m(msg("The browser hasn't drawn this page yet"))
          : m(msg("This picture may be out of date")),
      action: "reconnect",
      label: m(msg("Reconnect")),
      ...(control.action ? { secondary: control } : {}),
    };
  if (stream === "waiting" || stream === "refreshing")
    return {
      ...control,
      status:
        stream === "waiting"
          ? m(msg("Waiting for the first frame…"))
          : m(msg("Waiting for a new frame…")),
    };
  return control;
}

function resolveControlState(input: SessionInput, m: M): SessionState {
  const { host, stream, control, privateSignIn, tunnelHost } = input;
  if (privateSignIn && control?.controller === "unclaimed" && control.canOperate)
    return {
      status: m(msg("Private sign-in")),
      action: "takeControl",
      label: m(msg("Take control")),
    };
  if (privateSignIn)
    return {
      status: m(msg("Private sign-in. Agents can't see this tab.")),
      action: "endPrivateSignIn",
      label: m(msg("End private sign-in")),
    };
  if (control?.phase === "releasing-input" || control?.phase === "releasing-navigation") {
    const status =
      control.phase === "releasing-input"
        ? m(msg("Handing back. Finishing your input…"))
        : m(msg("Handing back. Waiting for the page…"));
    return control.controller === "you" && control.canOperate
      ? { status, action: "cancelRelease", label: m(msg("Keep control")) }
      : { status };
  }
  if (control?.phase === "disconnect-hold") {
    const status = m(msg("Connection dropped. Holding control…"));
    return control.canOperate
      ? { status, action: "takeControl", label: m(msg("Resume control")) }
      : { status };
  }
  if (control && !control.canOperate) return { status: m(msg("Read-only")) };
  if (control?.controller === "you")
    return {
      status: m(msg("You have control")),
      action: "releaseControl",
      label: m(msg("Release control")),
    };
  const take = { action: "takeControl", label: m(msg("Take control")) } as const;
  if (control?.controller === "another-viewer")
    return {
      status: m(msg("Another viewer has control")),
      ...take,
      reason: m(msg("Wait for the other viewer to release control.")),
    };
  if (control?.controller === "agent") return { status: m(msg("Agent in control")), ...take };
  if (tunnelHost)
    return {
      status: m(msg`Agents on ${{ host: tunnelHost }} can't see this tab`),
      action: "openOnHost",
      label: m(msg`Open on ${{ host: tunnelHost }}`),
    };
  if (input.desktopAgent) return { status: m(msg("Agent in control")) };
  if (!stream) return { status: m(msg("You have control")) };
  if (!control) return { status: m(msg`Connecting to ${{ host }}…`) };
  return { status: m(msg("Watching")), ...take };
}

// Older servers may supply only engineLabel and a profile ID from a different client.
export function browserIdentity(
  snapshot: Omit<PreviewSessionSnapshot, "engine"> & {
    readonly profileName?: unknown;
    readonly engine?: unknown;
  },
  profiles: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly nameSuffix?: string;
  }>,
  m: M = mSource,
) {
  const { profileId, profileName } = snapshot;
  const transient = snapshot.automationOwner !== undefined && profileId === undefined;
  const local = profiles.find((item) => item.id === (profileId ?? DEFAULT_BROWSER_PROFILE_ID));
  // Revisioned session events can be newer than the chooser cache. Keep its
  // disambiguating suffix only while it still describes this profile name.
  const hostName = snapshot.storeClass && snapshot.storeClass !== "desktop";
  const named =
    typeof profileName === "string" &&
    (hostName || profileName !== profileId) &&
    profileName.trim();
  const live =
    local &&
    "storeClass" in local &&
    (!hostName ||
      !named ||
      local.name === (local.nameSuffix ? named + " " + local.nameSuffix : named))
      ? local.name
      : undefined;
  const fallback = profileId?.startsWith("managed-")
    ? m(msg("Managed Chrome"))
    : profileId?.startsWith("server-")
      ? m(msg("Server profile"))
      : profileId;
  return {
    ...(live && !transient && local?.nameSuffix ? { profileSuffix: local.nameSuffix } : {}),
    profile:
      (!transient && live) ||
      named ||
      (transient ? m(msg("Temporary")) : (local?.name ?? fallback ?? m(msg("Default")))),
    engine:
      previewEngineLabel(snapshot) ??
      (snapshot.runtime === "server" && snapshot.headless !== false
        ? m(msg("Chromium"))
        : m(msg("Desktop"))),
  };
}
