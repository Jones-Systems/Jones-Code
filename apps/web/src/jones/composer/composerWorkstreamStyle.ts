import * as Schema from "effect/Schema";
import { useLocalStorage, writeLocalStorageValue } from "../../hooks/useLocalStorage";

const STORAGE_KEY = "jones.composer-workstream-style.v1";
const WorkstreamStyle = Schema.Literals(["pill", "subtle"]);
const StoredWorkstreamStyle = Schema.NullOr(WorkstreamStyle);

export type ComposerWorkstreamStyle = typeof WorkstreamStyle.Type;
export const DEFAULT_COMPOSER_WORKSTREAM_STYLE: ComposerWorkstreamStyle = "subtle";

export function useComposerWorkstreamStyle(): ComposerWorkstreamStyle {
  const [style] = useLocalStorage(STORAGE_KEY, null, StoredWorkstreamStyle);
  return style ?? DEFAULT_COMPOSER_WORKSTREAM_STYLE;
}

export function setComposerWorkstreamStyle(style: ComposerWorkstreamStyle) {
  writeLocalStorageValue(STORAGE_KEY, style, null, StoredWorkstreamStyle);
}

export function resetComposerWorkstreamStyle() {
  writeLocalStorageValue(STORAGE_KEY, null, null, StoredWorkstreamStyle);
}
