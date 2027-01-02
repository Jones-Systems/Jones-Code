import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { ComposerAttachmentMediaRow } from "../../components/chat/ComposerAttachmentStrip";
import { DraftId, type ComposerImageAttachment } from "../../composerDraftStore";
import { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";

const environmentId = EnvironmentId.make("environment");

async function picture(pictureNumber: number, color: string): Promise<ComposerImageAttachment> {
  const canvas = new OffscreenCanvas(64, 64);
  const context = canvas.getContext("2d")!;
  context.fillStyle = color;
  context.fillRect(0, 0, 64, 64);
  const name = `picture-${pictureNumber}.png`;
  const file = new File([await canvas.convertToBlob()], name, { type: "image/png" });
  return {
    type: "image",
    id: `picture-${pictureNumber}`,
    name,
    mimeType: "image/png",
    sizeBytes: file.size,
    previewUrl: URL.createObjectURL(file),
    file,
    pictureNumber,
  };
}

const overlaps = (a: DOMRect, b: DOMRect) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

it.each([
  { layout: "desktop", width: 1280, height: 800 },
  { layout: "phone", width: 390, height: 844 },
])("keeps every control clear of the numbers on a $layout", async ({ width, height }) => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, height);
  const images = [await picture(1, "#fff"), await picture(3, "#000"), await picture(12, "#888")];
  const uploading = {
    status: "uploading",
    environmentId,
    progress: 0.4,
  } as const;
  const failed = { status: "failed", environmentId, reason: "Offline" } as const;
  useAttachmentUploadStore.setState({
    uploadsByImageId: { "picture-3": uploading, "picture-12": failed },
  } as never);
  await using _cleanup = {
    [Symbol.asyncDispose]: async () => {
      useAttachmentUploadStore.setState({ uploadsByImageId: {} });
      for (const { previewUrl } of images) URL.revokeObjectURL(previewUrl);
      await page.viewport(viewport.width, viewport.height);
    },
  };
  const onExpandImage = vi.fn();
  await using screen = await render(
    <ComposerAttachmentMediaRow
      images={images}
      expandedImages={images}
      preparingImages={[]}
      videos={[]}
      pendingSnapShotAnimations={[]}
      pendingSnapShotIds={[]}
      uncommittedSnapShotIds={[]}
      nonPersistedImageIds={[]}
      snapShotAnimations={false}
      supportsAttachmentUploads
      maxFileAttachmentBytes={null}
      environmentId={environmentId}
      attachmentDraftTarget={DraftId.make("draft")}
      canOperateThread
      onCopySnapshot={async () => {}}
      onSaveImageEdit={async () => null}
      onExpandImage={onExpandImage}
      onFileOpen={() => {}}
      onRemoveImage={() => {}}
      onRemoveFile={() => {}}
    />,
  );
  for (const { name, pictureNumber } of images) {
    const badge = screen.getByRole("img", { name: `Picture ${pictureNumber}`, exact: true });
    await expect.element(badge).toBeVisible();
    const box = badge.element().getBoundingClientRect();
    const preview = screen.getByRole("button", { name: `Preview ${name}` }).element();
    const tile = preview.getBoundingClientRect();
    expect(tile.right - box.right).toBeLessThanOrEqual(8);
    expect(tile.bottom - box.bottom).toBeLessThanOrEqual(8);
    const remove = screen.getByRole("button", { name: `Remove ${name}` }).element();
    expect(overlaps(box, remove.getBoundingClientRect())).toBe(false);
    // A tap on the number opens the picture under it.
    expect(
      document
        .elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
        ?.closest("button"),
    ).toBe(preview);
  }
  const badgeBox = (number: number) =>
    screen.getByRole("img", { name: `Picture ${number}`, exact: true }).element();
  const retry = screen.getByRole("button", { name: "Retry upload for picture-12.png" }).element();
  expect(overlaps(badgeBox(12).getBoundingClientRect(), retry.getBoundingClientRect())).toBe(false);
  const progress = document.createRange();
  const progressText = screen.getByText("40%");
  await expect.element(progressText, { timeout: 5_000 }).toBeVisible();
  progress.selectNodeContents(progressText.element());
  expect(overlaps(badgeBox(3).getBoundingClientRect(), progress.getBoundingClientRect())).toBe(
    false,
  );
});
