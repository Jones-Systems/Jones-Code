import {
  JonesActionsError,
  type JonesActionsBlockedReason,
} from "@t3tools/shared/jones/jonesActions";
import type { JonesUpdateDownloadProgress } from "@t3tools/contracts/jones/jonesUpdates";

export const JONES_STAGING_WORKER_PROTOCOL = 2;
export interface JonesStagingWorkerFailure {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly reason?: JonesActionsBlockedReason;
  readonly cause?: StagingFailureDetails;
}
export type JonesStagingWorkerMessage =
  | { readonly type: "admit-request"; readonly jobId: string }
  | { readonly type: "phase"; readonly jobId: string; readonly phase: "verifying" }
  | {
      readonly type: "download-progress";
      readonly jobId: string;
      readonly progress: JonesUpdateDownloadProgress | null;
    }
  | { readonly type: "result"; readonly jobId: string; readonly value: unknown }
  | { readonly type: "error"; readonly jobId: string; readonly error: JonesStagingWorkerFailure };

// oxlint-disable-next-line effecttsgo/extends-native-error -- Jones boundary error with an established instanceof and field contract; migrating it is outside this upstream sync.
export class JonesStagingStopped extends Error {
  constructor() {
    super("Download stopped. Nothing was installed.");
    this.name = "JonesStagingStopped";
  }
}
// oxlint-disable-next-line effecttsgo/extends-native-error -- Jones boundary error with an established instanceof and field contract; migrating it is outside this upstream sync.
export class JonesStagingExitUnproved extends Error {
  readonly worker: { readonly pid: number; readonly processGroup: number };
  readonly copyAdmitted: boolean;
  constructor(
    worker: { readonly pid: number; readonly processGroup: number },
    copyAdmitted = false,
    cause?: Error,
  ) {
    super(
      copyAdmitted
        ? "The admitted copy did not produce a validated stage."
        : "The preparation worker exit was not confirmed.",
      { cause },
    );
    this.name = "JonesStagingExitUnproved";
    this.worker = worker;
    this.copyAdmitted = copyAdmitted;
  }
}

const codes: Record<string, string> = {
  ENOSPC: "not enough disk space",
  EACCES: "file access denied",
  EPERM: "file access denied",
  ENOENT: "required file or tool unavailable",
  EIO: "disk I/O error",
  ETIMEDOUT: "network timeout",
  ECONNRESET: "network connection interrupted",
  ENOTFOUND: "network unavailable",
};
const reasons: Record<string, string> = {
  "gh-missing": "GitHub CLI unavailable",
  "authentication-required": "GitHub sign-in required",
  "rate-limited": "GitHub rate limit reached",
  unavailable: "GitHub unavailable",
  "download-stalled": "no data for 2 minutes",
  unqualified: "build no longer qualified",
  "target-older-than-installed": "build older than the installed version",
  integrity: "artifact integrity check failed",
  "occupied-cache": "download cache needs recovery",
  "unsupported-platform": "unsupported platform",
};

const details = {
  stage: "an incomplete or unknown Mac stage needs cleanup",
  index: "invalid update completion record",
  extraction: "app extraction failed",
  copy: "app copy failed",
  validation: "app validation failed",
  preparation: "could not prepare the app",
  download: "artifact staging failed",
};
type StagingFailureDetails = { artifactReady: boolean; category: string; code?: string };

/** Only fixed categories and recognized system codes cross IPC or enter diagnostics. */
export function stagingFailureDetails(
  cause: unknown,
  artifactReady = false,
): StagingFailureDetails {
  let current = cause;
  let category: string | undefined;
  let code: string | undefined;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current.name === "JonesAppPreparationError") artifactReady = true;
    if (current instanceof JonesActionsError && Object.hasOwn(reasons, current.reason))
      category ??= reasons[current.reason];
    if ("code" in current && typeof current.code === "string" && Object.hasOwn(codes, current.code))
      code ??= current.code;
    const message = current.message;
    if (
      Object.values(details).includes(message) ||
      Object.values(reasons).includes(message) ||
      Object.values(codes).includes(message)
    )
      category ??= message;
    else if (/incomplete or unknown Mac stage/i.test(message)) category ??= details.stage;
    else if (/Jones completion|Jones stage directory/.test(message)) category ??= details.index;
    else if (/digest|checksum|integrity/i.test(message)) category ??= reasons.integrity;
    else if (/network|fetch failed/i.test(message)) category ??= codes.ENOTFOUND;
    else if (/extract|archive|dmg|hdiutil/i.test(message)) category ??= details.extraction;
    else if (/ditto/i.test(message)) category ??= details.copy;
    else if (/receipt|qualified source|architecture|plutil|lipo/i.test(message))
      category ??= details.validation;
    current = current.cause ?? (current instanceof AggregateError ? current.errors[0] : undefined);
  }
  const fallback = artifactReady ? details.preparation : details.download;
  return {
    artifactReady,
    category: category ?? (code ? codes[code] : undefined) ?? fallback,
    ...(code ? { code } : {}),
  };
}

export function stagingWorkerFailure(
  error: unknown,
  artifactReady: boolean,
): JonesStagingWorkerFailure {
  const cause = stagingFailureDetails(error, artifactReady);
  if (error instanceof JonesStagingStopped) return { name: error.name, message: error.message };
  if (error instanceof JonesActionsError && Object.hasOwn(reasons, error.reason))
    return { name: error.name, message: cause.category, reason: error.reason, cause };
  return {
    name: "Error",
    message:
      error instanceof Error && error.message === "Invalid Jones stage handle."
        ? error.message
        : cause.category,
    cause,
  };
}
