// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 hashing of normalized Git remote URLs.
import * as NodeCrypto from "node:crypto";
import type {
  WorktreePublishSecretWarning,
  WorktreePublishVisibility,
} from "@t3tools/contracts/jones/worktreePublish";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";

const SECRET_RULES: ReadonlyArray<{ readonly rule: string; readonly pattern: RegExp }> = [
  {
    rule: "private_key_pem",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
  },
  { rule: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { rule: "github_token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { rule: "github_pat", pattern: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { rule: "slack_token", pattern: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/ },
  { rule: "openai_key", pattern: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{24,}\b/ },
  { rule: "anthropic_key", pattern: /\bsk-ant-[A-Za-z0-9_-]{24,}\b/ },
  { rule: "stripe_live_key", pattern: /\bsk_live_[0-9A-Za-z]{16,}\b/ },
];

const MAX_SCAN_TEXT_BYTES = 512 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: false });

export function scanBytesForSecrets(
  bytes: Uint8Array,
  source: WorktreePublishSecretWarning["source"],
  path: string,
  commitSha: string | null = null,
): WorktreePublishSecretWarning[] {
  const slice =
    bytes.byteLength > MAX_SCAN_TEXT_BYTES ? bytes.subarray(0, MAX_SCAN_TEXT_BYTES) : bytes;
  // Skip obvious binary payloads containing NUL bytes.
  if (slice.includes(0)) return [];
  const text = utf8.decode(slice);
  return scanTextForSecrets(text, source, path, commitSha);
}

export function scanTextForSecrets(
  text: string,
  source: WorktreePublishSecretWarning["source"],
  path: string,
  commitSha: string | null = null,
): WorktreePublishSecretWarning[] {
  const findings: WorktreePublishSecretWarning[] = [];
  for (const { rule, pattern } of SECRET_RULES) {
    if (pattern.test(text)) {
      findings.push({ source, path, commitSha, rule });
    }
  }
  return findings;
}

/** Removes what can sign in from every address in a text: its user part and its query. */
export function removeLogins(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi, "$1")
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#'"]*)\?[^\s'"]*/gi, "$1");
}

export function sanitizeRemoteDisplay(rawUrl: string): string {
  const trimmed = removeLogins(rawUrl.trim());
  // SCP-style git@host:owner/repo.git
  const scpMatch = /^[^@\s]+@([^:\s]+):(.+)$/.exec(trimmed);
  if (scpMatch) {
    const host = scpMatch[1]!.toLowerCase();
    const repoPath = scpMatch[2]!.replace(/^\/+/, "").replace(/\.git$/i, "");
    return `${host}/${repoPath}`;
  }
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === "file:") {
      return `local:${parsed.pathname.replace(/\.git$/i, "")}`;
    }
    const host = parsed.host.toLowerCase();
    const repoPath = parsed.pathname.replace(/^\/+/, "").replace(/\.git$/i, "");
    return `${host}/${repoPath}`;
  } catch {
    // Local filesystem bare repository path (e.g. in tests or local remotes)
    const normalized = trimmed.replace(/\/+$/, "").replace(/\.git$/i, "");
    const parts = normalized.split("/").filter(Boolean);
    return `local:${parts.slice(-2).join("/") || normalized}`;
  }
}

export function remoteUrlFingerprint(rawUrl: string): string {
  return NodeCrypto.createHash("sha256").update(normalizeGitRemoteUrl(rawUrl)).digest("hex");
}

/**
 * Names one exact push address. Letter case, the port and an SSH user can each lead to another
 * repository, so they all count. A web login does not, and is left out.
 */
export function pushUrlFingerprint(pushUrl: string): string {
  const address = pushUrl.replace(/^(https?:\/\/)[^/?#]*@/i, "$1");
  return NodeCrypto.createHash("sha256").update(address).digest("hex");
}

export function inferRemoteVisibility(rawUrl: string): WorktreePublishVisibility {
  const trimmed = rawUrl.trim();
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("file://")
  ) {
    return "private";
  }
  return "unknown";
}

export function isSupportedPushUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (trimmed === "" || /[\r\n\0]/.test(trimmed)) return false;
  if (trimmed.startsWith("ext::")) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^ssh:\/\//i.test(trimmed)) return true;
  if (/^file:\/\//i.test(trimmed)) return true;
  if (/^[^@\s/:]+@[^:\s]+:.+$/.test(trimmed)) return true;
  // Absolute or relative local filesystem path (bare repo remotes)
  if (trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../")) return true;
  return false;
}

export function sanitizeTransferBranchSlug(branch: string, requestId: string): string {
  const slug = branch
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[-./]+|[-./]+$/g, "")
    .slice(0, 48);
  const shortId =
    requestId
      .replace(/[^a-zA-Z0-9]/g, "")
      .slice(0, 12)
      .toLowerCase() || "snap";
  const prefix = slug.length > 0 ? `${slug}-${shortId}` : shortId;
  return `refs/heads/jones-transfer/${prefix}`;
}
