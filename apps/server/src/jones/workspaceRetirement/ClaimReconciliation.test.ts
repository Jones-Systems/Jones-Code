import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { ClaimAbsence, reconcile } from "./ClaimReconciliation.ts";
import { Receipts, layer } from "./Receipts.ts";

it.effect(
  "startup releases only owner-verified absence with the exact durable holder; unknown and missing queued runs retain duty",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* Receipts.pipe(Effect.provide(layer));
      for (const [id, kind] of [
        ["absent", "session"],
        ["unknown", "terminal"],
        ["changed", "setup"],
        ["queued-turn:missing", "queued-turn"],
      ] as const)
        yield* sql`INSERT INTO jones_workspace_duty_claims VALUES(${id},'/fixture',NULL,${kind},'owner','"original-holder"','2026-11-06T00:00:00Z',NULL)`;
      const result = yield* reconcile(sql, store).pipe(
        Effect.provideService(ClaimAbsence, {
          observe: (claim) =>
            Effect.gen(function* () {
              if (claim.claim_id === "changed")
                yield* sql`UPDATE jones_workspace_duty_claims SET holder_json='"replacement-holder"' WHERE claim_id='changed'`;
              return {
                holder: claim.holder_json,
                status:
                  claim.claim_id === "unknown"
                    ? ("unknown" as const)
                    : ("verified_absent" as const),
              };
            }).pipe(Effect.orDie),
        }),
      );
      assert.deepEqual(result, { released: 1, retained: 3, status: "observed" });
      assert.deepEqual((yield* store.claims("/fixture")).map((claim) => claim.claim_id).sort(), [
        "changed",
        "queued-turn:missing",
        "unknown",
      ]);
      yield* store.releaseClaim("unknown");
      assert.deepEqual((yield* store.claims("/fixture")).map((claim) => claim.claim_id).sort(), [
        "changed",
        "queued-turn:missing",
      ]);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect(
  "startup scans only unreleased claims, joins optional identities and bounds the backlog",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* Receipts.pipe(Effect.provide(layer));
      yield* sql`WITH RECURSIVE history(n) AS (
        VALUES (1) UNION ALL SELECT n+1 FROM history WHERE n<50000
      ) INSERT INTO jones_workspace_duty_claims
        SELECT 'past:'||n,'/work/'||n,NULL,'terminal','owner','{}','2026-01-01','2026-01-02'
        FROM history`;
      yield* sql`INSERT INTO jones_workspace_duty_claims VALUES
        ('known','/one',NULL,'terminal','owner','{}','2026-01-01',NULL),
        ('missing','/two',NULL,'terminal','owner','{}','2026-01-01',NULL)`;
      yield* sql`INSERT INTO jones_workspace_duty_identity VALUES ('known','{}','{"id":1}')`;
      const observed = new Map<string, string | null>();
      const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const capture: Statement.Transformer = (statement) => {
        queries.push(statement.compile());
        return Effect.succeed(statement);
      };
      const startup = reconcile(sql, store).pipe(
        Effect.provideService(Statement.CurrentTransformer, capture),
        Effect.provideService(ClaimAbsence, {
          observe: (claim) =>
            Effect.sync(() => {
              observed.set(claim.claim_id, claim.native_owner_json);
              return { holder: claim.holder_json, status: "unknown" as const };
            }),
        }),
      );
      assert.deepEqual(yield* startup, { retained: 2, released: 0, status: "observed" });
      assert.equal(observed.get("known"), '{"id":1}');
      assert.isNull(observed.get("missing"));
      assert.lengthOf(queries, 1);
      const [query, params] = queries[0]!;
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      assert.isTrue(
        plan.some(({ detail }) => detail.includes("jones_workspace_duty_claims_unreleased")),
      );

      yield* sql`UPDATE jones_workspace_duty_claims SET released_at=NULL
        WHERE claim_id IN (
          SELECT claim_id FROM jones_workspace_duty_claims WHERE released_at IS NOT NULL LIMIT 10000
        )`;
      observed.clear();
      assert.deepEqual(yield* startup, { retained: 10001, released: 0, status: "bounded" });
      assert.equal(observed.size, 0);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);
