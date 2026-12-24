import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { resolveAttachmentRelativePath } from "../../attachmentPaths.ts";
import {
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";

// Read only an explicitly selected, published page. In particular, never follow a
// path in tool input. It may have changed or no longer exist.
const maxSnapshotBytes = 2 * 1024 * 1024;

export const makeSideChatRenderReader = Effect.gen(function* () {
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  return Effect.fn("LinkedThreads.readSideChatRender")(function* (
    callerId: ThreadId | undefined,
    side: Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "deletedAt">,
    itemId: TurnItemId,
    row: OrchestrationV2ProjectedTurnItem | undefined,
  ) {
    if (
      !config ||
      !fs ||
      callerId === undefined ||
      side.deletedAt !== null ||
      side.lineage.sideChat !== true ||
      side.lineage.parentThreadId !== callerId ||
      row?.visibility !== "local" ||
      row.sourceThreadId !== side.id ||
      row.sourceItemId !== itemId ||
      row.item.type !== "dynamic_tool" ||
      row.item.status !== "completed"
    )
      return undefined;
    const id = htmlRenderFromToolItem(row.item)?.attachmentId;
    const segment = toSafeThreadAttachmentSegment(side.id);
    if (!id?.endsWith("-html") || !segment || parseThreadSegmentFromAttachmentId(id) !== segment)
      return undefined;
    return yield* Effect.gen(function* () {
      const attachmentsDir = yield* fs.realPath(config.attachmentsDir);
      const path = resolveAttachmentRelativePath({ attachmentsDir, relativePath: `${id}.html` });
      if (path === null || (yield* fs.realPath(path)) !== path) return undefined;
      const file = yield* fs.open(path);
      const info = yield* file.stat;
      if (info.type !== "File" || info.size > BigInt(maxSnapshotBytes)) return undefined;
      const bytes = yield* file.readAlloc(Number(info.size));
      return Option.isSome(bytes) && bytes.value.length === Number(info.size)
        ? new TextDecoder().decode(bytes.value)
        : undefined;
    }).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => undefined),
    );
  });
});
