// The plan journal is shared with the headless `t3 jones install closeout`, which uses the same
// lock, schema validation and storage bounds when the desktop is closed or unresponsive.
export {
  MAX_PLAN_DISPOSITIONS,
  PlanStorageError,
  closedPlans,
  createInstallPlanStore,
  retainedPlans,
  type InstallPlanStore,
  type PlanDispositions,
  type PlanDocument,
  type PlanSnapshot,
} from "@t3tools/shared/jones/installPlanStore";
