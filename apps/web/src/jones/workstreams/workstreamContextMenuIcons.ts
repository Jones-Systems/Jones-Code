import type { ProjectIconColor } from "@t3tools/contracts";
import type { PersonalWorkstream } from "@t3tools/client-runtime/jones/workstreams/personal";
import { isProjectFaviconFallbackUrl } from "@t3tools/shared/projectFavicon";
import type { ProjectFaviconProject } from "../../components/ProjectFavicon";
import { deriveProjectIdentity } from "../../projectIdentity";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { projectFaviconUrlAtom } from "../../state/assets";

export type WorkstreamMenuIconProject = ProjectFaviconProject & {
  readonly projectKey: string;
};

const ICON_CANVAS_SIZE = 32;
const RASTERIZE_TIMEOUT_MS = 150;

const MONOGRAM_PALETTE: Record<ProjectIconColor, { readonly bg: string; readonly fg: string }> = {
  gray: { bg: "#374151", fg: "#d1d5db" },
  red: { bg: "#450a0a", fg: "#f87171" },
  orange: { bg: "#431407", fg: "#fb923c" },
  amber: { bg: "#451a03", fg: "#fbbf24" },
  yellow: { bg: "#422006", fg: "#facc15" },
  lime: { bg: "#1a2e05", fg: "#a3e635" },
  green: { bg: "#052e16", fg: "#4ade80" },
  emerald: { bg: "#022c22", fg: "#34d399" },
  teal: { bg: "#042f2e", fg: "#2dd4bf" },
  cyan: { bg: "#083344", fg: "#22d3ee" },
  sky: { bg: "#082f49", fg: "#38bdf8" },
  blue: { bg: "#172554", fg: "#60a5fa" },
  indigo: { bg: "#1e1b4b", fg: "#818cf8" },
  violet: { bg: "#2e1065", fg: "#a78bfa" },
  purple: { bg: "#3b0764", fg: "#c084fc" },
  fuchsia: { bg: "#4a044e", fg: "#e879f9" },
  pink: { bg: "#500724", fg: "#f472b6" },
  rose: { bg: "#4c0519", fg: "#fb7185" },
};

const pngIconCache = new Map<string, string>();

