// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { isSignedMacWorkflow, SIGNED_MAC_BUNDLE_ID } from "../cloud/macBuild.ts";
import { readQualifiedRuntimeReceiptSummary } from "../cloud/qualifiedRuntime.ts";
import { readSignedMacMove } from "../cloud/signedMacMove.ts";

export interface MacBuildSelection {
  readonly desktopBundleIdentifier?: typeof SIGNED_MAC_BUNDLE_ID;
  readonly targetSource?: string;
}

const SIGNED = { desktopBundleIdentifier: SIGNED_MAC_BUNDLE_ID } as const;

/**
 * Which Mac build a check looks for. A signed host looks for signed builds. An ad-hoc host looks
 * for ad-hoc builds, except for the one source its owner approved for the move.
 */
export async function selectMacBuild(
  baseDir: string,
  activeVersion: string,
  targetSource: string | undefined,
): Promise<MacBuildSelection> {
  const home = await NodeFSP.realpath(baseDir);
  const active = await readQualifiedRuntimeReceiptSummary(home, activeVersion);
  if (isSignedMacWorkflow(active.workflow)) return SIGNED;
  // An unreadable approval approves nothing; the ad-hoc check goes on as before.
  const approval = await NodeFSP.readFile(NodePath.join(home, "userdata", "environment-id"), "utf8")
    .then((id) =>
      readSignedMacMove({
        baseDir: home,
        environmentId: id.trim(),
        activeVersion,
        activeSourceSha: active.sourceSha,
      }),
    )
    .catch(() => undefined);
  if (approval?.state !== "valid") return {};
  const approved = approval.move.targetSourceSha;
  if (targetSource !== undefined && targetSource !== approved) return {};
  return { ...SIGNED, targetSource: approved };
}
