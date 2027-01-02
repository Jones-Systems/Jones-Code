import type { RunId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  isCancelledPreparation,
  preparationFailureFields,
} from "../launchDiagnostics/preparationFailureLog.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { safePreparation } from "./classifier.ts";

/**
 * Keeps the stage and cause code of a failed preparation, which the saved run failure does not
 * have. It runs only on failure, writes only while the desk records, and never fails its caller.
 */
export const makePreparationFailureRecorder = (database: Option.Option<SqlClient.SqlClient>) => {
  if (database._tag === "None") return () => Effect.void;
  const sql = database.value;
  const present = makeJonesTablePresence(sql)("jones_error_desk_preparations");
  return (input: { readonly runId: RunId; readonly cause: unknown }): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!(yield* present)) return;
      const fields = preparationFailureFields(input.cause);
      const { stage, causeCode } = safePreparation(
        isCancelledPreparation(input.cause) ? { ...fields, causeCode: "cancelled" } : fields,
      );
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`INSERT OR IGNORE INTO jones_error_desk_preparations
          (run_id, recorded_at, stage, cause_code)
        SELECT ${input.runId}, ${now}, ${stage}, ${causeCode}
        WHERE EXISTS (SELECT 1 FROM jones_error_desk_cursor)`;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Error Desk could not keep a preparation failure's cause", { cause }),
      ),
    );
};
