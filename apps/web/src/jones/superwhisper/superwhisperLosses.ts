import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { createEnvironmentCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SuperwhisperLossReport } from "@t3tools/contracts/jones/errorDesk";
import type {
  DesktopSuperwhisperBridge,
  SuperwhisperFailureCode,
  SuperwhisperLoss,
} from "@t3tools/contracts/jones/superwhisper";
import * as Atom from "effect/reactivity/Atom";
import {
  DraftId,
  resolveLiveComposerDraftTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSummaries } from "../../state/presentation";
import { environmentServerConfigsAtom } from "../../state/server";
import type { CaptureRecord } from "./captureRecords";
import { getDesktopSuperwhisperBridge } from "./superwhisperStore";

/** Connected environments whose Error Desk takes lost captures, as JSON so it only changes with them. */
export const lossReportingEnvironmentsAtom = Atom.make((get) => {
  const configs = get(environmentServerConfigsAtom);
  const ids = get(environmentSummaries.connectedEnvironmentIdsAtom).filter(
    (id) => configs.get(id)?.environment.capabilities.superwhisperLosses === true,
  );
  return ids.length === 0 ? "" : JSON.stringify(ids.toSorted());
});

function interruptedFailure({ step, target }: CaptureRecord): SuperwhisperFailureCode | null {
  if (step === "waiting") return "app_closed";
  // An answer leaves no message behind to check it against, so it is not called lost.
  return step === "sending" && target.kind !== "question" ? "delivery_unacknowledged" : null;
}

/** Tells the desktop what became of a capture that an earlier run of the app left unfinished. */
export function settleInterruptedCapture(armId: string, record: CaptureRecord) {
  void getDesktopSuperwhisperBridge()
    ?.settleInterrupted?.({ armId, failureCode: interruptedFailure(record) })
    .catch((error: unknown) => {
      console.warn("Could not settle an interrupted Superwhisper capture.", error);
    });
}

// Defer the platform runtime import until there is a loss to report.
const makeCommand = (
  runtime: (typeof import("../../connection/runtime"))["connectionAtomRuntime"],
) =>
  createEnvironmentCommand(runtime, {
    label: "web-superwhisper:report-losses",
    execute: (payload: SuperwhisperLossReport) =>
      executeConnectedEnvironmentHttpRequest({
        group: "errorDesk",
        method: "POST",
        timeoutMs: 10_000,
        url: (urls) => urls.reportSuperwhisper(),
        request: ({ client, headers }) => client.reportSuperwhisper({ headers, payload }),
      }),
  });
let command: Promise<ReturnType<typeof makeCommand>> | undefined;

/** Resolves to whether the server has them now. */
async function sendLosses(environmentId: EnvironmentId, input: SuperwhisperLossReport) {
  command ??= import("../../connection/runtime").then(({ connectionAtomRuntime }) =>
    makeCommand(connectionAtomRuntime),
  );
  const result = await runAtomCommand(
    appAtomRegistry,
    await command,
    { environmentId, input },
    { reportFailure: false, reportDefect: false },
  );
  return result._tag === "Success";
}

/** The thread it was for, also when that was still a draft then. */
function ownerOf({ environmentId, threadId, draftId }: SuperwhisperLoss) {
  if (draftId === null) return { environmentId, threadId };
  const live = resolveLiveComposerDraftTarget(DraftId.make(draftId));
  if (live !== null && typeof live !== "string") return live;
  if (environmentId !== null) return { environmentId, threadId };
  // An unpromoted live draft still knows which computer owns it, even when its capture omitted it.
  const session =
    typeof live === "string" ? useComposerDraftStore.getState().getDraftSession(live) : null;
  return { environmentId: session?.environmentId ?? null, threadId };
}

async function report(bridge: DesktopSuperwhisperBridge, send: typeof sendLosses) {
  const reporting = appAtomRegistry.get(lossReportingEnvironmentsAtom);
  if (reporting === "" || !bridge.listLosses || !bridge.forgetLosses) return;
  const ready = new Set<string>(JSON.parse(reporting));
  const byEnvironment = new Map<EnvironmentId, Array<SuperwhisperLossReport["losses"][number]>>();
  for (const loss of await bridge.listLosses()) {
    const { environmentId, threadId } = ownerOf(loss);
    if (environmentId === null || !ready.has(environmentId)) continue;
    const { captureId, failureCode, phase, hadAudio, ageMs, deliveryId, appVersion } = loss;
    const losses = byEnvironment.get(environmentId) ?? [];
    losses.push({
      captureId,
      threadId,
      failureCode,
      phase,
      hadAudio,
      ageMs,
      deliveryId,
      appVersion,
    });
    byEnvironment.set(environmentId, losses);
  }
  for (const [environmentId, losses] of byEnvironment) {
    if (!(await send(environmentId, { losses }))) continue;
    await bridge.forgetLosses({ captureIds: losses.map(({ captureId }) => captureId) });
  }
}

let reports = Promise.resolve();

/**
 * Sends lost captures to the servers that own them, one pass at a time. What cannot be sent stays on
 * the desktop until the next connection, return to the app or ended capture; nothing retries here.
 */
export function reportSuperwhisperLosses(bridge: DesktopSuperwhisperBridge, send = sendLosses) {
  reports = reports
    .then(() => report(bridge, send))
    .catch((error: unknown) => {
      console.warn("Could not report lost Superwhisper captures.", error);
    });
  return reports;
}
