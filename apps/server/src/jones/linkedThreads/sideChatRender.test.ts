import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { createAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { makeSideChatRenderReader } from "./sideChatRender.ts";

it.effect("recovers a local published page only for its side chat's parent and exact item", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const read = yield* makeSideChatRenderReader;
    const parent = ThreadId.make("parent");
    const other = ThreadId.make("other");
    const side = {
      id: ThreadId.make("side"),
      lineage: {
        rootThreadId: parent,
        parentThreadId: parent,
        relationshipToParent: "fork",
        sideChat: true,
      },
      deletedAt: null,
    } as const;
    const itemId = TurnItemId.make("diagram");
    const id = createAttachmentId(side.id, "html")!;
    const snapshot = path.join(config.attachmentsDir, `${id}.html`);
    const html = "<html><svg><text>Client → Server</text></svg></html>";
    yield* fs.writeFileString(snapshot, html);
    const now = DateTime.makeUnsafe(0);
    const page = (attachmentId: string): OrchestrationV2ProjectedTurnItem => ({
      sourceItemId: itemId,
      sourceThreadId: side.id,
      visibility: "local",
      position: 0,
      item: {
        type: "dynamic_tool",
        id: itemId,
        threadId: side.id,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: "Architecture",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        toolName: "mcp__t3-code__html_render",
        input: { path: "no-longer-available.html" },
        output: [
          {
            type: "text",
            text: JSON.stringify({
              htmlRender: { attachmentId, title: "Architecture", height: 300 },
            }),
          },
        ],
      },
    });
    const row = page(id);
    expect(yield* read(parent, side, itemId, row)).toBe(html);
    expect(yield* read(other, side, itemId, row)).toBeUndefined();
    expect(yield* read(parent, { ...side, deletedAt: now }, itemId, row)).toBeUndefined();
    expect(yield* read(parent, side, TurnItemId.make("different"), row)).toBeUndefined();
    expect(yield* read(parent, side, itemId, { ...row, visibility: "inherited" })).toBeUndefined();
    const unrelatedId = createAttachmentId(other, "html")!;
    yield* fs.writeFileString(path.join(config.attachmentsDir, `${unrelatedId}.html`), html);
    expect(yield* read(parent, side, itemId, page(unrelatedId))).toBeUndefined();
    yield* fs.writeFileString(snapshot, "x".repeat(2 * 1024 * 1024 + 1));
    expect(yield* read(parent, side, itemId, row)).toBeUndefined();
    yield* fs.remove(snapshot);
    expect(yield* read(parent, side, itemId, row)).toBeUndefined();
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "side-chat-render-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
