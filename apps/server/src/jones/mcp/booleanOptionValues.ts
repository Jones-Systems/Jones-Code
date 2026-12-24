import { withLegacyUltracodeEffort } from "@t3tools/shared/model";
import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";

const isBooleanText = (value: ProviderOptionSelection["value"]): value is "true" | "false" =>
  value === "true" || value === "false";

/**
 * Some agents' tool calls send a boolean model option such as fastMode as the string "true" or
 * "false". The option map also takes strings, for select options, so the value arrives as text.
 * Exactly those two strings become booleans where a descriptor declares the option boolean. Any
 * other value is returned as it came, so the descriptor check still refuses "yes", "1" or "True".
 */
export function withBooleanOptionValues<
  Selections extends ReadonlyArray<ProviderOptionSelection> | null | undefined,
>(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
  selections: Selections,
): Selections | Array<ProviderOptionSelection> {
  const spellsBoolean = (selection: ProviderOptionSelection) =>
    isBooleanText(selection.value) &&
    descriptors?.some(
      (descriptor) => descriptor.id === selection.id && descriptor.type === "boolean",
    ) === true;
  if (!selections?.some(spellsBoolean)) return selections;
  return selections.map((selection) =>
    spellsBoolean(selection) ? { id: selection.id, value: selection.value === "true" } : selection,
  );
}

/** Normalize each layer before merging. Keep duplicates within a layer visible to admission. */
export function normalizeLaunchOptions(
  descriptors: readonly ProviderOptionDescriptor[] | undefined,
  requested: ModelSelection["options"],
  inherited?: ModelSelection["options"],
): ModelSelection["options"] {
  const normalize = (options: ModelSelection["options"]) =>
    withLegacyUltracodeEffort(descriptors, withBooleanOptionValues(descriptors, options));
  const explicit = normalize(requested);
  if (!inherited?.length || explicit?.length === 0) return explicit;
  const held = normalize(inherited)!;
  const overrides = new Set(explicit?.map(({ id }) => id));
  return [...held.filter(({ id }) => !overrides.has(id)), ...(explicit ?? [])];
}

/** The same for a whole selection, by the options its provider declares on any of its models. */
export function selectionWithBooleanOptionValues(
  provider: Pick<ServerProvider, "models"> | undefined,
  selection: ModelSelection,
): ModelSelection {
  const options = withBooleanOptionValues(
    provider?.models.flatMap((model) => model.capabilities?.optionDescriptors ?? []),
    selection.options,
  );
  return options === undefined || options === selection.options
    ? selection
    : { ...selection, options };
}
