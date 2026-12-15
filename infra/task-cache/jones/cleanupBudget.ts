// Workers Free allows 50 D1 queries per invocation. Each cleanup batch issues
// one claim, up to 16 deletes, and a sweep (one SELECT and one two-statement
// D1 batch). That is at most 19 D1 calls, or 20 individual SQL statements.
export const jonesCleanupBudget = { batchSize: 16, batches: 1 } as const;
