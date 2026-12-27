// oxlint-disable effecttsgo/global-timers -- Forked Node-mode child; no Effect runtime.
// Runs one staging job in a separate low-priority process group so archive hashing, extraction
// and payload removal never block Electron's main process.
import * as NodeOS from "node:os";

import { JonesActionsError } from "@t3tools/shared/jones/jonesActions";

import { stageJonesMacApp } from "./jonesMacStaging.ts";
import { runJonesStagingJob, type JonesStagingJob } from "./stagingJobs.ts";
import {
  JONES_STAGING_WORKER_PROTOCOL,
  type JonesStagingWorkerMessage,
  JonesStagingStopped,
} from "./stagingWorkerProtocol.ts";

const send = (message: JonesStagingWorkerMessage) =>
  new Promise<void>((resolve) => {
    if (process.send === undefined || !process.connected) return resolve();
    process.send(message, undefined, {}, () => resolve());
  });

try {
  // Niceness lowers scheduling priority for this process and its gh, hdiutil and ditto
  // children. It is not a CPU cap: an idle core is still used.
  NodeOS.setPriority(NodeOS.constants.priority.PRIORITY_LOW);
} catch {
  /* Priority is best effort; the job runs at normal priority. */
}

let finished = false;
let admitted = false;
// The parent signals the whole group: children stop, the job's own cleanup runs, then exit.
process.on("SIGTERM", () => {
  setTimeout(() => process.exit(143), 10_000).unref();
});
process.once("disconnect", () => {
  if (finished) return;
  if (!admitted) process.exit(1);
  // The app quit. Only this process can detach the mount and complete or remove the copy, and a
  // copy cut here holds every later download. It ends within the parent's own limit for a job.
  setTimeout(() => process.exit(1), 45 * 60_000).unref();
});

process.once("message", (raw: unknown) => {
  const job = raw as { readonly protocol?: unknown; readonly job?: JonesStagingJob };
  const jobId = job.job?.token ?? "";
  void (async () => {
    if (
      job.protocol !== JONES_STAGING_WORKER_PROTOCOL ||
      job.job === undefined ||
      !/^[a-f0-9-]{36}$/.test(jobId)
    )
      throw new Error("Unknown staging worker request.");
    let sendingProgress = false;
    const value = await runJonesStagingJob(job.job, {
      onDownloadProgress: (progress) => {
        if (sendingProgress && progress !== undefined) return;
        sendingProgress = true;
        void send({ type: "download-progress", jobId, progress: progress ?? null }).then(
          () => {
            sendingProgress = false;
          },
          () => {
            sendingProgress = false;
          },
        );
      },
      // The parent forks this worker as the leader of a separate process group.
      stageApp: (artifact, root, platform, admit) =>
        stageJonesMacApp(artifact, root, platform, admit, {
          pid: process.pid,
          processGroup: process.pid,
        }),
      admit: () =>
        new Promise<void>((resolve, reject) => {
          const listener = (raw: unknown) => {
            if (typeof raw !== "object" || raw === null) return;
            const reply = raw as { type?: string; jobId?: string; decision?: string };
            if (reply.type !== "admit" || reply.jobId !== jobId) return;
            process.removeListener("message", listener);
            if (reply.decision === "continue") {
              admitted = true;
              resolve();
            } else reject(new JonesStagingStopped());
          };
          process.on("message", listener);
          void send({ type: "admit-request", jobId });
        }),
    });
    await send({ type: "result", jobId, value });
  })()
    .catch((cause: unknown) =>
      send({
        type: "error",
        jobId,
        error: {
          name: cause instanceof Error ? cause.name : "Error",
          message: cause instanceof Error ? cause.message : "Staging failed.",
          ...(cause instanceof JonesActionsError ? { reason: cause.reason } : {}),
          ...(typeof cause === "object" &&
          cause !== null &&
          "code" in cause &&
          typeof cause.code === "string"
            ? { code: cause.code }
            : {}),
        },
      }),
    )
    .finally(() => {
      finished = true;
      if (process.connected) process.disconnect?.();
    });
});
