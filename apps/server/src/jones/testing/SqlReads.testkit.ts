import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

/**
 * Runs a read and counts its statements and the rows they return. Each statement runs again to
 * count its rows, so use it on reads only.
 */
export const countSqlReads = Effect.fn("test.countSqlReads")(function* <A, E, R>(
  read: Effect.Effect<A, E, R>,
) {
  const sql = yield* SqlClient.SqlClient;
  const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
  yield* read.pipe(
    Effect.provideService(Statement.CurrentTransformer, (statement) => {
      statements.push(statement.compile());
      return Effect.succeed(statement);
    }),
  );
  let rows = 0;
  for (const [query, params] of statements) rows += (yield* sql.unsafe(query, params)).length;
  return { statements: statements.length, rows };
});
