/**
 * Jones reads only the manifest bundled with the build. Upstream's hourly remote manifest
 * carries open-ended `t3CodeRange` policies that would flag or refuse CLIs Jones's adapter
 * handles, and its disk cache is ignored too. Edit model-manifest.json and bump `updatedAt`.
 */
export const JONES_REMOTE_MODEL_MANIFEST_ENABLED: boolean = false;
