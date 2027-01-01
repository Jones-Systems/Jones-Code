/* oxlint-disable react/no-array-index-key -- Text spans retain their order within an immutable page. */
/* oxlint-disable react/no-unstable-nested-components -- These callbacks return overlays, and are invoked as render functions. */
import { useMessages, msg, plural, part } from "gt-react";
import { useEffectEvent, Fragment, useEffect, useRef, useState } from "react";

import { FileSurfaceLoading, selectRenderedContentOnSelectAll } from "../fileSurfaceChrome";
import { OfficePages, type PaintPage } from "./OfficePages";
import { rasterize } from "./vector-pictures";
import { createWorkerClient } from "./worker-rpc";
import {
  layerFont,
  lineHeight,
  type WordMethods,
  type WordPageSize,
  type WordSpan,
  type WordLink,
} from "./word-protocol";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

type Engine = ReturnType<typeof createWorkerClient<WordMethods>>;

type Opened = {
  pages: readonly WordPageSize[];
  paint: PaintPage;
  engine: Engine;
};

/** The document worker, started before the file's bytes arrive, with the paint calls it serves. */
type Started = { worker: Worker; engine: Engine; paint: PaintPage };

export default function WordDocument(props: {
  /** The prepared file. Absent while the file is still being fetched and prepared, when only the engine starts. */
  bytes: ArrayBuffer | undefined;
  onDetails: (text: string) => void;
  onError: (cause: unknown) => void;
}) {
  const m = useMessages();
  const readMessages = useEffectEvent(() => m);
  const { onError, bytes, onDetails } = props;
  const [opened, setOpened] = useState<Opened>();
  const scroll = useRef<((index: number, y?: number) => void) | null>(null);
  const view = useRef<HTMLDivElement>(null);
  // The latest followed bookmark; one followed before layout reaches its page is retried once layout finishes,
  // unless the reader moves from where they followed it (`top`), even if they later return there.
  const following = useRef<{
    request: number;
    laidOut: boolean;
    pending?: string | undefined;
    top?: number | undefined;
  }>({ request: 0, laidOut: false });
  const started = useRef<Started | undefined>(undefined);
  // The worker starts with the viewer, not with the bytes, so its engine compiles while the file is fetched and
  // prepared. Effects run in declaration order, so the effect that opens the bytes finds it started.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the document worker and its paint requests, and close them when the viewer unmounts.
  useEffect(() => {
    const worker = new Worker(new URL("./document.worker.ts", import.meta.url), { type: "module" });
    const engine = createWorkerClient<WordMethods>(worker);
    const paint = async (
      index: number,
      canvas: HTMLCanvasElement,
      scale: number,
      pixelRatio: number,
      signal: AbortSignal,
      again = false,
    ): Promise<void> => {
      const painted = await engine.call(
        "paint",
        { index, scale, ratio: pixelRatio },
        { key: `paint:${index}`, signal },
      );
      void engine
        .call("build", { index: index + 1 }, { key: "build", signal })
        .catch(() => undefined);
      if (!painted) return;
      const context = canvas.getContext("bitmaprenderer");
      if (!context || signal.aborted) {
        painted.bitmap.close();
        return;
      }
      canvas.width = painted.bitmap.width;
      canvas.height = painted.bitmap.height;
      context.transferFromImageBitmap(painted.bitmap);
      if (again || !painted.vectors.length) return;
      const bitmaps = await Promise.all(painted.vectors.map(rasterize));
      if (signal.aborted) {
        bitmaps.forEach((value) => value.bitmap?.close());
        return;
      }
      await engine.call("vectors", bitmaps, {
        transfer: bitmaps.flatMap((value) => (value.bitmap ? [value.bitmap] : [])),
        signal,
      });
      if (!signal.aborted) await paint(index, canvas, scale, pixelRatio, signal, true);
    };
    started.current = { worker, engine, paint };
    return () => {
      started.current = undefined;
      engine.close();
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Open the prepared bytes in the started worker and lay out the rest of the document, cancelling when the bytes change or the viewer unmounts.
  useEffect(() => {
    const ready = started.current;
    if (!bytes || !ready) return;
    const { worker, engine, paint } = ready;
    const controller = new AbortController();
    // A new document starts with no followed bookmark and no layout.
    const bookmarks = following.current;
    bookmarks.request++;
    bookmarks.laidOut = false;
    bookmarks.pending = undefined;
    // Let file preparation handle its own failures and password prompts. The RPC client retains any earlier worker
    // failure and returns it when the prepared bytes are sent.
    const fail = (error: unknown) => {
      if (!controller.signal.aborted) onError(error);
    };
    worker.addEventListener("error", fail, { signal: controller.signal });
    worker.addEventListener("messageerror", fail, { signal: controller.signal });
    const buffer = bytes.slice(0);
    void engine
      .call("open", { bytes: buffer }, { transfer: [buffer], signal: controller.signal })
      .then(async (first) => {
        if (controller.signal.aborted) return;
        setOpened({ pages: first.pages, paint, engine });
        onDetails(
          first.loading
            ? readMessages()(msg`${{ count: String(first.pages.length) }}+ pages`)
            : readMessages()(
                msg`${plural(
                  { count: first.pages.length },
                  {
                    one: part`${{ count: first.pages.length }} page`,
                    other: part`${{ count: first.pages.length }} pages`,
                  },
                )}`,
              ),
        );
        bookmarks.laidOut = !first.loading;
        if (!first.loading) return;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        while (!controller.signal.aborted) {
          const step = await engine.call("layout", undefined, { signal: controller.signal });
          if (!step.done) continue;
          if (step.pages.length > 1000)
            throw new Error(readMessages()(msg("Preview limited to 1,000 pages.")));
          setOpened({ pages: step.pages, paint, engine });
          onDetails(
            readMessages()(
              msg`${plural(
                { count: step.pages.length },
                {
                  one: part`${{ count: step.pages.length }} page`,
                  other: part`${{ count: step.pages.length }} pages`,
                },
              )}`,
            ),
          );
          bookmarks.laidOut = true;
          const { pending, request } = bookmarks;
          bookmarks.pending = undefined;
          if (pending === undefined) break;
          const target = await engine.call("bookmark", { name: pending });
          if (target && request === bookmarks.request && bookmarks.top === scrollTop(view.current))
            scroll.current?.(target.index, target.y);
          break;
        }
      })
      .catch(fail);
    return () => controller.abort();
  }, [bytes, onDetails, onError]);
  if (!opened) return <FileSurfaceLoading />;
  const follow = (link: WordLink) => {
    if (link.kind === "external") {
      window.open(link.url, "_blank", "noopener,noreferrer");
      return;
    }
    const bookmarks = following.current;
    const request = ++bookmarks.request;
    bookmarks.pending = undefined;
    bookmarks.top = scrollTop(view.current);
    const find = () => opened.engine.call("bookmark", { name: link.bookmark });
    const laidOut = bookmarks.laidOut;
    void find()
      .then(async (found) => {
        if (request !== bookmarks.request) return;
        if (!found && !bookmarks.laidOut) {
          bookmarks.pending = link.bookmark;
          return;
        }
        // Layout finished while this lookup waited, so the destination may be laid out now.
        const target = found ?? (laidOut ? undefined : await find());
        if (target && request === bookmarks.request && bookmarks.top === scrollTop(view.current))
          scroll.current?.(target.index, target.y);
      })
      .catch(onError);
  };
  // Scroll events reach this capture listener from the pages scroller, including native scrollbar drags.
  const cancelFollowingOnMove = () => {
    const bookmarks = following.current;
    if (scrollTop(view.current) === bookmarks.top) return;
    bookmarks.request++;
    bookmarks.pending = undefined;
  };
  return (
    <div
      ref={view}
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col outline-none"
      onKeyDown={selectRenderedContentOnSelectAll}
      onScrollCapture={cancelFollowingOnMove}
    >
      <OfficePages
        pages={opened.pages}
        paint={opened.paint}
        kind="page"
        scrollRef={scroll}
        onError={onError}
        overlay={(index) => (
          <WordTextLayer
            engine={opened.engine}
            index={index}
            page={opened.pages[index]}
            follow={follow}
          />
        )}
      />
    </div>
  );
}

const scrollTop = (view: HTMLElement | null) =>
  view?.querySelector("[data-office-pages]")?.scrollTop;

function WordTextLayer(props: {
  engine: Opened["engine"];
  index: number;
  page: WordPageSize | undefined;
  follow: (link: WordLink) => void;
}) {
  const { engine, index, page, follow } = props;
  const [spans, setSpans] = useState<readonly WordSpan[]>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Request selectable text from the document worker and cancel the request when its page leaves the viewport.
  useEffect(() => {
    if (!page) return;
    const controller = new AbortController();
    void engine
      .call("text", { index: index }, { signal: controller.signal })
      .then(setSpans)
      .catch(() => undefined);
    return () => controller.abort();
  }, [engine, index, page]);
  return (
    <div
      className="absolute inset-0 select-text overflow-hidden whitespace-pre text-transparent selection:bg-primary/30 selection:text-transparent"
      style={{ containerType: "inline-size", fontFamily: layerFont, fontSize: 0, lineHeight }}
    >
      {spans.map((span, index) => {
        const text = (
          <span
            dir={span.dir}
            role={span.link ? "link" : undefined}
            tabIndex={span.link ? 0 : undefined}
            aria-label={span.title}
            className="absolute origin-top-left"
            style={{
              left: `${span.left * 100}%`,
              top: `${span.top * 100}%`,
              fontSize: `${span.size * 100}cqw`,
              transform: span.transform,
              cursor: span.link ? "pointer" : "text",
            }}
            onClick={(event) => {
              if (
                span.link &&
                event.button === 0 &&
                (event.currentTarget.ownerDocument.getSelection()?.isCollapsed ?? true)
              )
                follow(span.link);
            }}
            onKeyDown={(event) => {
              if (span.link && event.key === "Enter") {
                event.preventDefault();
                follow(span.link);
              }
            }}
          >
            {span.text}
          </span>
        );
        return (
          <Fragment key={index}>
            {span.title ? <SharedTooltipTrigger render={text} label={span.title} /> : text}
            {span.after === "br" ? <br /> : span.after === "tab" ? "\t" : null}
          </Fragment>
        );
      })}
    </div>
  );
}
