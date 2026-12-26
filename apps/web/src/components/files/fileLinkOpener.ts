import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createContext } from "react";

import { openFileLinkInPanel } from "../../jones/remoteFileLinks/openFileLinkInPanel";

type FileLinkOpener = (
  threadRef: ScopedThreadRef,
  relativePath: string,
  line: number | undefined,
) => void;

/** The side panel, unless the surface hosts the file dialog: a link elsewhere would open nothing. */
export const FileLinkOpenerContext = createContext<FileLinkOpener>(openFileLinkInPanel);
