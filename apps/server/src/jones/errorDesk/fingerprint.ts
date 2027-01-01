// oxlint-disable effecttsgo/node-builtin-import -- Pure identity hashing gives the same fault the same ID on every host.
import * as NodeCrypto from "node:crypto";

import type { ErrorDeskSource } from "@t3tools/contracts/jones/errorDesk";

const ERROR_DESK_REPO = "Jones-Systems/Jones-Code";

/** What makes two errors the same fault. Hosts, builds, threads, accounts and text stay out. */
export interface FaultClass {
  readonly source: ErrorDeskSource;
  readonly subsystem: string;
  readonly stage: string;
  readonly code: string;
  readonly driverOrPlatform: string;
}

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

export const faultRepo = ERROR_DESK_REPO;

export const faultFingerprint = (fault: FaultClass): string =>
  sha256(
    JSON.stringify([
      ERROR_DESK_REPO,
      fault.source,
      fault.subsystem,
      fault.stage,
      fault.code,
      fault.driverOrPlatform,
    ]),
  );

/** Gives a report without a code its own class, so unrelated reports stay apart. */
export const reportCode = (redactedSummary: string): string =>
  `report_${sha256(redactedSummary.toLowerCase()).slice(0, 12)}`;
