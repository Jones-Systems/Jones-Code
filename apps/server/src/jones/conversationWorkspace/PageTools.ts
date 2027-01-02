import type { PreviewAutomationActInput } from "@t3tools/contracts/previewAutomation";

import * as McpToolAccess from "../../mcp/McpToolAccess.ts";

/**
 * A browser tool that changes only a page or its tab. Recordings and saved downloads go to the
 * thread's attachments, never to its working folder, so a conversation needs no checkout for it.
 */
export const actsOnPage = <P, A, E, R>(
  handle: Parameters<typeof McpToolAccess.actsAsCaller<P, A, E, R>>[0],
) => McpToolAccess.actsAsCaller(handle, { allowUnattachedConversation: true });

/**
 * `preview_act`. Its upload is the one page action that reads files from this computer, so that
 * still needs the checkout. An upload of `[]` only closes the page's file picker.
 */
export const actsOnPageExceptUpload = <P extends PreviewAutomationActInput, A, E, R>(
  handle: Parameters<typeof McpToolAccess.actsAsCaller<P, A, E, R>>[0],
) =>
  McpToolAccess.actsAsCaller(handle, {
    allowUnattachedConversation: ({ action, paths = [] }) =>
      action !== "upload" || paths.length === 0,
  });
