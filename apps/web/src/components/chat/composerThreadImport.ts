import {
  beginAttachmentAddition,
  endAttachmentAddition,
} from "@t3tools/client-runtime/state/attachments";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";

// A Jones thread reference is a context chip, not a transcript file. Only actual
// files imported with a message reserve space, even while their editor is unmounted.
const pendingImports = new Map<string, number>();
export const pendingComposerImports: ReadonlyMap<string, number> = pendingImports;

export function reserveComposerAttachmentImport(targetKey: string, reservedCount: number) {
  if (reservedCount >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) return null;
  pendingImports.set(targetKey, (pendingImports.get(targetKey) ?? 0) + 1);
  const addition = beginAttachmentAddition();
  let reserved = true;
  const release = () => {
    if (!reserved) return;
    reserved = false;
    const remaining = (pendingImports.get(targetKey) ?? 0) - 1;
    if (remaining > 0) pendingImports.set(targetKey, remaining);
    else pendingImports.delete(targetKey);
  };
  return {
    addition,
    release,
    finish() {
      endAttachmentAddition(addition);
      release();
    },
  };
}