function renderMonogramPng(text: string, color: ProjectIconColor): string | undefined {
  const key = `monogram:${color}:${text}`;
  const cached = pngIconCache.get(key);
  if (cached) return cached;
  if (typeof document === "undefined") return undefined;

  const canvas = document.createElement("canvas");
  canvas.width = ICON_CANVAS_SIZE;
  canvas.height = ICON_CANVAS_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) return undefined;

  const palette = MONOGRAM_PALETTE[color] ?? MONOGRAM_PALETTE.gray;
  const radius = 7;

  ctx.beginPath();
  ctx.moveTo(radius, 0);
  ctx.lineTo(ICON_CANVAS_SIZE - radius, 0);
  ctx.quadraticCurveTo(ICON_CANVAS_SIZE, 0, ICON_CANVAS_SIZE, radius);
  ctx.lineTo(ICON_CANVAS_SIZE, ICON_CANVAS_SIZE - radius);
  ctx.quadraticCurveTo(ICON_CANVAS_SIZE, ICON_CANVAS_SIZE, ICON_CANVAS_SIZE - radius, ICON_CANVAS_SIZE);
  ctx.lineTo(radius, ICON_CANVAS_SIZE);
  ctx.quadraticCurveTo(0, ICON_CANVAS_SIZE, 0, ICON_CANVAS_SIZE - radius);
  ctx.lineTo(0, radius);
  ctx.quadraticCurveTo(0, 0, radius, 0);
  ctx.closePath();
  ctx.fillStyle = palette.bg;
  ctx.fill();

  const label = text.slice(0, 2).toUpperCase();
  ctx.fillStyle = palette.fg;
  ctx.font = `700 ${label.length > 1 ? 15 : 18}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, ICON_CANVAS_SIZE / 2, ICON_CANVAS_SIZE / 2 + 1);

  try {
    const dataUrl = canvas.toDataURL("image/png");
    if (dataUrl.startsWith("data:image/png;")) {
      pngIconCache.set(key, dataUrl);
      return dataUrl;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function renderEmojiPng(emoji: string): string | undefined {
  const key = `emoji:${emoji}`;
  const cached = pngIconCache.get(key);
  if (cached) return cached;
  if (typeof document === "undefined") return undefined;

  const canvas = document.createElement("canvas");
  canvas.width = ICON_CANVAS_SIZE;
  canvas.height = ICON_CANVAS_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) return undefined;

  ctx.font = '24px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(emoji, ICON_CANVAS_SIZE / 2, ICON_CANVAS_SIZE / 2 + 2);

  try {
    const dataUrl = canvas.toDataURL("image/png");
    if (dataUrl.startsWith("data:image/png;")) {
      pngIconCache.set(key, dataUrl);
      return dataUrl;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function rasterizeImageUrlToPng(url: string): Promise<string | undefined> {
  if (url.startsWith("data:image/png;")) return url;
  const cached = pngIconCache.get(`url:${url}`);
  if (cached) return cached;
  if (typeof document === "undefined" || typeof Image === "undefined") return undefined;

  return new Promise<string | undefined>((resolve) => {
    let settled = false;
    const finish = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(undefined), RASTERIZE_TIMEOUT_MS);
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = ICON_CANVAS_SIZE;
      canvas.height = ICON_CANVAS_SIZE;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        finish(undefined);
        return;
      }
      ctx.drawImage(img, 0, 0, ICON_CANVAS_SIZE, ICON_CANVAS_SIZE);
      try {
        const dataUrl = canvas.toDataURL("image/png");
        if (dataUrl.startsWith("data:image/png;")) {
          pngIconCache.set(`url:${url}`, dataUrl);
          finish(dataUrl);
          return;
        }
      } catch {
        // Cross-origin tainted canvas falls back to monogram below.
      }
      finish(undefined);
    };
    img.onerror = () => finish(undefined);
    img.src = url;
  });
}

async function resolveProjectMenuIconImage(project: ProjectFaviconProject): Promise<string | undefined> {
  if (project.projectIcon?.kind === "monogram") {
    return renderMonogramPng(project.projectIcon.text, project.projectIcon.color);
  }
  if (project.projectIcon?.kind === "emoji") {
    return renderEmojiPng(project.projectIcon.emoji);
  }
  if (project.projectIcon?.kind !== "lucide") {
    const src = appAtomRegistry.get(
      projectFaviconUrlAtom({
        environmentId: project.environmentId,
        cwd: project.workspaceRoot,
        faviconPath: project.faviconPath,
      }),
    );
    if (src && !isProjectFaviconFallbackUrl(src)) {
      const png = await rasterizeImageUrlToPng(src);
      if (png) return png;
    }
  }
  const identity = deriveProjectIdentity(project.title);
  return renderMonogramPng(identity.monogram, identity.color);
}

/**
 * Resolves PNG `iconImage` data URLs for the projects referenced by the given
 * Workstreams' `nameIcon` entries, suitable for both Electron native menus and
 * the browser fallback context menu.
 */
export async function resolveWorkstreamMenuIconImages(
  workstreams: readonly PersonalWorkstream[],
  projects: readonly WorkstreamMenuIconProject[],
): Promise<ReadonlyMap<string, string>> {
  const projectByKey = new Map(projects.map((project) => [project.projectKey, project]));
  const neededKeys = new Set<string>();
  for (const workstream of workstreams) {
    const projectKey = workstream.nameIcon?.projectKey;
    if (projectKey && projectByKey.has(projectKey)) {
      neededKeys.add(projectKey);
    }
  }
  if (neededKeys.size === 0) return new Map();

  const entries = await Promise.all(
    [...neededKeys].map(async (projectKey) => {
      const project = projectByKey.get(projectKey);
      if (!project) return null;
      const iconImage = await resolveProjectMenuIconImage(project);
      return iconImage ? ([projectKey, iconImage] as const) : null;
    }),
  );

  const result = new Map<string, string>();
  for (const entry of entries) {
    if (entry) result.set(entry[0], entry[1]);
  }
  return result;
}
