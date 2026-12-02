// Adapted from opencode (MIT). Copyright (c) 2025 opencode. See LICENSE.opencode.
import { createYrsSession } from "@betteroffice/docx/yrs";
import {
  createWordOpenTrace,
  wordOpenTraceWorkerName,
} from "../../../jones/filePreview/wordOpenTrace";
import type { openWordDocument } from "./word-document";
import type { WordMethods } from "./word-protocol";
import { serveWorker, Transfer } from "./worker-rpc";

// One worker holds one open Word document. The window terminates the worker when the document closes, which is the only
// way the engine's memory is given back.

// The engine's session needs no document, so it starts as the worker boots. The window starts the worker before the
// file is fetched and prepared, and the engine's WebAssembly compiles meanwhile, not after the bytes arrive. A failure
// reaches the caller of `open`, which awaits the same session; this keeps it from also surfacing unhandled.
// A worker the integration fixture names traces from boot, so its session phases mark the compile, not the wait for it.
const bootTrace = createWordOpenTrace(self.name === wordOpenTraceWorkerName);

bootTrace?.("session-start");

const session = createYrsSession().then((started) => {
  bootTrace?.("session-ready");

  return started;
});

session.catch(() => undefined);

// The layout, painting and font code loads while the session compiles, not before it starts.
const wordDocument = import("./word-document");

wordDocument.catch(() => undefined);

/** The document this worker opened, once it has. */
const opened: { value: Awaited<ReturnType<typeof openWordDocument>> | undefined } = {
  value: undefined,
};

serveWorker<WordMethods>({
  open: async (input) => {
    const trace = bootTrace ?? createWordOpenTrace(input.traceOpen === true);
    trace?.("open-received");
    if (opened.value) throw new Error("The worker already holds a document");

    // SAFETY: a worker's global scope is a FontFaceSource, whose `fonts` is a FontFaceSet (CSS Font Loading, exposed to
    // workers). The window's types declare it on documents only. Without one, the canvas keeps the system's fonts.
    const fonts = "fonts" in self ? (self.fonts as FontFaceSet) : undefined;
    const { openWordDocument, pageSize } = await wordDocument;
    const loaded = await openWordDocument(new Uint8Array(input.bytes), fonts, trace, session);

    opened.value = loaded;

    return { pages: loaded.pages().map(pageSize), loading: loaded.loading() };
  },
  layout: () => required().step(),
  paint: async (input, signal) => {
    const painted = await required().paint(input.index, input.scale, input.ratio, signal);

    return painted ? new Transfer(painted, [painted.bitmap]) : undefined;
  },
  vectors: (input) => {
    required().vectors(input);

    return undefined;
  },
  build: (input) => {
    required().built(input.index);

    return undefined;
  },
  text: (input) => required().text(input.index),
  bookmark: (input) => required().target(input.name),
});

function required() {
  if (!opened.value) throw new Error("The worker holds no document");

  return opened.value;
}
