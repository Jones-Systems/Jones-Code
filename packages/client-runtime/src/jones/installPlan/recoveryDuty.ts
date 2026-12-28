// Stateless on purpose: the desktop main process and its staging worker each bundle a copy.
import type { JonesInstallPlan } from "@t3tools/contracts/jones/installPlan";

/** A paused rollout gate alone does not indicate outstanding native work. */
export function planHasLaptopRecoveryDuty(plan: JonesInstallPlan): boolean {
  return (
    (plan.laptop.stageAbandonment !== undefined &&
      plan.laptop.stageAbandonment.status !== "retired") ||
    plan.laptop.operations.some(
      (o) =>
        o.result === undefined ||
        o.result.code === "native-unconfirmed" ||
        ["running", "stop-requested", "held"].includes(o.result.status),
    )
  );
}
