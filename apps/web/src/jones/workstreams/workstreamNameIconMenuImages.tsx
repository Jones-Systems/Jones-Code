import type { PersonalWorkstream } from "@t3tools/contracts/jones/workstreamsPersonal";
import type { ProjectIconColor } from "@t3tools/contracts/project";
import { isProjectFaviconFallbackUrl } from "@t3tools/shared/projectFavicon";
import { FolderCodeIcon } from "lucide-react";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import {
  pickableProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { projectIconColorClassName } from "../../projectIconColors";
import { deriveProjectIdentity } from "../../projectIdentity";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { projectFaviconUrlAtom } from "../../state/assets";
import { useProjects } from "../../state/entities";
import { useEnvironmentIdentities, usePrimaryEnvironmentId } from "../../state/environments";
import type { WorkstreamNameIconProject } from "./WorkstreamNameIconPicker";

const ICON_PIXELS = 32;
const ICON_RADIUS = ICON_PIXELS * 0.25;
const SVG_NS = "http://www.w3.org/2000/svg";
const IMAGE_LOAD_TIMEOUT_MS = 250;
const MAX_CACHE_ENTRIES = 256;

const iconDataUrlCache = new Map<string, string>();

export function clearWorkstreamMenuIconCache() {
  iconDataUrlCache.clear();
}

export function useWorkstreamNameIconProjects(): readonly WorkstreamNameIconProject[] {
  const projects = useProjects();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const environments = useEnvironmentIdentities();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const labels = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectGroups = buildSidebarProjectSnapshots({
    projects,
    groupScratchProjects: true,
    settings: groupingSettings,
    primaryEnvironmentId,
    resolveEnvironmentLabel: (environmentId) => labels.get(environmentId) ?? null,
  });
  return pickableProjectGroups(projectGroups).filter((project) => !project.isScratch);
}

export function findWorkstreamNameIconProject(
  projects: readonly WorkstreamNameIconProject[],
  workstream: Pick<PersonalWorkstream, "nameIcon"> | null | undefined,
): WorkstreamNameIconProject | null {
  const projectKey = workstream?.nameIcon?.projectKey;
  if (!projectKey) return null;
  return projects.find((project) => project.projectKey === projectKey) ?? null;
}

function currentThemeKey(): string {
  if (typeof document === "undefined") return "light";
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

function createCanvas(): [HTMLCanvasElement, CanvasRenderingContext2D] | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = ICON_PIXELS;
  canvas.height = ICON_PIXELS;
  const context = canvas.getContext("2d");
  return context ? [canvas, context] : null;
}

function drawRoundedRectPath(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) {
  context.beginPath();
  if (typeof context.roundRect === "function") {
    context.roundRect(x, y, width, height, radius);
  } else {
    context.moveTo(x + radius, y);
    context.arcTo(x + width, y, x + width, y + height, radius);
    context.arcTo(x + width, y + height, x, y + height, radius);
    context.arcTo(x, y + height, x, y, radius);
    context.arcTo(x, y, x + width, y, radius);
    context.closePath();
  }
}

function rasterizeMonogram(text: string, color: ProjectIconColor): string | null {
  const created = createCanvas();
  if (!created) return null;
  const [canvas, context] = created;
  const probe = document.createElement("span");
  probe.setAttribute("aria-hidden", "true");
  probe.className = cn("font-mono", projectIconColorClassName(color));
  probe.style.cssText =
    "position:fixed;left:-10000px;top:0;background-color:color-mix(in srgb, currentColor 14%, transparent);";
  document.body.append(probe);
  try {
    const computed = getComputedStyle(probe);
    const foreground = computed.color || "#71717a";
    const background = computed.backgroundColor || "rgba(113, 113, 122, 0.14)";
    const fontFamily = computed.fontFamily || "ui-monospace, monospace";

    drawRoundedRectPath(context, 0, 0, ICON_PIXELS, ICON_PIXELS, ICON_RADIUS);
    context.fillStyle = background;
    context.fill();

    context.fillStyle = foreground;
    context.font = `700 16.5px ${fontFamily}`;
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(text, ICON_PIXELS / 2, ICON_PIXELS / 2 + 1, ICON_PIXELS - 6);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  } finally {
    probe.remove();
  }
}

function rasterizeEmoji(emoji: string): string | null {
  const created = createCanvas();
  if (!created) return null;
  const [canvas, context] = created;
  try {
    context.font = '24px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(emoji, ICON_PIXELS / 2, ICON_PIXELS / 2 + 1.5);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

async function rasterizeLucideIcon(name: string, color: ProjectIconColor): Promise<string | null> {
  if (typeof document === "undefined") return null;
  const { lucideIconByName } = await import("../../lib/lucideIconByName");
  const Icon = lucideIconByName(name) ?? FolderCodeIcon;
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = "position:fixed;left:-10000px;top:0;width:16px;height:16px;";
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        createElement(Icon, { className: cn("size-4", projectIconColorClassName(color)) }),
      ),
    );
    const svg = host.querySelector("svg");
    if (svg === null) return null;
    const clone = svg.cloneNode(true) as SVGSVGElement;
    const sources = [svg, ...svg.querySelectorAll("*")];
    const targets = [clone, ...clone.querySelectorAll("*")];
    sources.forEach((source, index) => {
      const computed = getComputedStyle(source);
      const target = targets[index];
      target?.setAttribute(
        "style",
        `${target.getAttribute("style") ?? ""};fill:${computed.fill};stroke:${computed.stroke}`,
      );
    });
    clone.removeAttribute("class");
    clone.setAttribute("xmlns", SVG_NS);
    clone.setAttribute("width", String(ICON_PIXELS));
    clone.setAttribute("height", String(ICON_PIXELS));
    const image = new Image();
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(clone))}`;
    await image.decode();
    const created = createCanvas();
    if (!created) return null;
    const [canvas, context] = created;
    context.drawImage(image, 0, 0, ICON_PIXELS, ICON_PIXELS);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  } finally {
    root.unmount();
    host.remove();
  }
}

function loadImageWithTimeout(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    if (!src.startsWith("data:")) {
      image.crossOrigin = "anonymous";
    }
    let settled = false;
    const finish = (result: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(result);
    };
    const timer = window.setTimeout(() => finish(null), IMAGE_LOAD_TIMEOUT_MS);
    image.onload = () => finish(image);
    image.onerror = () => finish(null);
    image.src = src;
  });
}

async function rasterizeFaviconUrl(src: string): Promise<string | null> {
  const image = await loadImageWithTimeout(src);
  if (!image || image.naturalWidth <= 0 || image.naturalHeight <= 0) return null;
  const created = createCanvas();
  if (!created) return null;
  const [canvas, context] = created;
  try {
    drawRoundedRectPath(context, 0, 0, ICON_PIXELS, ICON_PIXELS, ICON_RADIUS);
    context.clip();
    const scale = Math.min(ICON_PIXELS / image.naturalWidth, ICON_PIXELS / image.naturalHeight);
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    context.drawImage(image, (ICON_PIXELS - width) / 2, (ICON_PIXELS - height) / 2, width, height);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

function projectFaviconSrc(project: WorkstreamNameIconProject): string | null {
  try {
    const src = appAtomRegistry.get(
      projectFaviconUrlAtom({
        environmentId: project.environmentId,
        cwd: project.workspaceRoot,
        faviconPath: project.faviconPath,
      }),
    );
    return src && !isProjectFaviconFallbackUrl(src) ? src : null;
  } catch {
    return null;
  }
}

function projectIconSignature(
  project: WorkstreamNameIconProject,
  faviconSrc: string | null,
): string {
  const icon = project.projectIcon;
  if (icon?.kind === "monogram") return `monogram:${icon.color}:${icon.text}`;
  if (icon?.kind === "emoji") return `emoji:${icon.emoji}`;
  if (icon?.kind === "lucide") return `lucide:${icon.color}:${icon.name}`;
  if (faviconSrc) return `favicon:${faviconSrc}`;
  return `fallback:${project.title}`;
}

async function rasterizeProjectIcon(
  project: WorkstreamNameIconProject,
  faviconSrc: string | null,
): Promise<string | null> {
  const icon = project.projectIcon;
  if (icon?.kind === "monogram") {
    return rasterizeMonogram(icon.text, icon.color);
  }
  if (icon?.kind === "emoji") {
    return rasterizeEmoji(icon.emoji);
  }
  if (icon?.kind === "lucide") {
    return rasterizeLucideIcon(icon.name, icon.color);
  }
  if (faviconSrc) {
    const rasterized = await rasterizeFaviconUrl(faviconSrc);
    if (rasterized !== null) return rasterized;
  }
  const trimmedTitle = project.title.trim();
  if (trimmedTitle.length > 0) {
    const identity = deriveProjectIdentity(trimmedTitle);
    return rasterizeMonogram(identity.monogram, identity.color);
  }
  return null;
}

/**
 * Resolves 32px PNG data URLs for workstreams that have a configured icon, keyed by workstream ID.
 * Used by native Electron and web fallback thread-assignment context menus.
 */
export async function resolveWorkstreamMenuIconImages(
  workstreams: readonly Pick<PersonalWorkstream, "id" | "nameIcon">[],
  projects: readonly WorkstreamNameIconProject[],
): Promise<ReadonlyMap<string, string>> {
  if (workstreams.length === 0 || projects.length === 0) return new Map();
  const theme = currentThemeKey();
  const result = new Map<string, string>();
  const pendingByProjectKey = new Map<string, Promise<string | null>>();

  const resolveForProject = (project: WorkstreamNameIconProject): Promise<string | null> => {
    const existing = pendingByProjectKey.get(project.projectKey);
    if (existing) return existing;

    const faviconSrc = project.projectIcon ? null : projectFaviconSrc(project);
    const cacheKey = `${theme}|${project.projectKey}|${projectIconSignature(project, faviconSrc)}`;
    const cached = iconDataUrlCache.get(cacheKey);
    if (cached !== undefined) {
      const resolved = Promise.resolve(cached);
      pendingByProjectKey.set(project.projectKey, resolved);
      return resolved;
    }

    const promise = rasterizeProjectIcon(project, faviconSrc).then((dataUrl) => {
      if (dataUrl !== null) {
        if (iconDataUrlCache.size >= MAX_CACHE_ENTRIES) {
          iconDataUrlCache.clear();
        }
        iconDataUrlCache.set(cacheKey, dataUrl);
      }
      return dataUrl;
    });
    pendingByProjectKey.set(project.projectKey, promise);
    return promise;
  };

  await Promise.all(
    workstreams.map(async (workstream) => {
      const project = findWorkstreamNameIconProject(projects, workstream);
      if (!project) return;
      const dataUrl = await resolveForProject(project);
      if (dataUrl !== null) {
        result.set(workstream.id, dataUrl);
      }
    }),
  );

  return result;
}
