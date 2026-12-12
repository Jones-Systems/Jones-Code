import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { SettlementJournal } from "./SettlementJournal.ts";
import * as SettlementJournalMemory from "./SettlementJournalMemory.ts";
import * as SettlementJournalSqlite from "./SettlementJournalSqlite.ts";

/**
 * A fresh SQLite journal in its own in-memory database, with the SQL client for direct checks.
 * The schema is created before the journal is built, so this test helper starts no boot worker.
 */
export const sqliteJournalLayer = Layer.unwrap(
  Effect.as(SettlementJournalSqlite.ensureSchema, SettlementJournalSqlite.layer),
).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));

/** Either implementation; only the SQLite one can fail to build. */
type JournalLayer = Layer.Layer<SettlementJournal, Layer.Error<typeof sqliteJournalLayer>>;

export const JOURNAL_IMPLEMENTATIONS: ReadonlyArray<{
  readonly name: string;
  readonly layer: JournalLayer;
}> = [
  { name: "memory", layer: SettlementJournalMemory.layer },
  { name: "sqlite", layer: sqliteJournalLayer },
];

/** Builds a journal in the current scope, so two implementations can be driven side by side. */
export const buildJournal = (layer: JournalLayer) =>
  Effect.map(Layer.build(layer), (context) => Context.get(context, SettlementJournal));
