import type { Plugin } from "vite-plus";

/**
 * Keeps function and class names in minified web chunks, so `t3 app profile` can name what the
 * installed app runs. Packaged apps ship no source maps. `--minify false` builds stay unminified.
 */
export function readableFunctionNamesPlugin(): Plugin {
  const keepNames = { function: true, class: true };
  return {
    name: "jones:readable-function-names",
    apply: "build",
    config: (config) =>
      config.build?.minify === false
        ? undefined
        : {
            build: {
              rolldownOptions: {
                output: { minify: { compress: { keepNames }, mangle: { keepNames } } },
              },
            },
          },
  };
}
