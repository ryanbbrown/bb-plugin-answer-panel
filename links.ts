/** Link resolution and external-browser URL builders shared by HTML and Markdown answers. */

/** Where a link in an HTML answer points. */
export type LinkTarget =
  | { kind: "url"; url: string }
  | { kind: "thread"; threadId: string }
  | { kind: "host-file"; path: string; suffix: string }
  | { kind: "storage-file"; path: string; suffix: string };

export interface LinkContext {
  baseUrl: string;
  storageRootPath: string;
  hostId: string;
}

export type MarkdownFileLinkResolution =
  | { kind: "external-html"; url: string }
  | { kind: "preview"; path: string };

/** True for local file paths ending in .html or .htm (case-insensitive). */
export function isHtmlFilePath(filePath: string): boolean {
  return /\.html?$/i.test(filePath);
}

function encodePathSegments(filePath: string): string {
  return filePath.split("/").map(encodeURIComponent).join("/");
}

function decodePathSegments(rawPath: string): string | null {
  const segments = rawPath.split("/");
  const decoded: string[] = [];
  for (const segment of segments) {
    let part: string;
    try {
      part = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (part.includes("/") || part.includes("\\")) return null;
    decoded.push(part);
  }
  return decoded.join("/");
}

/**
 * Link forms: an http(s) URL, `thread:<id>` (also `@thread:<id>`), an absolute file path
 * on the thread's machine, or a path relative to the thread's storage folder.
 */
export function resolveLink(href: string): LinkTarget | null {
  const value = href.trim();
  if (/^https?:\/\//i.test(value)) return { kind: "url", url: value };
  const thread = /^@?thread:(thr_[A-Za-z0-9_-]+)/.exec(value);
  if (thread) return { kind: "thread", threadId: thread[1]! };
  const local = value.replace(/^file:\/\/(?:localhost)?/i, "");
  if (/^[a-z][a-z0-9+.-]*:/i.test(local)) return null;

  const hashIndex = local.indexOf("#");
  const beforeHash = hashIndex >= 0 ? local.slice(0, hashIndex) : local;
  const hash = hashIndex >= 0 ? local.slice(hashIndex) : "";
  const queryIndex = beforeHash.indexOf("?");
  const rawPath = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
  const search = queryIndex >= 0 ? beforeHash.slice(queryIndex) : "";
  const suffix = `${search}${hash}`;

  const path = decodePathSegments(rawPath);
  if (path === null || path === "" || path.split("/").includes("..")) return null;
  if (path.startsWith("/")) return { kind: "host-file", path, suffix };
  const normalized = path.replace(/^(?:\.\/)+/, "");
  if (normalized === "") return null;
  return { kind: "storage-file", path: normalized, suffix };
}

/** If `filePath` is strictly inside `rootPath`, returns its slash-separated relative path; otherwise null. */
export function relativePathWithinRoot(filePath: string, rootPath: string): string | null {
  const normFile = filePath.replace(/\\/g, "/");
  const normRoot = rootPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normRoot === "") return null;
  const prefix = `${normRoot}/`;
  if (!normFile.startsWith(prefix)) return null;
  const rel = normFile.slice(prefix.length);
  if (rel === "" || rel.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return rel;
}

/** Builds BB's relative HTTP serving URL for a thread-storage file. */
export function buildStorageFileUrl(baseUrl: string, filePath: string, suffix = ""): string {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const normalizedPath = filePath.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  return `${normalizedBase}${encodePathSegments(normalizedPath)}${suffix}`;
}

/** Builds BB's relative HTTP serving URL for a host file (matching `/api/v1/hosts/:hostId/files/:filePath`). */
export function buildHostFileUrl(hostId: string, filePath: string, suffix = ""): string {
  const normalized = filePath.replace(/\\/g, "/");
  const isUnc = /^\/\//.test(normalized);
  const stripped = normalized.replace(/^\/+/, isUnc ? "\\\\" : "");
  return `/api/v1/hosts/${encodeURIComponent(hostId)}/files/${encodePathSegments(stripped)}${suffix}`;
}

/**
 * Returns BB's HTTP URL for a local `.html`/`.htm` file target so left-clicking can open it
 * in the external browser; returns null for non-HTML files.
 */
export function resolveExternalHtmlUrl(
  target: Extract<LinkTarget, { kind: "host-file" | "storage-file" }>,
  context: LinkContext,
): string | null {
  if (!isHtmlFilePath(target.path) || target.path.split("/").includes("..")) return null;
  if (target.kind === "storage-file") {
    return buildStorageFileUrl(context.baseUrl, target.path, target.suffix);
  }
  const relativeInStorage = relativePathWithinRoot(target.path, context.storageRootPath);
  if (relativeInStorage !== null) {
    return buildStorageFileUrl(context.baseUrl, relativeInStorage, target.suffix);
  }
  return buildHostFileUrl(context.hostId, target.path, target.suffix);
}

/** Resolves a `file://` anchor href clicked inside a rendered Markdown answer. */
export function resolveMarkdownFileLink(
  href: string | null | undefined,
  context: LinkContext,
): MarkdownFileLinkResolution | null {
  if (!href || !/^file:\/\//i.test(href)) return null;
  let parsed: URL;
  let path: string;
  try {
    parsed = new URL(href);
    path = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (path === "") return null;
  const suffix = `${parsed.search}${parsed.hash}`;
  const externalUrl = resolveExternalHtmlUrl({ kind: "host-file", path, suffix }, context);
  if (externalUrl !== null) {
    return { kind: "external-html", url: externalUrl };
  }
  return { kind: "preview", path };
}

interface BbDesktopBridge {
  openExternalUrl?: (url: string) => unknown;
}

interface BbNativeBridge {
  capabilities?: unknown;
  post?: (message: { type: "open-external"; url: string }) => unknown;
}

/**
 * Opens an HTTP(S) URL in the external browser, matching BB's HTML preview globe button:
 * uses `window.bbDesktop.openExternalUrl` in desktop BB (bypassing the in-app browser setting),
 * the native bridge on mobile BB, and `window.open(..., "_blank", "noopener,noreferrer")` on web.
 */
export function openInExternalBrowser(relativeOrAbsoluteUrl: string): void {
  let fullUrl: string;
  try {
    const resolved = new URL(relativeOrAbsoluteUrl, window.location.href);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return;
    fullUrl = resolved.toString();
  } catch {
    return;
  }
  const win = window as Window & {
    bbDesktop?: BbDesktopBridge;
    bb?: { native?: BbNativeBridge };
  };
  if (typeof win.bbDesktop?.openExternalUrl === "function") {
    win.bbDesktop.openExternalUrl(fullUrl);
    return;
  }
  const native = win.bb?.native;
  if (
    typeof native?.post === "function" &&
    Array.isArray(native.capabilities) &&
    native.capabilities.includes("open-external")
  ) {
    native.post({ type: "open-external", url: fullUrl });
    return;
  }
  window.open(fullUrl, "_blank", "noopener,noreferrer");
}
