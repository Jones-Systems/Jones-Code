import type { PreparationSweep } from "./protocol.ts";

/** Coalesces cleanup demand and allows at most two retries per pass request. */
export function preparationCleanupDemand(sweep: () => Promise<PreparationSweep>) {
  let demand: "startup" | "requested" | undefined = "startup";
  let retries = 2;
  let pending: Promise<void> | undefined;
  const request = () => {
    demand = "requested";
    retries = 2;
  };
  const flush = (mode: "maintenance" | "before-stage" = "maintenance"): Promise<void> => {
    // Startup-only demand belongs to maintenance. A requested pass must enter the FIFO before
    // the stage, even if an earlier sweep may already have taken its storage snapshot.
    const shouldSchedule =
      mode === "before-stage"
        ? demand === "requested"
        : demand !== undefined && pending === undefined;
    if (!shouldSchedule) return pending ?? Promise.resolve();
    demand = undefined;
    const retry = () => {
      // A newer request or scheduled pass owns its own retry allowance.
      if (pending === pass && demand === undefined && retries > 0) {
        retries -= 1;
        demand = "requested";
      }
    };
    // Invoke the scheduler synchronously, including when maintenance initiates the pass.
    const started = (async () => sweep())();
    const pass = started
      .then(
        (result) => {
          if (result.failed > 0) retry();
          // Expected retained downloads and standing holds deliberately raise no demand.
        },
        (cause: unknown) => {
          retry();
          throw cause;
        },
      )
      .finally(() => {
        if (pending === pass) pending = undefined;
      });
    pending = pass;
    return pass;
  };
  return { request, flush };
}
