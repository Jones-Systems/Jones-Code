import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PauseCopy, PauseRecord } from "@t3tools/contracts/jones/usagePause";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../config.ts";
import * as Environment from "../../environment/ServerEnvironment.ts";
import { StartHolds, holds } from "./admission.ts";

const State = Schema.Struct({
  here: EnvironmentId,
  copies: Schema.Array(
    Schema.Struct({ ...PauseCopy.fields, session: Schema.NullOr(Schema.String) }),
  ),
  records: Schema.Array(PauseRecord),
});
export type State = typeof State.Type;
// Retired activations may still be finishing releases. They are not a second rule.
export const configuredRecords = ({ copies, records }: State) =>
  records.filter((r) =>
    copies.some(
      (copy) => copy.origin === r.origin && copy.rules.some((rule) => rule.id === r.rule.id),
    ),
  );

const codec = Schema.fromJsonString(State);
const decode = Schema.decodeEffect(codec);
const encode = Schema.encodeEffect(codec);
class StorageError extends Schema.TaggedError<StorageError>()("UsagePauseStorageError", {
  cause: Schema.Defect(),
}) {}
export class Store extends Context.Service<
  Store,
  {
    readonly read: () => State;
    readonly write: (next: State) => Effect.Effect<void, StorageError>;
  }
>()("t3/jones/usagePause/Store") {}

const make = Effect.gen(function* () {
  const here = yield* (yield* Environment.ServerEnvironmentIdentity).getEnvironmentId;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(
    (yield* ServerConfig.ServerConfig).stateDir,
    "jones-usage-pauses.json",
  );
  const saved = yield* Effect.gen(function* () {
    if (!(yield* fs.exists(filePath))) return null;
    return yield* decode(yield* fs.readFileString(filePath));
  }).pipe(Effect.mapError((cause) => new StorageError({ cause })));
  let current: State = saved?.here === here ? saved : { here, copies: [], records: [] };
  let encoded = yield* encode(current).pipe(
    Effect.mapError((cause) => new StorageError({ cause })),
  );
  let blocked = holds(here, current.records);
  const write = Effect.fn("UsagePauseStore.write")(
    function* (next: State) {
      const contents = yield* encode(next);
      if (contents === encoded) return;
      yield* writeFileStringAtomically({ filePath, contents }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      current = next;
      encoded = contents;
      blocked = holds(here, next.records);
    },
    Effect.mapError((cause) => new StorageError({ cause })),
  );
  return Context.make(
    Store,
    Store.of({
      read: () => current,
      write: Effect.fn("Store.write")((next) => Effect.uninterruptible(write(next))),
    }),
  ).pipe(Context.add(StartHolds, () => blocked));
});
export const layer = Layer.effectContext(make);
