// oxlint-disable effecttsgo/node-builtin-import -- Build configs read this before any Effect runtime.
import * as NodePath from "node:path";

import { cliAssets } from "../../lib/cli-assets.ts";

/** SEA asset key bin.ts serves for the server compute worker. */
export const serverComputeWorkerAssetKey = "serverComputeWorker.mjs";

/** The worker is its own single-file pack inside the CLI asset directory, so the CLI's top-level chunks never include it. */
export function serverComputeWorkerAssetPath(cliAssetDir: string): string {
  return NodePath.join(cliAssetDir, "compute", serverComputeWorkerAssetKey);
}

/** Every SEA asset of the embedded server: upstream's CLI modules plus the Jones compute worker. */
export function seaAssets(cliAssetDir: string): Record<string, string> {
  return {
    ...cliAssets(cliAssetDir),
    [serverComputeWorkerAssetKey]: serverComputeWorkerAssetPath(cliAssetDir),
  };
}
