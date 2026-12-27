// oxlint-disable effecttsgo/node-builtin-import -- Browser profile folders are also used outside Effect by Playwright.
import * as NodePath from "node:path";
import * as NodeFSP from "node:fs/promises";
import {
  browserProfileNameKey,
  PreviewProfileError,
  ServerBrowserProfile,
  type PreviewCreateProfileInput,
  type PreviewProfileInput,
  type PreviewRenameProfileInput,
  type ServerBrowserProfileSummary,
} from "@t3tools/contracts/jones/browserProfiles";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { profilePresence } from "./profileDirectories.ts";

const catalog = Schema.fromJsonString(
  Schema.Struct({ profiles: Schema.Array(ServerBrowserProfile) }),
);
type Catalog = typeof catalog.Type;
type ProfileInput = typeof PreviewProfileInput.Type;
const encode = Schema.encodeSync(catalog);
const isProfileError = Schema.is(PreviewProfileError);
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const unavailable = () =>
  new PreviewProfileError({ message: "The server browser profile catalog is unavailable." });
const missing = () => new PreviewProfileError({ message: "Choose an active browser profile." });

interface ManagedHost {
  readonly available: () => Promise<boolean>;
  readonly closeIdle: (id: string) => Promise<void>;
  readonly ownsStream?: (id: string) => boolean;
  readonly inUse?: (id: string) => Effect.Effect<boolean>;
  readonly setupOpen: (id: string) => boolean;
  readonly setup: (profile: ServerBrowserProfile) => Promise<"opened" | "already-open">;
}

