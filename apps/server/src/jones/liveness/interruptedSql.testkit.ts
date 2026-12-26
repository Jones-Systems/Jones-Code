import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * A client whose matching statements end interrupted while `interrupts` allows it, as when a query
 * inherits the interrupt of shared work. Every matching statement is counted.
 */
export const interruptedSql = (
  sql: SqlClient.SqlClient,
  matches: (statement: string) => boolean,
) => {
  const state = { interrupts: 0, statements: 0 };
  const client = new Proxy(sql, {
    apply: (target, self, args: Array<unknown>) => {
      const statement = Reflect.apply(target, self, args);
      const parts = args[0];
      if (!Array.isArray(parts) || !matches(parts.join("?"))) return statement;
      return Effect.suspend(() => {
        state.statements++;
        if (state.interrupts === 0) return statement as Effect.Effect<unknown>;
        state.interrupts--;
        return Effect.interrupt;
      });
    },
  });
  return { client, state };
};
