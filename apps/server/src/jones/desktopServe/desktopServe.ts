import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  ensureTailscaleServe,
  queryServeMapping,
  readTailscaleStatus,
  releaseServeMapping,
} from "@t3tools/tailscale";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const Receipt = Schema.Struct({
  host: Schema.String,
  servePort: Schema.Int,
  target: Schema.String,
  signature: Schema.String,
});
type Receipt = typeof Receipt.Type;
const ReceiptJson = Schema.fromJsonString(Receipt);
const decodeReceipt = Schema.decodeUnknownOption(ReceiptJson);
const encodeReceipt = Schema.encodeEffect(ReceiptJson);
const utf8 = (value: string) => new TextEncoder().encode(value);

/** The desktop keeps its bootstrap secret across backend restarts within the same app session. */
export const makeDesktopServe = Effect.fn("desktopServe.make")(function* (input: {
  readonly stateDir: string;
  readonly bootstrapSecret: string;
  readonly localPort: number;
  readonly localHost: string;
  readonly servePort: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, utf8(input.bootstrapSecret)).pipe(Effect.orDie);
  const receiptPath = path.join(input.stateDir, "desktop-serve.json");
  const target = `http://${input.localHost}:${input.localPort}`;
  const sign = ({ host, servePort, target }: Omit<Receipt, "signature">) =>
    mac
      .sign(key, utf8(JSON.stringify(["t3-desktop-serve/v1", host, servePort, target])))
      .pipe(Effect.map(Hex.encode), Effect.orDie);

  const readReceipt = Effect.fnUntraced(function* (host: string) {
    const raw = yield* fs.readFileString(receiptPath).pipe(Effect.option);
    const receipt = Option.flatMap(raw, decodeReceipt);
    if (Option.isNone(receipt)) return undefined;
    const value = receipt.value;
    if (value.host !== host || value.servePort !== input.servePort) return undefined;
    const signature = yield* sign(value);
    return Mac.timingSafeEqual(utf8(signature), utf8(value.signature)) ? value : undefined;
  });

  const reconcile = Effect.gen(function* () {
    const status = yield* readTailscaleStatus;
    const host = status.magicDnsName?.toLowerCase();
    if (host === undefined) return "unverified" as const;
    const previous = yield* readReceipt(host);
    const mapping = {
      servePort: input.servePort,
      expectedHost: host,
      expectedTarget: previous?.target ?? target,
    };
    const state = yield* queryServeMapping(mapping);
    if (state._tag === "exact" && mapping.expectedTarget === target) return "current" as const;
    if (state._tag === "conflicting" && state.observedTarget === target) return "current" as const;
    if (state._tag !== "absent" && state._tag !== "exact") return "unverified" as const;

    // Only an empty slot or a fresh match for the signed previous mapping permits a write.
    // The Tailscale CLI cannot make this read/modify/write atomic.
    yield* ensureTailscaleServe(input);
    const updated = yield* queryServeMapping({ ...mapping, expectedTarget: target });
    if (updated._tag !== "exact") return "unverified" as const;
    const receipt = { host, servePort: input.servePort, target };
    const signature = yield* sign(receipt);
    yield* writeFileStringAtomically({
      filePath: receiptPath,
      contents: yield* encodeReceipt({ ...receipt, signature }),
      mode: 0o600,
    });
    return "configured" as const;
  });

  const release = Effect.gen(function* () {
    const status = yield* readTailscaleStatus;
    const host = status.magicDnsName?.toLowerCase();
    if (host === undefined) return;
    const receipt = yield* readReceipt(host);
    if (receipt?.target !== target) return;
    const outcome = yield* releaseServeMapping({
      servePort: receipt.servePort,
      expectedHost: host,
      expectedTarget: target,
      created: true,
    });
    if (outcome !== "unknown") yield* fs.remove(receiptPath, { force: true });
  });

  return { reconcile, release };
});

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
