import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  ManifestValidationError,
  computeBufferSha256,
  computeFileSha256,
  computeManifestDigest,
  formatDeltaPercent,
  validateManifest,
} from "./manifest.mjs";

/**
 * html_render rejects viewport-height units because its frame grows to fit the
 * page. The first pattern is the numeric form it checks, the second also
 * catches a bare unit such as `svh` in a variable or a calc().
 */
export const NUMERIC_VIEWPORT_HEIGHT_UNIT_REGEX =
  /\b\d+(?:\.\d+)?(?:[sld]?vh|[sld]?vb|[sld]?vmax)\b/i;
export const FORBIDDEN_VIEWPORT_HEIGHT_UNIT_REGEX =
  /(?<![a-z0-9_-])\d*(?:\.\d+)?(?:[sld]?vh|[sld]?vb|[sld]?vmax)(?![a-z0-9_-])/i;

export const MAX_COMPARE_HTML_BYTES = 20 * 1024 * 1024;
const DATA_URI_PREFIX = "data:image/png;base64,";
const VIDEO_DATA_URI_PREFIX = "data:video/mp4;base64,";
const DATA_URI_PATTERN = /data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;
const SHELL_HEADROOM_BYTES = 256 * 1024;

export function assertNoViewportHeightUnits(html) {
  const text = String(html).replace(DATA_URI_PATTERN, "data:stripped");
  for (const pattern of [
    NUMERIC_VIEWPORT_HEIGHT_UNIT_REGEX,
    FORBIDDEN_VIEWPORT_HEIGHT_UNIT_REGEX,
  ]) {
    const match = pattern.exec(text);
    if (match !== null) {
      throw new Error(
        `The comparison page uses a viewport height unit (${match[0]}). Use fixed pixel or percentage sizes instead.`,
      );
    }
  }
}

function neutralizeViewportUnits(text) {
  const pattern = new RegExp(FORBIDDEN_VIEWPORT_HEIGHT_UNIT_REGEX.source, "gi");
  return text.replace(pattern, (match) => match.replace(/[a-z]/gi, "$&​"));
}

function mapStrings(value) {
  if (typeof value === "string") return neutralizeViewportUnits(value);
  if (Array.isArray(value)) return value.map(mapStrings);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, mapStrings(entry)]),
    );
  }
  return value;
}

