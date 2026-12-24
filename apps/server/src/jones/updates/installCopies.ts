// oxlint-disable effecttsgo/node-builtin-import -- Reads one private file the desktop app writes beside its install record.
import * as NodePath from "node:path";

import { InstallCopiesStatus } from "@t3tools/contracts/jones/installCopies";
import { readPrivateJson } from "@t3tools/shared/jones/privateJournal";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const MAX_REPORT_BYTES = 1024 * 1024;

/** The desktop's cleanup report. Builds before the copy counts existed wrote the rest of it. */
const Report = Schema.Struct({
  protocol: Schema.Literal(1),
  operation: Schema.Literal("install-retention-gc"),
  ...InstallCopiesStatus.mapFields(({ removed: _, removedBytes: __, ...fields }) => fields).fields,
  retiredDatabaseSnapshots: Schema.optionalKey(Schema.Array(Schema.String)),
  reclaimedDatabaseBytes: Schema.optionalKey(InstallCopiesStatus.fields.removedBytes),
});
const decodeReport = Schema.decodeUnknownEffect(Report);

/** What the last cleanup check found on this machine; null when there is none to trust. */
export const readInstallCopies = (
  homeDirectory: string,
): Effect.Effect<InstallCopiesStatus | null> =>
  Effect.tryPromise({
    try: () =>
      readPrivateJson(
        NodePath.join(homeDirectory, "runtime", "jones-install-retention-status.json"),
        MAX_REPORT_BYTES,
      ),
    // A report with the wrong owner, mode or content is as good as none.
    catch: () => "unreadable" as const,
  }).pipe(
    Effect.flatMap((value) => (value === null ? Effect.succeed(null) : decodeReport(value))),
    Effect.map((report) => {
      if (report === null) return null;
      const {
        protocol: _,
        operation: __,
        retiredDatabaseSnapshots = [],
        reclaimedDatabaseBytes = 0,
        ...status
      } = report;
      return {
        ...status,
        removed: retiredDatabaseSnapshots.length,
        removedBytes: reclaimedDatabaseBytes,
      };
    }),
    Effect.orElseSucceed(() => null),
  );
