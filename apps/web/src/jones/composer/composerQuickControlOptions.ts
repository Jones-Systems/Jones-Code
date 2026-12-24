import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";

type SelectDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;

export const QUICK_EFFORTS = [
  {
    value: "medium",
    label: "M",
    name: "Medium",
    alternate: { value: "low", label: "L", name: "Low" },
  },
  { value: "high", label: "H", name: "High", alternate: null },
  {
    value: "xhigh",
    label: "E",
    name: "Extra high",
    alternate: { value: "max", label: "Max", name: "Max" },
  },
  { value: "persistent", label: "P", name: "Persistent", alternate: null },
] as const;

export function getQuickServiceTier(selects: ReadonlyArray<SelectDescriptor>) {
  return selects.find(
    ({ id, options }) =>
      id === "serviceTier" &&
      options.some(({ id }) => id === "priority") &&
      options.some(({ id }) => id === "default"),
  );
}

export function getQuickUltrafast(tier: SelectDescriptor | undefined) {
  return tier?.options.find(({ id }) => id === "ultrafast");
}
