// oxlint-disable effecttsgo/node-builtin-import -- Browser profile folders are also used outside Effect by Playwright.
import * as NodePath from "node:path";
import * as NodeFSP from "node:fs/promises";
import {
  BrowserProfile,
  BrowserProfileId,
  BUILT_IN_BROWSER_PROFILES,
  INCOGNITO_BROWSER_PROFILE_ID,
  isBuiltInBrowserProfileId,
} from "@t3tools/contracts/browserProfile";
import {
  browserProfileNameKey,
  PreviewProfileError,
  ServerBrowserProfile,
  type PreviewCreateProfileInput,
  type PreviewProfileInput,
  type PreviewRenameProfileInput,
  type ServerBrowserProfileSummary,
} from "@t3tools/contracts/jones/browserProfiles";
import type { PreviewReportProfilesInput } from "@t3tools/contracts/preview";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { profilePresence, verifyClearDirectory } from "./profileDirectories.ts";

const legacy = Schema.fromJsonString(
  Schema.Struct({ profiles: Schema.Array(BrowserProfile), defaultProfileId: BrowserProfileId }),
);
const catalog = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    profiles: Schema.Array(ServerBrowserProfile),
    defaultProfileId: Schema.optional(BrowserProfileId),
    // Only untouched imports still share deletion with pre-catalog desktop clients.
    sharedImports: Schema.Array(BrowserProfileId),
  }),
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
  readonly ownsStream?: (id: string) => boolean;
  readonly inUse?: (id: string) => Effect.Effect<boolean>;
  readonly setupOpen: (id: string) => boolean;
  readonly setup: (profile: ServerBrowserProfile) => Promise<"opened" | "already-open">;
}

