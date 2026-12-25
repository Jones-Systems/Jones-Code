import * as NodeOS from "node:os";

/** A native client build shares its machine: a third of the CPUs, and never more than this. */
const maxBuildJobs = 6;

/** `T3_NATIVE_CLIENT_JOBS` picks another count, but no value lifts the cap. */
export const nativeBuildJobs = (requested?: string, cpus = NodeOS.availableParallelism()) => {
  const jobs = /^\s*\d+\s*$/.test(requested ?? "") ? Number(requested) : 0;
  return Math.min(maxBuildJobs, Math.max(1, jobs || Math.floor(cpus / 3)));
};

export type NativeBuildTool = "pod" | "xcodebuild" | "gradle";

/** The program, bounded arguments and priority for one heavy build command. */
export const nativeBuildInvocation = (
  tool: NativeBuildTool,
  args: ReadonlyArray<string>,
  options: { readonly jobs: number; readonly platform: NodeJS.Platform; readonly gradlew: string },
) => {
  const posix = options.platform !== "win32";
  switch (tool) {
    case "pod":
      return { program: "pod", args: [...args], nice: posix };
    case "xcodebuild":
      return {
        program: "xcrun",
        args: [
          "xcodebuild",
          "-jobs",
          String(options.jobs),
          ...args,
          // Xcode gives each whole-module Swift compile one thread per CPU, whatever -jobs says.
          // Off means one thread; the object files are the same.
          "SWIFT_USE_PARALLEL_WHOLE_MODULE_OPTIMIZATION=NO",
          // expo-modules-jsi runs its own xcodebuild inside one of these jobs and drops the
          // environment. Its patch reads this setting; two at most, as they add to this build's.
          `JONES_NESTED_XCODE_JOBS=${Math.min(options.jobs, 2)}`,
        ],
        nice: posix,
      };
    case "gradle":
      return {
        program: options.gradlew,
        args: [
          ...args,
          `--max-workers=${options.jobs}`,
          // The daemon does the work and keeps the priority it started with. This makes Gradle
          // start one with `nice -n 10`, or reuse only such a daemon. Running the client under
          // nice as well would add up to 20.
          ...(posix ? ["--priority=low"] : []),
        ],
        nice: false,
      };
  }
};
