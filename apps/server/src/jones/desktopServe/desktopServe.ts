import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  ensureTailscaleServe,
  queryServeRoot,
  readTailscaleStatus,
  releaseServeRoot,
  type ServeRootState,
} from "@t3tools/tailscale";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/**
 * Root targets this desktop session may hold on `servePort`: one once committed, or the previous
 * and the next while an update is in flight. The receipt is signed before the Serve CLI runs, so a
 * crash or failed write after the CLI still leaves proof for whichever target the route now has.
 */
const Receipt = Schema.Struct({
  host: Schema.String,
  servePort: Schema.Int,
  targets: Schema.Array(Schema.String),
  signature: Schema.String,
});
type Receipt = typeof Receipt.Type;
type Owned = Omit<Receipt, "host" | "signature">;
const ReceiptJson = Schema.fromJsonString(Receipt);
const decodeReceipt = Schema.decodeUnknownOption(ReceiptJson);
const encodeReceipt = Schema.encodeEffect(ReceiptJson);
const utf8 = (value: string) => new TextEncoder().encode(value);
const sameTargets = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((target, index) => target === right[index]);

type Settled = {
  readonly result: "current" | "unverified";
  readonly targets: ReadonlyArray<string>;
};
/** A write may replace `from`, the owned target the root has now, or fill an empty port. */
type Step = Settled | { readonly write: true; readonly from?: string };

/**
 * Only an empty port or a sole root on a target we own permits a write. A root we do not own
 * means ours is gone, so the receipt drops everything and can never authorize a later write to a
 * route that reuses an old target. A shared port is never written; our root there stays owned so
 * release can still remove it.
 */
const decide = (state: ServeRootState, owned: ReadonlyArray<string>, target: string): Step => {
  switch (state._tag) {
    case "unknown":
      return { result: "unverified", targets: owned };
    case "absent":
      return { write: true };
    case "sole":
      if (state.target === target) {
        return { result: "current", targets: owned.includes(target) ? [target] : [] };
      }
      return owned.includes(state.target)
        ? { write: true, from: state.target }
        : { result: "unverified", targets: [] };
    case "shared":
      if (state.rootTarget === undefined || !owned.includes(state.rootTarget)) {
        return { result: "unverified", targets: [] };
      }
      return state.rootTarget === target
        ? { result: "current", targets: [target] }
        : { result: "unverified", targets: owned };
  }
};

const makeReceipts = Effect.fn("desktopServe.receipts")(function* (input: {
  readonly stateDir: string;
  readonly bootstrapSecret: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, utf8(input.bootstrapSecret)).pipe(Effect.orDie);
  const receiptPath = path.join(input.stateDir, "desktop-serve.json");
  const sign = (host: string, owned: Owned) =>
    mac
      .sign(
        key,
        utf8(JSON.stringify(["t3-desktop-serve/v2", host, owned.servePort, owned.targets])),
      )
      .pipe(Effect.map(Hex.encode), Effect.orDie);

  const exists = fs.exists(receiptPath).pipe(Effect.orElseSucceed(() => false));
  /** The signed receipt for `host`; unreadable, foreign or unsigned receipts prove nothing. */
  const read = Effect.fnUntraced(function* (host: string) {
    const raw = yield* fs.readFileString(receiptPath).pipe(Effect.option);
    const receipt = Option.flatMap(raw, decodeReceipt);
    if (Option.isNone(receipt) || receipt.value.host !== host) return undefined;
    const signature = yield* sign(host, receipt.value);
    return Mac.timingSafeEqual(utf8(signature), utf8(receipt.value.signature))
      ? ({ servePort: receipt.value.servePort, targets: receipt.value.targets } satisfies Owned)
      : undefined;
  });
  const write = Effect.fnUntraced(function* (host: string, owned: Owned) {
    if (owned.targets.length === 0) {
      yield* fs.remove(receiptPath, { force: true });
      return;
    }
    yield* writeFileStringAtomically({
      filePath: receiptPath,
      contents: yield* encodeReceipt({ host, ...owned, signature: yield* sign(host, owned) }),
      mode: 0o600,
    });
  });
  return { exists, read, write };
});

const currentHost = readTailscaleStatus.pipe(
  Effect.map((status) => status.magicDnsName?.toLowerCase()),
);