const read = Effect.fn("ProfileCatalog.read")(function* (file: string) {
  const files = yield* FileSystem.FileSystem;
  return yield* files.readFileString(file).pipe(
    Effect.catchIf(
      (e) => e.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );
});

/** One catalog per ServerBrowser. Commit on disk before publishing a new snapshot to tab opens. */
export const make = Effect.fn("ProfileCatalog.make")(function* (
  stateDir: string,
  host: ManagedHost,
) {
  const folder = NodePath.join(stateDir, "server-browser");
  const file = NodePath.join(folder, "managed-chrome-profiles.json");
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const random = yield* SecureRandom.SecureRandom;
  const lock = yield* Semaphore.make(1);
  // atomicWrite normally follows symlinks. Reject redirected managed state.
  const validateDestination = Effect.gen(function* () {
    const safe = yield* Effect.promise(async () => {
      for (const target of [folder, file]) {
        const info = await NodeFSP.lstat(target).catch((e: NodeJS.ErrnoException) =>
          e.code === "ENOENT" ? undefined : null,
        );
        if (info === null || (info && !(target === folder ? info.isDirectory() : info.isFile())))
          return false;
      }
      return true;
    });
    if (!safe) return yield* unavailable();
  });
  const save = (next: Catalog) =>
    validateDestination.pipe(
      Effect.andThen(
        writeFileStringAtomically({
          filePath: file,
          contents: encode(next),
          mode: 0o600,
        }),
      ),
      Effect.provideContext(services),
      Effect.mapError(unavailable),
    );
  const load = Effect.gen(function* () {
    yield* validateDestination;
    const stored = yield* read(file);
    if (stored === undefined) return { profiles: [] } as Catalog;
    const parsed = yield* Schema.decodeEffect(catalog)(stored);
    if (new Set(parsed.profiles.map((p) => p.id)).size !== parsed.profiles.length)
      return yield* unavailable();
    return parsed;
  });
  let current = yield* load.pipe(
    Effect.tapError(() => Effect.logWarning("Server browser profile catalog could not be loaded.")),
    Effect.orElseSucceed(() => undefined),
  );
  const find = (id: string) => current?.profiles.find((p) => p.id === id);
  const active = () => current?.profiles.filter((p) => !p.archived) ?? [];
  // Setup may wait on Chrome. Keep unrelated catalog edits free while protecting this ID
  // from archive through the entire check, launch and publication of its setup state.
  const lifecycle = new Map<string, Semaphore.Semaphore>();
  const withLifecycle = <A, E>(
    id: string,
    operation: Effect.Effect<A, E>,
  ): Effect.Effect<A, E | PreviewProfileError> =>
    Effect.suspend<A, E | PreviewProfileError, never>(() => {
      const profile = find(id);
      if (!profile || profile.archived) return Effect.fail(missing());
      let gate = lifecycle.get(id);
      if (!gate) {
        gate = Semaphore.makeUnsafe(1);
        lifecycle.set(id, gate);
      }
      return gate.withPermits(1)(Effect.uninterruptible(operation));
    });
  const presence = (profile: ServerBrowserProfile) =>
    Effect.tryPromise({
      try: () => profilePresence(stateDir, profile, host.ownsStream?.(profile.id)),
      catch: unavailable,
    });
  const setupOpen = (profile: ServerBrowserProfile) =>
    host.setupOpen(profile.id)
      ? Effect.succeed(true)
      : presence(profile).pipe(Effect.map((state) => state.setupOpen === true));
  const requireIdle = Effect.fn("ProfileCatalog.requireIdle")(function* (id: string) {
    if (host.inUse && (yield* host.inUse(id)))
      return yield* new PreviewProfileError({
        message: "Close all tabs using this profile first.",
      });
  });
  const summary = Effect.fn("ProfileCatalog.summary")(function* (
    profile: ServerBrowserProfile,
  ): Effect.fn.Return<ServerBrowserProfileSummary, PreviewProfileError> {
    const {
      ready,
      detected1PasswordExtension,
      setupOpen: persistedSetup,
    } = yield* presence(profile);
    return {
      ...profile,
      detected1PasswordExtension,
      provisioningState:
        persistedSetup || host.setupOpen(profile.id)
          ? "setup-open"
          : ready
            ? "ready"
            : "uninitialized",
    };
  });
  const update = Effect.fn("ProfileCatalog.update")(
    function* <T>(
      change: (before: Catalog) => Effect.Effect<readonly [Catalog, T], PreviewProfileError>,
    ) {
      if (!current) return yield* unavailable();
      const [next, result] = yield* change(current);
      if (next !== current) {
        yield* save(next);
        current = next;
      }
      return result;
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );
  const nameTaken = (name: string, except?: string) =>
    active().some(
      (profile) =>
        profile.id !== except &&
        browserProfileNameKey(profile.name) === browserProfileNameKey(name),
    );
  const duplicateName = () =>
    new PreviewProfileError({
      message: "An active profile already uses this name. Choose a different name.",
    });
  const changeProfile = (profileId: string, name?: string) =>
    update((before) =>
      Effect.gen(function* () {
        const profile = find(profileId);
        if (!profile || profile.archived) return yield* missing();
        if (name === undefined && (yield* setupOpen(profile)))
          return yield* new PreviewProfileError({
            message: "Quit Chrome (⌘Q) before archiving this profile.",
          });
        if (name !== undefined && nameTaken(name, profileId)) return yield* duplicateName();
        const edited = name === undefined ? { ...profile, archived: true } : { ...profile, name };
        const next = {
          ...before,
          profiles: before.profiles.map((p) => (p.id === profileId ? edited : p)),
        };
        return [next, edited] as const;
      }),
    );
  const result = (profile: ServerBrowserProfile) =>
    summary(profile).pipe(Effect.map((profile) => ({ profile })));
  const rpc = {
    listProfiles: Effect.fn("ProfileCatalog.listProfiles")(function* (_input: unknown) {
      if (!current) return yield* unavailable();
      const profiles = active();
      return {
        managedChromeAvailable: yield* Effect.promise(host.available),
        profiles: yield* Effect.forEach(profiles, summary, { concurrency: 4 }),
      };
    }),
    createProfile: Effect.fn("ProfileCatalog.createProfile")(function* ({
      name,
    }: typeof PreviewCreateProfileInput.Type) {
      if (!(yield* Effect.promise(host.available)))
        return yield* new PreviewProfileError({
          message:
            "Managed Chrome requires Google Chrome in Applications and an active Mac desktop session.",
        });
      const profile: ServerBrowserProfile = {
        name,
        storeClass: "managed-chrome",
        id: "managed-" + (yield* random.uuidV4()),
        createdAt: yield* now,
      };
      yield* update((before) =>
        nameTaken(name)
          ? Effect.fail(duplicateName())
          : Effect.succeed([
              { ...before, profiles: [...before.profiles, profile] },
              profile,
            ] as const),
      );
      return yield* result(profile);
    }),
    renameProfile: ({ profileId, name }: typeof PreviewRenameProfileInput.Type) =>
      changeProfile(profileId, name).pipe(Effect.flatMap(result)),
    archiveProfile: ({ profileId }: ProfileInput) =>
      withLifecycle(
        profileId,
        requireIdle(profileId).pipe(
          Effect.andThen(
            Effect.tryPromise({
              try: () => host.closeIdle(profileId),
              catch: () =>
                new PreviewProfileError({
                  message:
                    "Could not close Managed Chrome. Close the profile’s tabs and try archiving again.",
                }),
            }),
          ),
          Effect.andThen(changeProfile(profileId)),
        ),
      ).pipe(
        Effect.tap(() => Effect.sync(() => lifecycle.delete(profileId))),
        Effect.flatMap(result),
      ),
    openProfileSetupWindow: Effect.fn("ProfileCatalog.openProfileSetupWindow")(
      ({ profileId }: ProfileInput) =>
        withLifecycle(
          profileId,
          Effect.gen(function* () {
            const profile = find(profileId);
            if (!profile || profile.archived) return yield* missing();
            yield* requireIdle(profileId);
            if (yield* setupOpen(profile)) return { profileId, status: "already-open" as const };
            const status = yield* Effect.tryPromise({
              try: () => host.setup(profile),
              catch: (cause) =>
                isProfileError(cause)
                  ? cause
                  : new PreviewProfileError({
                      message:
                        "Could not open setup. Quit Chrome (⌘Q) for this profile and try again.",
                    }),
            });
            return { profileId, status };
          }),
        ),
    ),
  };
  return {
    rpc,
    find,
    active,
    withTab: <A, E>(id: string, open: Effect.Effect<A, E>) =>
      withLifecycle(
        id,
        Effect.gen(function* () {
          const profile = find(id);
          if (!profile || profile.archived) return yield* missing();
          if (!(yield* Effect.promise(host.available)))
            return yield* new PreviewProfileError({
              message:
                "Managed Chrome requires Google Chrome in Applications and an active Mac desktop session.",
            });
          if (yield* setupOpen(profile))
            return yield* new PreviewProfileError({
              message: "Quit Chrome (⌘Q) before opening this profile.",
            });
          return yield* open;
        }),
      ),
  };
});
export type ProfileCatalog = Effect.Success<ReturnType<typeof make>>;