function safeJson(value) {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll(" ", "\\u2028")
    .replaceAll(" ", "\\u2029");
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function dataUriBytes(byteLength) {
  return DATA_URI_PREFIX.length + Math.ceil(byteLength / 3) * 4;
}

function videoDataUriBytes(byteLength) {
  return VIDEO_DATA_URI_PREFIX.length + Math.ceil(byteLength / 3) * 4;
}

function formatSize(bytes) {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
    : `${Math.max(1, Math.round(bytes / 1024))} KiB`;
}

function resolveInsideBundle(bundleDir, relativePath) {
  const root = NodePath.resolve(bundleDir);
  const target = NodePath.resolve(root, relativePath);
  if (target !== root && !target.startsWith(root + NodePath.sep)) {
    throw new Error(`The asset path ${relativePath} escapes the bundle directory.`);
  }
  return target;
}

async function loadAsset(bundleDir, asset) {
  const bytes = await NodeFSP.readFile(resolveInsideBundle(bundleDir, asset.relativePath));
  const sha256 = computeBufferSha256(bytes);
  if (sha256 !== asset.sha256) {
    throw new Error(
      `${asset.relativePath} does not match its manifest SHA-256 (${sha256} vs ${asset.sha256}).`,
    );
  }
  return bytes;
}

function selectImages(frames, mode) {
  const picks = [];
  for (const frame of frames) {
    if (mode === "frames") {
      picks.push(frame.before, frame.after, frame.diff);
    } else if (frame.sheet) {
      picks.push(frame.sheet);
    }
  }
  return picks.filter(Boolean);
}

function estimateBytes(assets) {
  const unique = new Map(assets.map((asset) => [asset.sha256, asset]));
  let total = 0;
  for (const asset of unique.values()) total += dataUriBytes(asset.bytes);
  return total;
}

const PAGE_STYLE = `
:root{color-scheme:light dark}
body{margin:0}
.pv{display:flex;flex-direction:column;gap:12px;font-family:var(--font-sans,system-ui,sans-serif);font-size:13px;line-height:1.45;color:var(--foreground,CanvasText)}
.pv *{box-sizing:border-box}
.pv-muted{color:var(--muted-foreground,GrayText)}
.pv-mono{font-family:var(--font-mono,ui-monospace,monospace)}
.pv-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between}
.pv-group{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.pv-chip{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border:1px solid var(--border,rgba(127,127,127,.35));border-radius:999px;font-size:12px;white-space:nowrap}
.pv-pill,.pv-btn{font:inherit;color:inherit;background:transparent;border:1px solid var(--border,rgba(127,127,127,.35));border-radius:8px;padding:4px 10px;cursor:pointer}
.pv-pill[aria-pressed=true],.pv-btn[aria-pressed=true]{background:var(--accent-surface,rgba(99,102,241,.16));border-color:var(--accent,#6366f1)}
.pv-dot{display:inline-block;width:8px;height:8px;margin-right:6px;border-radius:50%;background:var(--pv-dot,gray)}
.pv-dot[data-outcome=paired]{--pv-dot:var(--info,#3b82f6)}
.pv-dot[data-outcome=anchored]{--pv-dot:var(--warning,#f59e0b)}
.pv-dot[data-outcome=head-only]{--pv-dot:var(--success,#22c55e)}
.pv-stage{border:1px solid var(--border,rgba(127,127,127,.35));border-radius:var(--radius,10px);overflow-x:auto;overflow-y:hidden}
.pv-stage img{display:block;width:100%;height:auto}
.pv-stage[data-zoom=actual] img{width:calc(var(--pv-w,1440) * 1px);max-width:none}
.pv-swipe{position:relative;touch-action:pan-y;cursor:ew-resize}
.pv-swipe .pv-overlay{position:absolute;top:0;left:0;width:100%;height:auto;clip-path:inset(0 calc(100% - var(--pv-split,50%)) 0 0)}
.pv-stage[data-zoom=actual] .pv-swipe{width:calc(var(--pv-w,1440) * 1px)}
.pv-handle{position:absolute;top:0;bottom:0;left:var(--pv-split,50%);width:2px;margin-left:-1px;background:var(--accent,#6366f1);pointer-events:none}
.pv-handle::after{content:"";position:absolute;top:50%;left:50%;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;background:var(--accent,#6366f1);border:2px solid var(--background,Canvas)}
.pv-tag{position:absolute;top:8px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:rgba(15,23,42,.78);color:#f8fafc;pointer-events:none}
.pv-tag-left{left:8px}
.pv-tag-right{right:8px}
.pv-sbs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;padding:8px}
.pv-sbs figure{margin:0;min-width:0}
.pv-sbs figcaption{margin-bottom:4px;font-weight:600}
.pv-stage[data-zoom=actual] .pv-sbs{grid-template-columns:repeat(2,calc(var(--pv-w,1440) * 1px));width:max-content}
.pv-single{position:relative}
.pv-slider{display:flex;gap:8px;align-items:center}
.pv-slider input{flex:1 1 auto;min-width:0}
.pv-note{margin:0;padding:12px}
.pv-metrics{display:flex;flex-wrap:wrap;gap:4px 16px}
.pv-video{display:flex;flex-direction:column;gap:6px}
.pv-video video{display:block;width:100%;height:auto;border:1px solid var(--border,rgba(127,127,127,.35));border-radius:var(--radius,10px);background:#000}
.pv details{border:1px solid var(--border,rgba(127,127,127,.35));border-radius:8px;padding:6px 10px}
.pv summary{cursor:pointer}
.pv ul{margin:6px 0 0;padding-left:18px}
@media (max-width:520px){.pv-sbs{grid-template-columns:minmax(0,1fr)}}
`.trim();

const PAGE_SCRIPT = String.raw`
(function () {
  "use strict";
  var data = JSON.parse(document.getElementById("pv-data").textContent);
  var root = document.getElementById("pv-root");
  var provenance = data.provenance;
  var sheetsOnly = data.mode === "sheets";
  var reduceMotion = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  var state = {
    frame: 0,
    mode: sheetsOnly ? "sheet" : "swipe",
    zoom: "fit",
    split: 50,
    blinkAfter: true,
    blinkPlaying: !reduceMotion
  };
  var blinkTimer = null;
  var videoNodes = {};

  function el(tag, props, children) {
    var node = document.createElement(tag);
    var settings = props || {};
    Object.keys(settings).forEach(function (key) {
      var value = settings[key];
      if (value === null || value === undefined || value === false) return;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key.slice(0, 2) === "on") node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? "" : String(value));
    });
    (children || []).forEach(function (child) {
      if (child === null || child === undefined || child === false) return;
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    });
    return node;
  }

  function image(key, alt) {
    var node = el("img", { alt: alt, decoding: "async" });
    if (key && data.images[key]) node.src = data.images[key];
    return node;
  }

  function stopBlink() {
    if (blinkTimer !== null) {
      clearInterval(blinkTimer);
      blinkTimer = null;
    }
  }

  function modesFor(frame) {
    if (sheetsOnly) return [["sheet", "Composed sheet"]];
    if (!frame.images.before) return [["single", provenance.singleRevision ? "Capture" : "Head capture"]];
    return [["swipe", "Swipe"], ["sbs", "Side-by-Side"], ["diff", "Pixel Diff"], ["blink", "Blink"]];
  }

  function effectiveMode(frame) {
    var allowed = modesFor(frame).map(function (entry) { return entry[0]; });
    return allowed.indexOf(state.mode) === -1 ? allowed[0] : state.mode;
  }

  function chip(label, value) {
    return el("span", { class: "pv-chip" }, [
      value === undefined ? "" : el("span", { class: "pv-muted", text: label }),
      el("strong", { class: "pv-mono", text: value === undefined ? label : value })
    ]);
  }

  function provenanceBar() {
    var env = provenance.environment;
    var chips = [
      provenance.singleRevision
        ? chip("captured at", provenance.after7)
        : chip(provenance.before7 + " → " + provenance.after7),
      chip("tier", provenance.tier),
      chip("camera", provenance.camera),
      chip("Chromium", env.chromiumVersion),
      chip("DPR", String(env.dpr)),
      chip(env.os + " " + env.arch),
      chip("bundle", data.bundleId),
      chip("digest", provenance.digest)
    ];
    return el("div", { class: "pv-group" }, chips);
  }

  function frameBar() {
    return el("div", { class: "pv-group", role: "group", "aria-label": "Frames" }, data.frames.map(function (frame, index) {
      return el("button", {
        class: "pv-pill",
        type: "button",
        "aria-pressed": index === state.frame ? "true" : "false",
        onclick: function () { state.frame = index; render(); }
      }, [
        el("span", { class: "pv-dot", "data-outcome": frame.outcome }),
        frame.title + " · " + frame.theme
      ]);
    }));
  }

  function controlBar(frame, mode) {
    var modeButtons = modesFor(frame).map(function (entry) {
      return el("button", {
        class: "pv-btn",
        type: "button",
        "aria-pressed": entry[0] === mode ? "true" : "false",
        onclick: function () { state.mode = entry[0]; render(); }
      }, [entry[1]]);
    });
    var zoomButtons = [["fit", "Fit"], ["actual", "100%"]].map(function (entry) {
      return el("button", {
        class: "pv-btn",
        type: "button",
        "aria-pressed": entry[0] === state.zoom ? "true" : "false",
        onclick: function () { state.zoom = entry[0]; render(); }
      }, [entry[1]]);
    });
    return el("div", { class: "pv-row" }, [
      el("div", { class: "pv-group", role: "group", "aria-label": "Comparison mode" }, modeButtons),
      el("div", { class: "pv-group", role: "group", "aria-label": "Zoom" }, zoomButtons)
    ]);
  }

  function setSplit(stage, range, percent) {
    state.split = percent;
    stage.style.setProperty("--pv-split", percent + "%");
    if (range) range.value = String(Math.round(percent));
  }

  function bindSwipe(swipe, stage, range) {
    var dragging = false;
    function move(event) {
      var box = swipe.getBoundingClientRect();
      if (!box.width) return;
      setSplit(stage, range, Math.max(0, Math.min(100, ((event.clientX - box.left) / box.width) * 100)));
    }
    swipe.addEventListener("pointerdown", function (event) {
      dragging = true;
      if (swipe.setPointerCapture) swipe.setPointerCapture(event.pointerId);
      move(event);
    });
    swipe.addEventListener("pointermove", function (event) { if (dragging) move(event); });
    swipe.addEventListener("pointerup", function () { dragging = false; });
    swipe.addEventListener("pointercancel", function () { dragging = false; });
  }

  function paintBlink(img, tag, frame) {
    var key = state.blinkAfter ? frame.images.after : frame.images.before;
    img.src = data.images[key];
    tag.textContent = (state.blinkAfter ? "After (" + provenance.after7 : "Before (" + provenance.before7) + ")";
  }

  function buildStage(frame, mode, stage) {
    var beforeLabel = "Before (" + provenance.before7 + ")";
    var afterLabel = (provenance.singleRevision ? "Captured (" : "After (") + provenance.after7 + ")";
    if (mode === "sheet") {
      if (frame.images.sheet) stage.appendChild(image(frame.images.sheet, "Composed comparison sheet"));
      else stage.appendChild(el("p", { class: "pv-note pv-muted", text: "No visible change was measured for this frame." }));
      return null;
    }
    if (mode === "single") {
      stage.appendChild(el("div", { class: "pv-single" }, [
        image(frame.images.after, afterLabel),
        el("span", { class: "pv-tag pv-tag-right", text: afterLabel })
      ]));
      return null;
    }
    if (mode === "swipe") {
      var overlay = image(frame.images.before, beforeLabel);
      overlay.className = "pv-overlay";
      var swipe = el("div", { class: "pv-swipe" }, [
        image(frame.images.after, afterLabel),
        overlay,
        el("div", { class: "pv-handle" }),
        el("span", { class: "pv-tag pv-tag-left", text: beforeLabel }),
        el("span", { class: "pv-tag pv-tag-right", text: afterLabel })
      ]);
      var range = el("input", {
        type: "range", min: "0", max: "100", value: String(Math.round(state.split)), "aria-label": "Swipe position"
      });
      range.addEventListener("input", function () { setSplit(stage, null, Number(range.value)); });
      bindSwipe(swipe, stage, range);
      stage.appendChild(swipe);
      return el("label", { class: "pv-slider pv-muted" }, ["Before", range, "After"]);
    }
    if (mode === "sbs") {
      stage.appendChild(el("div", { class: "pv-sbs" }, [
        el("figure", {}, [el("figcaption", { text: beforeLabel }), image(frame.images.before, beforeLabel)]),
        el("figure", {}, [el("figcaption", { text: afterLabel }), image(frame.images.after, afterLabel)])
      ]));
      return null;
    }
    if (mode === "diff") {
      if (frame.images.diff) {
        stage.appendChild(image(frame.images.diff, "Pixel difference overlay"));
      } else {
        stage.appendChild(el("p", { class: "pv-note pv-muted", text: "No pixels differ between the two captures." }));
      }
      return null;
    }
    var blinkImage = image(state.blinkAfter ? frame.images.after : frame.images.before, "Blink comparison");
    var blinkTag = el("span", { class: "pv-tag pv-tag-left", text: state.blinkAfter ? afterLabel : beforeLabel });
    stage.appendChild(el("div", { class: "pv-single" }, [blinkImage, blinkTag]));
    if (state.blinkPlaying) {
      blinkTimer = setInterval(function () {
        state.blinkAfter = !state.blinkAfter;
        paintBlink(blinkImage, blinkTag, frame);
      }, 900);
    }
    return el("div", { class: "pv-group" }, [
      el("button", {
        class: "pv-btn", type: "button",
        onclick: function () { state.blinkPlaying = !state.blinkPlaying; render(); }
      }, [state.blinkPlaying ? "Pause" : "Play"]),
      el("button", {
        class: "pv-btn", type: "button",
        onclick: function () { state.blinkPlaying = false; state.blinkAfter = !state.blinkAfter; render(); }
      }, [state.blinkAfter ? "Show Before" : "Show After"])
    ]);
  }

  function metricsBlock(frame) {
    var items = [];
    if (frame.delta) items.push(el("span", { class: "pv-mono", text: frame.delta }));
    var metrics = frame.metrics;
    if (metrics) {
      items.push(el("span", { text: metrics.changedPixels + " of " + metrics.totalPixels + " pixels changed" }));
      if (metrics.dimensionsChanged) items.push(el("span", { text: "dimensions changed" }));
      if (metrics.bounds) {
        items.push(el("span", { class: "pv-mono", text: "bounds " + metrics.bounds.minX + "," + metrics.bounds.minY + " to " + metrics.bounds.maxX + "," + metrics.bounds.maxY }));
      }
    }
    if (frame.outcome === "anchored") items.push(el("span", { text: "Not present on base; before is the anchored view. " + (frame.anchorLabel || "") }));
    if (frame.outcome === "head-only") {
      items.push(el("span", {
        text: provenance.singleRevision
          ? (frame.anchorLabel || "Single revision capture; there is no base to compare.")
          : "New on head; no base capture. " + (frame.anchorLabel || "")
      }));
    }
    if (frame.outcome === "unchanged") items.push(el("span", { text: "Measured no visible change." }));
    items.push(el("span", { class: "pv-muted pv-mono", text: frame.frameId }));
    return el("div", { class: "pv-metrics" }, items);
  }

  function videoBlock(frame) {
    var video = frame.video;
    var label = "Video (" + video.side + ", " + (video.durationMs / 1000).toFixed(1) + "s, " + video.width + "×" + video.height + ")";
    var source = video.embedded && data.videos ? data.videos[video.sha256] : null;
    if (!source) {
      return el("div", { class: "pv-video" }, [
        el("strong", { text: label }),
        el("p", { class: "pv-note pv-muted", text: video.note })
      ]);
    }
    return el("div", { class: "pv-video" }, [
      el("strong", { text: label }),
      el("video", { src: source, controls: true, preload: "metadata", playsinline: true, "aria-label": label })
    ]);
  }

  function videoFor(frame, index) {
    if (!videoNodes[index]) videoNodes[index] = videoBlock(frame);
    return videoNodes[index];
  }

  function footer() {
    var nodes = [];
    (data.notes || []).forEach(function (note) {
      nodes.push(el("p", { class: "pv-muted", text: note }));
    });
    nodes.push(el("details", {}, [
      el("summary", { text: "Coverage limits" }),
      el("ul", {}, data.coverageLimits.map(function (limit) { return el("li", { text: limit }); }))
    ]));
    return el("div", { class: "pv-group" }, nodes);
  }

  function render() {
    stopBlink();
    var frame = data.frames[state.frame];
    var mode = effectiveMode(frame);
    root.textContent = "";
    root.appendChild(provenanceBar());
    root.appendChild(frameBar());
    root.appendChild(controlBar(frame, mode));
    var stage = el("div", { class: "pv-stage", "data-zoom": state.zoom });
    stage.style.setProperty("--pv-w", String(frame.cssWidth));
    stage.style.setProperty("--pv-split", state.split + "%");
    var controls = buildStage(frame, mode, stage);
    root.appendChild(stage);
    if (controls) root.appendChild(controls);
    if (frame.video) root.appendChild(videoFor(frame, state.frame));
    root.appendChild(metricsBlock(frame));
    root.appendChild(footer());
  }

  render();
})();
`.trim();

function videoForPage(video, videos) {
  const embedded = typeof videos[video.sha256] === "string";
  const seconds = `${(video.durationMs / 1000).toFixed(1)}s`;
  return {
    relativePath: video.relativePath,
    sha256: video.sha256,
    bytes: video.bytes,
    width: video.width,
    height: video.height,
    durationMs: video.durationMs,
    side: video.side,
    embedded,
    note: embedded
      ? null
      : `The MP4 clip ships in the bundle directory, not in this page: ${video.relativePath} (${formatSize(video.bytes)}, ${seconds}).`,
  };
}

function frameForPage(frame, keys, mode, dpr, videos) {
  const widthSource = mode === "frames" ? frame.after : (frame.sheet ?? frame.after);
  const cssWidth = mode === "frames" ? widthSource.width / (dpr || 1) : widthSource.width;
  const page = {
    frameId: frame.frameId,
    title: frame.title,
    theme: frame.theme,
    viewport: frame.viewport,
    outcome: frame.outcome,
    anchorLabel: frame.anchorLabel ?? null,
    delta: formatDeltaPercent(frame.metrics),
    metrics: frame.metrics ?? null,
    cssWidth: Math.max(1, Math.round(cssWidth)),
    images: {
      before: mode === "frames" && frame.before ? keys.get(frame.before.sha256) : null,
      after: mode === "frames" ? keys.get(frame.after.sha256) : null,
      diff: mode === "frames" && frame.diff ? keys.get(frame.diff.sha256) : null,
      sheet: frame.sheet ? (keys.get(frame.sheet.sha256) ?? null) : null,
    },
  };
  // Only a frame that has a clip gets a video entry, so pages without one are unchanged.
  if (frame.video) page.video = videoForPage(frame.video, videos);
  return page;
}

/**
 * Pure rendering step: manifest plus already-encoded images in, page out.
 * `images` maps an asset SHA-256 to its PNG data URI. `videos` maps a clip's
 * SHA-256 to its MP4 data URI for the clips small enough to embed; any other
 * clip is described as shipping in the bundle directory.
 */
export function renderCompareHtml({ manifest, images, mode, notes = [], videos = {} }) {
  const keys = new Map(Object.keys(images).map((sha) => [sha, sha]));
  const camera = manifest.revisions.camera;
  // A single-revision capture has no base, so the page shows one capture, not a comparison.
  const singleRevision = manifest.mode === "single-revision" || manifest.revisions.before == null;
  const before7 = singleRevision ? null : manifest.revisions.before.sha.slice(0, 7);
  const after7 = manifest.revisions.after.sha.slice(0, 7);
  const cameraLabel = camera?.sha
    ? `${camera.sha.slice(0, 7)}${camera.dirty ? "+dirty" : ""}`
    : "unrecorded";
  const pageData = mapStrings({
    bundleId: manifest.bundleId,
    mode,
    notes,
    provenance: {
      before7,
      after7,
      tier: manifest.tier,
      camera: cameraLabel,
      digest: computeManifestDigest(manifest).slice(0, 12),
      environment: manifest.environment,
      ...(singleRevision ? { singleRevision: true } : {}),
    },
    coverageLimits: manifest.coverageLimits,
    frames: manifest.frames.map((frame) =>
      frameForPage(frame, keys, mode, manifest.environment.dpr, videos),
    ),
  });
  pageData.images = images;
  if (Object.keys(videos).length > 0) pageData.videos = videos;
  const title = singleRevision
    ? `PR visual capture ${after7}`
    : `PR visual comparison ${before7} to ${after7}`;

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${PAGE_STYLE}</style>`,
    "</head>",
    "<body>",
    '<div class="pv" id="pv-root"><p class="pv-muted">Loading comparison</p></div>',
    `<script type="application/json" id="pv-data">${safeJson(pageData)}</script>`,
    `<script>${PAGE_SCRIPT}</script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

/**
 * Writes the self-contained comparison page for html_preview or html_render.
 * Real captures are inlined when they fit the size budget; otherwise only the
 * composed sheets are, and the page says so.
 */
export async function buildCompareHtml({ manifest, bundleDir, outPath }) {
  const validation = validateManifest(manifest);
  if (!validation.ok) throw new ManifestValidationError(validation.errors);

  const budget = MAX_COMPARE_HTML_BYTES - SHELL_HEADROOM_BYTES;
  const notes = [];
  let mode = "frames";
  let assets = selectImages(manifest.frames, "frames");
  if (estimateBytes(assets) > budget) {
    mode = "sheets";
    assets = selectImages(manifest.frames, "sheets");
    notes.push(
      "The raw captures were left out of this page to stay within the size budget, so only the composed sheets are shown. The full-resolution files are in the evidence bundle.",
    );
    if (estimateBytes(assets) > budget) {
      throw new Error(
        "Even the composed sheets exceed the comparison page size budget. Capture fewer frames.",
      );
    }
  }

  const images = {};
  for (const asset of assets) {
    if (images[asset.sha256] !== undefined) continue;
    const bytes = await loadAsset(bundleDir, asset);
    images[asset.sha256] = `${DATA_URI_PREFIX}${bytes.toString("base64")}`;
  }

  // Clips are embedded only while they fit what the PNGs left of the budget.
  const videos = {};
  const videoSummaries = [];
  let remaining = budget - estimateBytes(assets);
  for (const frame of manifest.frames) {
    const video = frame.video;
    if (!video || videoSummaries.some((entry) => entry.sha256 === video.sha256)) continue;
    const target = resolveInsideBundle(bundleDir, video.relativePath);
    const { size } = await NodeFSP.stat(target);
    const encoded = videoDataUriBytes(size);
    if (encoded <= remaining) {
      const bytes = await loadAsset(bundleDir, video);
      videos[video.sha256] = `${VIDEO_DATA_URI_PREFIX}${bytes.toString("base64")}`;
      remaining -= encoded;
    } else {
      const sha256 = await computeFileSha256(target);
      if (sha256 !== video.sha256) {
        throw new Error(
          `${video.relativePath} does not match its manifest SHA-256 (${sha256} vs ${video.sha256}).`,
        );
      }
    }
    videoSummaries.push({
      relativePath: video.relativePath,
      sha256: video.sha256,
      embedded: videos[video.sha256] !== undefined,
    });
  }

  const html = renderCompareHtml({ manifest, images, mode, notes, videos });
  assertNoViewportHeightUnits(html);
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > MAX_COMPARE_HTML_BYTES) {
    throw new Error(
      `The comparison page is ${bytes} bytes, over the ${MAX_COMPARE_HTML_BYTES} byte budget.`,
    );
  }
  await NodeFSP.mkdir(NodePath.dirname(outPath), { recursive: true });
  await NodeFSP.writeFile(outPath, html, "utf8");
  return { path: outPath, bytes, mode, notes, videos: videoSummaries };
}
