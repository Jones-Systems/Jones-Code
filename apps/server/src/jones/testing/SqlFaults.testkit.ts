import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import { SqliteReaderAdmissionError } from "@t3tools/shared/jones/sqliteReaders/admissionFailure";
import * as Sqlite from "../../persistence/Sqlite.ts";

/** A database file that several runtimes can open in turn, as a server does across restarts. */
export const makeDatabaseFile = Effect.fn("test.makeDatabaseFile")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "jones-sql-faults-" });
  const path = `${directory}/state.sqlite`;
  return () => Sqlite.layerFromPath(path).pipe(Layer.provide(NodeServices.layer));
});

/** Refuses matching reads, as a busy reader pool does, until `remaining` reaches zero. */
export const makeSqlFault = Effect.fn("test.makeSqlFault")(function* (
  matches: (query: string, parameters: ReadonlyArray<unknown>) => boolean,
) {
  const failed = yield* Queue.unbounded<void>();
  const state = { remaining: 0, failed };
  const transform: Statement.Transformer = (statement) =>
    Effect.suspend(() => {
      if (state.remaining <= 0 || !matches(...statement.compile()))
        return Effect.succeed(statement);
      state.remaining--;
      const refusal = new SqliteReaderAdmissionError({ reason: "queue-timeout" });
      return Queue.offer(failed, undefined).pipe(
        // Transformers declare no error, but this one runs inside the statement's own effect.
        Effect.andThen(
          Effect.fail(
            new SqlError.SqlError({ reason: SqlError.classifySqliteError(refusal) }) as never,
          ),
        ),
      );
    });
  return { state, layer: Layer.succeed(Statement.CurrentTransformer, transform) };
});
