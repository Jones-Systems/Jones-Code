/**
 * Staged runtime installs run without the workspace lockfile, so a range such
 * as `^1.2.0-beta.15` resolves to whatever the registry offers on build day.
 * A newer release then misses its version-keyed patch and the install fails
 * with ERR_PNPM_UNUSED_PATCH. Pinning every staged dependency to the version
 * the lockfile resolved keeps artifacts on the qualified dependency set.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { fromYaml } from "@t3tools/shared/schemaYaml";

const LockedDependencies = Schema.Record(Schema.String, Schema.Struct({ version: Schema.String }));

export const StageLockfile = Schema.Struct({
  importers: Schema.Record(
    Schema.String,
    Schema.Struct({
      dependencies: Schema.optional(LockedDependencies),
      optionalDependencies: Schema.optional(LockedDependencies),
    }),
  ),
  packages: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type StageLockfile = typeof StageLockfile.Type;

const decodeStageLockfile = Schema.decodeEffect(fromYaml(StageLockfile));

export class StageDependencyNotLockedError extends Schema.TaggedError<StageDependencyNotLockedError>()(
  "StageDependencyNotLockedError",
  { dependency: Schema.String, spec: Schema.String, importers: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Staged dependency ${this.dependency}@${this.spec} has no registry version in pnpm-lock.yaml for ${this.importers.join(", ")}.`;
  }
}

export const readStageLockfile = Effect.fn("readStageLockfile")(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* decodeStageLockfile(
    yield* fs.readFileString(path.join(repoRoot, "pnpm-lock.yaml")),
  );
});

/** Lockfile versions carry peer and patch suffixes, e.g. `1.0.0(patch_hash=...)`. */
function exactRegistrySpec(lockedVersion: string): string | undefined {
  const version = lockedVersion.split("(", 1)[0] ?? "";
  if (version.length === 0 || /^(?:link|file|workspace):/.test(version)) return undefined;
  // An npm alias locks as `<target>@<version>`; a plain version never contains `@`.
  return version.lastIndexOf("@") > 0 ? `npm:${version}` : version;
}

/**
 * Importers are searched in order, so list the importer whose declaration the
 * staged manifest kept first. A dependency no importer declares, such as a
 * platform binary package, must already name an exact locked package version.
 */
export const lockStageDependencies = Effect.fn("lockStageDependencies")(function* (
  lockfile: StageLockfile,
  dependencies: Readonly<Record<string, string>>,
  importers: ReadonlyArray<string>,
) {
  const locked: Record<string, string> = {};
  for (const [name, spec] of Object.entries(dependencies)) {
    const declared = importers
      .map((importer) => lockfile.importers[importer])
      .map((entry) => entry?.dependencies?.[name] ?? entry?.optionalDependencies?.[name])
      .find((entry) => entry !== undefined);
    const version = declared
      ? exactRegistrySpec(declared.version)
      : lockfile.packages && Object.hasOwn(lockfile.packages, `${name}@${spec}`)
        ? spec
        : undefined;
    if (version === undefined) {
      return yield* new StageDependencyNotLockedError({
        dependency: name,
        spec,
        importers: [...importers],
      });
    }
    locked[name] = version;
  }
  return locked;
});
