// oxlint-disable effecttsgo/node-builtin-import -- Exercise the server's real file handles and staged copies.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { PreviewSavedDownload } from "@t3tools/contracts/jones/previewDownloads";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { saveDownloadToThread } from "./saveDownload.ts";

const decodeLegacy = Schema.decodeSync(PreviewSavedDownload.mapFields(Struct.omit(["sha256"])));
const decodeSaved = Schema.decodeSync(PreviewSavedDownload);
const encodeSaved = Schema.encodeSync(PreviewSavedDownload);

async function fixture(bytes: Buffer) {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "preview-download-"));
  onTestFinished(() => NodeFSP.rm(root, { recursive: true, force: true }));
  const downloadsRoot = NodePath.join(root, "downloads");
  const tabDir = NodePath.join(downloadsRoot, "tab");
  const attachmentsDir = NodePath.join(root, "attachments");
  const path = NodePath.join(tabDir, "file");
  await NodeFSP.mkdir(tabDir, { recursive: true });
  await NodeFSP.writeFile(path, bytes);
  const save = () =>
    saveDownloadToThread({
      attachmentsDir,
      downloadsRoot,
      tabDir,
      threadId: "thread",
      download: {
        id: "0b9f6c1e-3c1d-4f7a-9d2e-5a6b7c8d9e0f",
        fileName: "file.bin",
        path,
        sizeBytes: bytes.length,
      },
    });
  return { save, path, attachmentsDir };
}

it("hashes all chunks of a binary download and returns the same digest on repeat saves", async () => {
  const bytes = Buffer.alloc(150_000, 0xab);
  const { save } = await fixture(bytes);
  const saved = await save();
  expect(saved.sha256).toBe("1bb4b5de47e4d598cc56390df6995ab4c40f228139f21cd0f52afac4b56cb280");
  expect(await Promise.all([save(), save()])).toEqual([saved, saved]);
  expect((await NodeFSP.readFile(saved.path)).equals(bytes)).toBe(true);
});

it("hashes an empty download and stays compatible with results without a digest", async () => {
  const { save } = await fixture(Buffer.alloc(0));
  const saved = await save();
  expect(saved.sha256).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  const oldResult = decodeLegacy(saved);
  expect(decodeSaved(oldResult)).toEqual(oldResult);
  expect(encodeSaved(saved)).toEqual(saved);
});

it("rejects a download cut short during copying and keeps the previous attachment", async () => {
  const { save, path, attachmentsDir } = await fixture(Buffer.from("abc"));
  const saved = await save();
  const handle = await NodeFSP.open(path);
  try {
    const prefix = handle.createReadStream({ end: 0, autoClose: false });
    const spy = vi
      .spyOn(Object.getPrototypeOf(handle), "createReadStream")
      .mockReturnValueOnce(prefix);
    try {
      await expect(save()).rejects.toMatchObject({
        message: expect.stringContaining("changed while"),
      });
    } finally {
      spy.mockRestore();
    }
  } finally {
    await handle.close();
  }
  expect(await NodeFSP.readdir(attachmentsDir)).toEqual([NodePath.basename(saved.path)]);
  expect(await NodeFSP.readFile(saved.path, "utf8")).toBe("abc");
});
