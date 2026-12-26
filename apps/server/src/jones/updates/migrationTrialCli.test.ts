// oxlint-disable effecttsgo/node-builtin-import -- Real Unix socket fixture for the detached helper's private control protocol.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import { expect } from "vite-plus/test";

import { installRecoveryCommand } from "./installRecoveryCli.ts";
import * as Timing from "./migrationTiming.ts";

it.layer(
  Layer.mergeAll(NodeServices.layer, PlatformCrypto.layer, NetService.layer, TestConsole.layer),
)("offline migration trial CLI", (it) => {
  it.effect(
    "uses only the owner's live helper, confirms stop and leaves missing or mismatched acknowledgements unknown",
    () =>
      Effect.gen(function* () {
        const uid = yield* HostProcess.UserId;
        if (uid === undefined) return;
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "migration-trial-" }),
        );
        const key = NodeCrypto.createHash("sha256").update(home).digest("hex").slice(0, 32);
        const directory = `/tmp/jones-trial-${uid}-${key}`;
        const address = `${directory}/control.sock`;
        yield* Effect.acquireRelease(fs.makeDirectory(directory, { mode: 0o700 }), () =>
          fs.remove(directory, { recursive: true }).pipe(Effect.orDie),
        );
        const target = {
          trialId: "a".repeat(64),
          transactionId: "b".repeat(64),
          environmentId: "laptop",
        };
        const requests: unknown[] = [];
        const server = NodeNet.createServer((socket) => {
          let data = "";
          socket.setEncoding("utf8");
          socket.on("data", (chunk) => {
            data += chunk;
            if (!data.includes("\n")) return;
            const request = JSON.parse(data) as {
              action: string;
              requestId: string;
              seconds?: number;
            };
            requests.push(request);
            if (request.requestId === "lost") {
              socket.end();
              return;
            }
            const budgetSeconds = 900 + (request.seconds ?? 0);
            socket.end(
              JSON.stringify({
                ...target,
                protocol: 1,
                requestId: request.requestId,
                action: request.action,
                result: request.action === "status" ? "status" : "accepted",
                replayed: false,
                stopAccepted: request.action === "stop",
                seconds: request.seconds ?? null,
                generation: "previous",
                profile: "/fixture/profile",
                version: "next",
                sourceSha: "c".repeat(40),
                sourceTree: "d".repeat(40),
                stagedHandle: "e".repeat(64),
                initialSeconds: 900,
                budgetSeconds,
                maxSeconds: 1800,
                elapsedSeconds: 91,
                remainingSeconds: budgetSeconds - 91,
                checkpointSeconds: 90,
                checkpointReached: true,
                ...(request.requestId === "mismatch" ? { trialId: "f".repeat(64) } : {}),
              }) + "\n",
            );
          });
        });
        yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(address, resolve);
              }),
          ),
          () => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
        );
        yield* fs.chmod(address, 0o600);
        const run = (...args: string[]) =>
          Command.runWith(installRecoveryCommand, { version: "0.0.0" })([
            "migration",
            ...args,
            "--base-dir",
            home,
            "--json",
          ]);
        const output = TestConsole.logLines.pipe(
          Effect.map((lines) => JSON.parse(String(lines.at(-1))) as unknown),
        );
        const fields = [
          "--environment-id",
          target.environmentId,
          "--transaction-id",
          target.transactionId,
          "--trial-id",
          target.trialId,
          "--request-id",
        ];
        yield* fs.chmod(directory, 0o755);
        expect(yield* Effect.flip(run("status"))).toMatchObject({ reason: "unavailable" });
        yield* fs.chmod(directory, 0o700);
        expect(yield* Effect.flip(run("stop", ...fields, "halt"))).toMatchObject({
          reason: "confirmation",
        });
        for (const seconds of ["0", "1801"]) {
          expect(
            (yield* Effect.exit(run("extend", ...fields, "add", "--seconds", seconds)))._tag,
          ).toBe("Failure");
        }
        expect(requests).toEqual([]);
        yield* Command.runWith(installRecoveryCommand, { version: "0.0.0" })([
          "migration",
          "status",
          "--base-dir",
          home,
        ]);
        expect(yield* output).toMatchObject({
          ...target,
          elapsedSeconds: 91,
          remainingSeconds: 809,
          checkpointReached: true,
          migrationEstimate: null,
        });
        yield* run("extend", ...fields, "add", "--seconds", "900");
        expect(yield* output).toMatchObject({
          ...target,
          budgetSeconds: 1800,
          remainingSeconds: 1709,
        });
        yield* run("stop", ...fields, "halt", "--confirm");
        expect(yield* output).toMatchObject({ ...target, stopAccepted: true });
        expect(requests.slice(1)).toEqual([
          { ...target, protocol: 1, action: "extend", requestId: "add", seconds: 900 },
          { ...target, protocol: 1, action: "stop", requestId: "halt", confirm: true },
        ]);
        for (const id of ["lost", "mismatch"]) {
          expect(yield* Effect.flip(run("extend", ...fields, id, "--seconds", "1"))).toMatchObject({
            reason: "unknown",
          });
        }
        expect(requests).toHaveLength(5);
        expect(yield* fs.readDirectory(home)).toEqual([]);
        const timing = yield* Timing.MigrationTiming.pipe(
          Effect.provide(Timing.layer(home, `${home}/unused.sqlite`)),
        );
        for (const transaction of ["f".repeat(64), target.transactionId]) {
          yield* timing
            .begin({ pendingUpstream: [133], pendingJones: [], previewRepairs: [] })
            .pipe(
              Effect.provideService(HostProcess.Environment, {
                T3CODE_JONES_TRIAL_DESCRIPTOR: `${home}/runtime/jones-updates/transactions/${transaction}/trial-descriptor.json`,
              }),
            );
          yield* run("status");
          expect(yield* output).toMatchObject({
            migrationEstimate:
              transaction !== target.transactionId
                ? null
                : {
                    predictedMs: null,
                    outcome: "planned",
                    actualMs: null,
                    steps: 1,
                    unknownConfidenceSteps: 1,
                  },
          });
        }
      }),
  );
});
