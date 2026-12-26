import type { PreviewStreamControl } from "@t3tools/client-runtime/preview/server-browser-stream";
import { DEFAULT_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { type M, mSource, msg } from "gt-react";

export type StreamState = "connecting" | "disconnected" | "waiting" | "fresh" | "stale";
export type SessionAction =
  | "reconnect"
  | "endPrivateSignIn"
  | "cancelRelease"
  | "takeControl"
  | "releaseControl"
  | "openOnHost";

export interface SessionState {
  readonly status: string;
  readonly action?: SessionAction;
  readonly label?: string;
  readonly reason?: string;
}

export interface SessionInput {
  readonly host: string;
  readonly stream: StreamState | null;
  readonly control: PreviewStreamControl | null;
  readonly privateSignIn: boolean;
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

/** The first applicable state owns the strip's single primary action. */
export function resolveSessionState(input: SessionInput, m: M = mSource): SessionState {
  const { host, stream, control, privateSignIn, tunnelHost } = input;
  if (stream === "disconnected")
    return {
      status: m(msg`Reconnecting to ${{ host }}…`),
      action: "reconnect",
      label: m(msg("Reconnect")),
    };
  if (stream === "stale")
    return {
      status: m(msg("This picture may be out of date")),
      action: "reconnect",
      label: m(msg("Reconnect")),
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
  snapshot: PreviewSessionSnapshot & { readonly profileName?: unknown; readonly engine?: unknown },
  profiles: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  m: M = mSource,
) {
  const { profileId, profileName, engine, engineLabel } = snapshot;
  const transient = snapshot.automationOwner !== undefined && profileId === undefined;
  const local = profiles.find((item) => item.id === (profileId ?? DEFAULT_BROWSER_PROFILE_ID));
  return {
    profile:
      (typeof profileName === "string" && profileName.trim()) ||
      (transient ? m(msg("Temporary")) : (local?.name ?? profileId ?? m(msg("Default")))),
    engine:
      (typeof engine === "string" && engine.trim()) ||
      engineLabel ||
      (snapshot.runtime === "server" && snapshot.headless !== false
        ? m(msg("Chromium"))
        : m(msg("Desktop"))),
  };
}
