import type { OrchestratorQueue } from "./queues";

export type OrchestratorTab = OrchestratorQueue | "compose";

const TAB_ORDER = ["done", "compose", "input"] as const;

export function orchestratorTabAfterSwipe(
  tab: OrchestratorTab,
  {
    translationX,
    translationY,
    canceled,
  }: {
    readonly translationX: number;
    readonly translationY: number;
    readonly canceled: boolean;
  },
): OrchestratorTab | undefined {
  const distance = Math.abs(translationX);
  if (canceled || distance < 44 || distance < 1.6 * Math.abs(translationY)) return undefined;

  return TAB_ORDER[TAB_ORDER.indexOf(tab) + (translationX < 0 ? 1 : -1)];
}