/** The desktop keeps its bootstrap secret across backend restarts within the same app session. */
export const makeDesktopServe = Effect.fn("desktopServe.make")(function* (input: {
  readonly stateDir: string;
  readonly bootstrapSecret: string;
  readonly localPort: number;
  readonly localHost: string;
  readonly servePort: number;
}) {
  const receipts = yield* makeReceipts(input);
  const target = `http://${input.localHost}:${input.localPort}`;
  const { servePort } = input;

  const reconcile = Effect.gen(function* () {
    const host = yield* currentHost;
    if (host === undefined) return "unverified" as const;
    const stored = yield* receipts.read(host);
    let owned = stored?.servePort === servePort ? stored.targets : [];
    const observe = queryServeRoot({ servePort, expectedHost: host });
    const settle = Effect.fnUntraced(function* (step: Settled) {
      if (!sameTargets(step.targets, owned)) {
        yield* receipts.write(host, { servePort, targets: step.targets });
        owned = step.targets;
      }
      return step.result;
    });

    const before = decide(yield* observe, owned, target);
    if (!("write" in before)) return yield* settle(before);
    // Sign the intended target before the CLI runs; the root it replaces stays owned until then.
    const pending = before.from === undefined ? [target] : [before.from, target];
    yield* receipts.write(host, { servePort, targets: pending });
    owned = pending;
    // The CLI takes no compare-and-swap precondition, so a writer between this read and its write
    // can still be overwritten. Re-reading after the receipt write narrows that window.
    const recheck = decide(yield* observe, owned, target);
    if (!("write" in recheck)) return yield* settle(recheck);
    const written = yield* Effect.result(ensureTailscaleServe(input));
    // Settle from what the route now holds, even when the CLI reported a failure.
    const after = decide(yield* observe, owned, target);
    const result = yield* settle(
      "write" in after
        ? { result: "unverified", targets: after.from === undefined ? [] : [after.from] }
        : after,
    );
    if (written._tag === "Failure") return yield* written.failure;
    return result === "current" ? ("configured" as const) : result;
  });

  // Removes only this backend's root, so a stale finalizer cannot disable its replacement.
  const release = Effect.gen(function* () {
    const host = yield* currentHost;
    if (host === undefined) return;
    const stored = yield* receipts.read(host);
    if (stored?.servePort !== servePort || !stored.targets.includes(target)) return;
    const outcome = yield* releaseServeRoot({ servePort, expectedHost: host, targets: [target] });
    if (outcome === "unknown") return;
    yield* receipts.write(host, {
      servePort,
      targets: stored.targets.filter((owned) => owned !== target),
    });
  });

  return { reconcile, release };
});

/**
 * With Serve off, removes any root this desktop session still owns, such as one a previous
 * backend could not remove on exit. The receipt stays until its root is confirmed gone.
 */
export const releaseDisabledDesktopServe = Effect.fn("desktopServe.releaseDisabled")(
  function* (input: { readonly stateDir: string; readonly bootstrapSecret: string }) {
    const receipts = yield* makeReceipts(input);
    if (!(yield* receipts.exists)) return;
    const host = yield* currentHost;
    if (host === undefined) return;
    const stored = yield* receipts.read(host);
    if (stored === undefined) return;
    const outcome = yield* releaseServeRoot({ ...stored, expectedHost: host });
    if (outcome === "unknown") return;
    yield* receipts.write(host, { servePort: stored.servePort, targets: [] });
    if (outcome === "removed") {
      yield* Effect.logInfo("Tailscale Serve disabled", { servePort: stored.servePort });
    }
  },
);

export const superviseDesktopServe = Effect.fn("desktopServe.supervise")(function* (
  input: Parameters<typeof makeDesktopServe>[0],
) {
  const { reconcile, release } = yield* makeDesktopServe(input);
  const repair = reconcile.pipe(
    Effect.tap((result) =>
      result === "configured"
        ? Effect.logInfo("Tailscale Serve configured", {
            localPort: input.localPort,
            servePort: input.servePort,
          })
        : Effect.void,
    ),
    Effect.catch((cause) => Effect.logWarning("Failed to configure Tailscale Serve", { cause })),
  );
  yield* Effect.acquireRelease(
    repair.pipe(
      Effect.tap((result) =>
        result === "unverified"
          ? Effect.logWarning(
              "Tailscale Serve mapping left alone because ownership could not be verified",
              { servePort: input.servePort },
            )
          : Effect.void,
      ),
    ),
    () =>
      release.pipe(
        Effect.catch((cause) => Effect.logWarning("Failed to disable Tailscale Serve", { cause })),
      ),
  );
  yield* Effect.forkScoped(Effect.sleep("30 seconds").pipe(Effect.andThen(repair), Effect.forever));
});
