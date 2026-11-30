import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerCompute } from "../serverCompute/ServerCompute.ts";
import { ComputeFailure, computeFailure } from "../serverCompute/failure.ts";
import { WorkspaceSearchProbe } from "../serverCompute/searchProbeClient.ts";
import { probeCommand } from "../workspace/SearchGitProbe.ts";
import { probeFailure } from "../serverCompute/searchProbeProtocol.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as NativeSearchRuntime from "../workspace/nativeSearchRuntime.ts";
import type { WorkspaceJobs } from "./computeContract.ts";

/** In-process algorithm fixture only. It uses fixed real Git operations but
 * supplies no FD4/native-custody evidence; those gates use the actual worker. */
export const nativeSearchProbeTestLayer = (cwd: string, wholeWord = false) =>
  Layer.effect(
    WorkspaceSearchProbe,
    Effect.gen(function* () {
      const vcs = yield* VcsProcess.VcsProcess;
      let epoch = 0;
      return WorkspaceSearchProbe.of({
        run: (input) =>
          vcs
            .run(
              probeCommand(
                input,
                input.kind === "ignoredCandidates" || input.kind === "repositoryPresence"
                  ? `${cwd}${input.repository ? `/${input.repository}` : ""}`
                  : cwd,
                30_000,
                wholeWord,
              ),
            )
            .pipe(
              Effect.map((output) => ({
                ...output,
                stdoutInvalidUtf8: output.stdoutInvalidUtf8 ?? false,
                stderrInvalidUtf8: output.stderrInvalidUtf8 ?? false,
              })),
              Effect.mapError((cause) => probeFailure("process-failed", cause)),
            ),
        beginScan: Effect.sync(() => ({
          owner: { kind: "scan" as const, epoch: ++epoch },
          end: Effect.void,
        })),
      });
    }),
  );

/** Existing domain tests exercise real finder behavior without depending on
 * Vitest's argv being an application bin entry. Process isolation is qualified
 * separately by nativeProcess.integration.test.ts; this is no process evidence.
 */
export const nativeWorkspaceTestLayer = Layer.effect(
  ServerCompute,
  Effect.gen(function* () {
    type Runtime = Effect.Success<ReturnType<typeof NativeSearchRuntime.make>>;
    type NativeError = Effect.Error<
      ReturnType<
        | Runtime["list"]
        | Runtime["search"]
        | Runtime["searchContents"]
        | Runtime["refresh"]
        | Runtime["refreshContent"]
      >
    >;
    // Each finder must finalize with its index lease, independent of the fixture's lifetime.
    const nativeContext = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
    >().pipe(
      Effect.map(
        Context.pick(FileSystem.FileSystem, Path.Path, ChildProcessSpawner.ChildProcessSpawner),
      ),
    );
    const indexes = new Map<string, Runtime>();
    let id = 0;
    return ServerCompute.of({
      acquireLogical: (key) =>
        Effect.gen(function* () {
          const index = yield* NativeSearchRuntime.make(key.cwd, key.variant).pipe(
            Effect.provide(
              nativeSearchProbeTestLayer(key.cwd).pipe(Layer.provide(VcsProcess.layer)),
            ),
            Effect.provideContext(nativeContext),
            Effect.mapError(
              (cause) =>
                new ComputeFailure({
                  reason: "finder-create",
                  cause,
                  scanTimedOut: false,
                }),
            ),
          );
          const handle = { handleId: `native-test-${++id}`, key };
          indexes.set(handle.handleId, index);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              indexes.delete(handle.handleId);
            }),
          );
          return handle;
        }),
      run: <K extends keyof WorkspaceJobs>(
        handle: { readonly handleId: string },
        operation: K,
        input: WorkspaceJobs[K]["input"],
      ) =>
        Effect.suspend(() => {
          const index = indexes.get(handle.handleId);
          if (!index) return Effect.fail(computeFailure("unavailable"));
          const handlers: {
            [P in keyof WorkspaceJobs]: (
              input: WorkspaceJobs[P]["input"],
            ) => Effect.Effect<WorkspaceJobs[P]["output"], NativeError>;
          } = {
            list: () => index.list(),
            search: (value) => index.search(value.query, value.limit, value.kind, value.imageOnly),
            searchContents: (value) => index.searchContents(value),
            refresh: (mode) => index.refresh(mode),
            refreshContent: () => index.refreshContent(),
          };
          return handlers[operation](input).pipe(
            Effect.mapError(
              (cause) =>
                new ComputeFailure({
                  reason:
                    operation === "refresh" || operation === "refreshContent"
                      ? "finder-refresh"
                      : "finder-search",
                  cause,
                  scanTimedOut:
                    typeof cause === "object" &&
                    cause !== null &&
                    "_tag" in cause &&
                    cause._tag === "WorkspaceSearchIndexScanTimedOut",
                }),
            ),
          );
        }),
    });
  }),
).pipe(Layer.provide(NodeServices.layer));