function newImports(
  current: Catalog,
  profiles: ReadonlyArray<BrowserProfile>,
  createdAt: string,
  isolated: boolean,
) {
  const seen = new Set(current.profiles.map((p) => p.id));
  const added: ServerBrowserProfile[] = [];
  for (const { id, name } of profiles) {
    // Reports can arrive years after an edit. They have no authority over existing IDs.
    if (seen.has(id) || id.startsWith("managed-") || id.startsWith("server-")) continue;
    seen.add(id);
    added.push({ id, name, createdAt, storeClass: isolated ? "isolated-chrome" : "built-in" });
  }
  return added;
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
  useInstalled: () => Promise<boolean>,
) {
  const folder = NodePath.join(stateDir, "server-browser");
  const file = NodePath.join(folder, "profiles-catalog.json");
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const random = yield* SecureRandom.SecureRandom;
  const lock = yield* Semaphore.make(1);
  // atomicWrite normally follows symlinks. Neither the catalog nor its migration may redirect.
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
    if (stored !== undefined) {
      const parsed = yield* Schema.decodeEffect(catalog)(stored);
      const ids = new Set(parsed.profiles.map((p) => p.id));
      if (
        ids.size !== parsed.profiles.length ||
        (parsed.defaultProfileId !== undefined &&
          !parsed.profiles.some(
            (p) =>
              p.id === parsed.defaultProfileId &&
              !p.archived &&
              p.storeClass !== "managed-chrome" &&
              p.id !== INCOGNITO_BROWSER_PROFILE_ID,
          )) ||
        parsed.profiles.some(
          (p) => (p.storeClass === "managed-chrome") !== p.id.startsWith("managed-"),
        )
      )
        return yield* unavailable();
      return parsed;
    }
    const createdAt = yield* now;
    const initial: Catalog = {
      version: 1,
      sharedImports: [],
      profiles: BUILT_IN_BROWSER_PROFILES.map(({ id, name }) => ({
        id,
        name,
        createdAt,
        storeClass: "built-in",
      })),
    };
    const old = NodePath.join(folder, "reported-profiles.json");
    const regular = yield* Effect.promise(() =>
      NodeFSP.lstat(old).then(
        (info) => info.isFile(),
        () => false,
      ),
    );
    const raw = regular ? yield* read(old) : undefined;
    let next = initial;
    if (raw !== undefined) {
      const previous = yield* Schema.decodeEffect(legacy)(raw).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (previous) {
        const imported = newImports(
          initial,
          previous.profiles,
          createdAt,
          yield* Effect.promise(useInstalled),
        );
        next = {
          ...initial,
          profiles: [...initial.profiles, ...imported],
          sharedImports: imported.map(({ id }) => id),
        };
        if (
          next.profiles.some(
            (p) => p.id === previous.defaultProfileId && p.id !== INCOGNITO_BROWSER_PROFILE_ID,
          )
        )
          next = { ...next, defaultProfileId: previous.defaultProfileId };
      }
    }
    yield* save(next);
    return next;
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
      if (isBuiltInBrowserProfileId(id)) return operation;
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
      hasLocalProfileDir,
      detected1PasswordExtension,
      setupOpen: persistedSetup,
    } = yield* presence(profile);
    if (profile.storeClass !== "managed-chrome") return { ...profile, hasLocalProfileDir };
    return {
      ...profile,
      hasLocalProfileDir,
      detected1PasswordExtension,
      provisioningState:
        persistedSetup || host.setupOpen(profile.id)
          ? "setup-open"
          : hasLocalProfileDir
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
        if (!profile || profile.archived || isBuiltInBrowserProfileId(profileId))
          return yield* missing();
        if (
          name === undefined &&
          profile.storeClass === "managed-chrome" &&
          (yield* setupOpen(profile))
        )
          return yield* new PreviewProfileError({
            message: "Quit Chrome (⌘Q) before archiving this profile.",
          });
        if (name !== undefined && nameTaken(name, profileId)) return yield* duplicateName();
        const edited = name === undefined ? { ...profile, archived: true } : { ...profile, name };
        const next = {
          ...before,
          profiles: before.profiles.map((p) => (p.id === profileId ? edited : p)),
          sharedImports: before.sharedImports.filter((id) => id !== profileId),
          defaultProfileId:
            edited.archived && before.defaultProfileId === profileId
              ? undefined
              : before.defaultProfileId,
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
        defaultProfileId: current.defaultProfileId,
        managedChromeAvailable: yield* Effect.promise(host.available),
        profiles: yield* Effect.forEach(profiles, summary, { concurrency: 4 }),
      };
    }),
    createProfile: Effect.fn("ProfileCatalog.createProfile")(function* ({
      name,
      storeClass,
    }: typeof PreviewCreateProfileInput.Type) {
      if (storeClass === "managed-chrome" && !(yield* Effect.promise(host.available)))
        return yield* new PreviewProfileError({
          message:
            "Managed Chrome requires Google Chrome in Applications and an active Mac desktop session.",
        });
      const profile: ServerBrowserProfile = {
        name,
        storeClass,
        id: (storeClass === "managed-chrome" ? "managed-" : "server-") + (yield* random.uuidV4()),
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
        requireIdle(profileId).pipe(Effect.andThen(changeProfile(profileId))),
      ).pipe(
        Effect.tap(() => Effect.sync(() => lifecycle.delete(profileId))),
        Effect.flatMap(result),
      ),
    setDefaultProfile: ({ profileId }: ProfileInput) =>
      update((before) =>
        Effect.gen(function* () {
          const profile = find(profileId);
          if (!profile || profile.archived || profileId === INCOGNITO_BROWSER_PROFILE_ID)
            return yield* missing();
          if (profile.storeClass === "managed-chrome")
            return yield* new PreviewProfileError({
              message: "Choose Managed Chrome explicitly when opening a tab.",
            });
          return [
            {
              ...before,
              defaultProfileId: profileId,
              sharedImports: before.sharedImports.filter((id) => id !== profileId),
            },
            { defaultProfileId: profileId },
          ] as const;
        }),
      ),
    openProfileSetupWindow: Effect.fn("ProfileCatalog.openProfileSetupWindow")(
      ({ profileId }: ProfileInput) =>
        withLifecycle(
          profileId,
          Effect.gen(function* () {
            const profile = find(profileId);
            if (!profile || profile.archived || profile.storeClass !== "managed-chrome")
              return yield* missing();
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
    withLifecycle,
    setupOpen,
    find,
    active,
    defaultId: () => current?.defaultProfileId,
    // Serialize deletion with catalog edits. An old desktop sends only an ID,
    // so a matching name or directory cannot establish ownership.
    clearSharedImport: <E>(id: string, clear: Effect.Effect<void, E>) =>
      lock.withPermits(1)(
        Effect.uninterruptible(
          Effect.suspend(() => {
            const profile = find(id);
            return profile &&
              !profile.archived &&
              !isBuiltInBrowserProfileId(id) &&
              !id.startsWith("server-") &&
              profile.storeClass !== "managed-chrome" &&
              current?.sharedImports.includes(id)
              ? clear
              : Effect.void;
          }),
        ),
      ),
    report: (input: PreviewReportProfilesInput) =>
      update((before) =>
        Effect.gen(function* () {
          const imported = newImports(
            before,
            input.profiles,
            yield* now,
            input.profiles.length > 0 && (yield* Effect.promise(useInstalled)),
          );
          if (!imported.length) return [before, undefined] as const;
          // A live report cannot claim an existing directory in either engine,
          // or select a default. Only the on-disk migration has that history.
          const sharedImports = [...before.sharedImports];
          for (const { id } of imported) {
            const empty = yield* Effect.promise(async () => {
              try {
                return (
                  !(await verifyClearDirectory(NodePath.join(folder, "profiles"), id)) &&
                  !(await verifyClearDirectory(
                    NodePath.join(folder, "installed-chrome", "profiles"),
                    id,
                  ))
                );
              } catch {
                return false;
              }
            });
            if (empty) sharedImports.push(id);
          }
          return [
            { ...before, profiles: [...before.profiles, ...imported], sharedImports },
            undefined,
          ] as const;
        }),
      ).pipe(Effect.catch(() => Effect.logWarning("Could not save legacy browser profiles."))),
  };
});
export type ProfileCatalog = Effect.Success<ReturnType<typeof make>>;
