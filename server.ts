import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  ARTIFACT_DONE_PREFIX,
  artifactDoneKey,
  normalizeArtifactHref,
  normalizeDoneEntry,
} from "./sections.ts";

/** Answer files, relative to the thread's storage folder. */
const ANSWER_FILES = { markdown: "answer.md", html: "answer.html" } as const;
/** JSON array of dismissed "For you" topic headings and "artifact:<href>" keys. */
const DONE_FILE = "answer-done.json";
const MAX_BYTES = 5 * 1024 * 1024;
export const MAX_HISTORY_PER_THREAD = 999;

const answerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  // The answer, done list, and history summary are the same as the ones the caller already shows.
  z.object({ kind: z.literal("unchanged") }).strict(),
  z
    .object({
      kind: z.enum(["markdown", "html"]),
      // Changes when the answer file, done list, or answer history changes.
      version: z.string(),
      modifiedAtMs: z.number().nullable(),
      content: z.string(),
      // Base URL for relative links and assets in an HTML answer.
      baseUrl: z.string(),
      // Absolute storage folder, for Markdown file links.
      storageRootPath: z.string(),
      // The thread's machine, for links to absolute file paths.
      hostId: z.string(),
      // Dismissed "For you" topic headings and "artifact:<href>" keys to hide.
      done: z.array(z.string()),
      historyCount: z.number().int().nonnegative(),
      latestHistoryId: z.number().int().positive().nullable(),
      // Changes only when answer_history rows change (not on post-finalization Running-only or Done edits).
      historyVersion: z.string(),
    })
    .strict(),
]);
export type Answer = z.infer<typeof answerSchema>;

const historyEntrySchema = z
  .object({
    id: z.number().int().positive(),
    html: z.string(),
    stylesCss: z.string(),
    done: z.array(z.string()),
    isFullSnapshot: z.boolean(),
    promptPreview: z.string().nullable(),
    recordedAtMs: z.number(),
  })
  .strict();
export type HistoryEntry = z.infer<typeof historyEntrySchema>;

export const rpcContract = defineRpcContract({
  read: {
    input: z
      .object({
        threadId: z.string().min(1).max(200),
        knownVersion: z.string().max(300).nullable(),
      })
      .strict(),
    output: answerSchema,
  },
  history: {
    input: z
      .object({
        threadId: z.string().min(1).max(200),
        limit: z.number().int().min(1).max(MAX_HISTORY_PER_THREAD).optional(),
        beforeId: z.number().int().positive().nullable().optional(),
      })
      .strict(),
    output: z
      .object({
        entries: z.array(historyEntrySchema),
        hasMore: z.boolean(),
      })
      .strict(),
  },
  markDone: {
    input: z
      .object({
        threadId: z.string().min(1).max(200),
        heading: z.string().min(1).max(1000),
      })
      .strict(),
    output: z.object({}).strict(),
  },
  dismissArtifact: {
    input: z
      .object({
        threadId: z.string().min(1).max(200),
        key: z.string().min(1).max(2000),
      })
      .strict(),
    output: z.object({}).strict(),
  },
});

/** Trimmed text with runs of whitespace collapsed; the identity of a topic heading. */
export function headingKey(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  rarr: "→",
  larr: "←",
  times: "×",
  hellip: "…",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  middot: "·",
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === "#") {
      const code =
        entity[1] === "x" || entity[1] === "X" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return match;
      return String.fromCodePoint(code);
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function htmlText(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]*>/g, ""));
}

interface Marker {
  tag: "h2" | "h3" | "hr" | "end";
  start: number;
  end: number;
  text: string;
}

/** Blank out comments and non-rendered blocks while keeping source offsets unchanged. */
function maskNonRendered(content: string): string {
  return content.replace(
    /<!--[\s\S]*?-->|<(style|script|template|noscript)\b[\s\S]*?<\/\1\s*>/gi,
    (match) => " ".repeat(match.length),
  );
}

function findMarkers(masked: string, contentLength: number): Marker[] {
  const markers: Marker[] = [];
  for (const match of masked.matchAll(/<(h[23])\b[^>]*>([\s\S]*?)<\/\1\s*>|<hr\b[^>]*>|<\/body\s*>/gi)) {
    const start = match.index;
    const end = start + match[0].length;
    const tag = match[1] ? (match[1].toLowerCase() as "h2" | "h3") : /^<hr/i.test(match[0]) ? "hr" : "end";
    markers.push({ tag, start, end, text: match[2] ? headingKey(htmlText(match[2])) : "" });
  }
  markers.push({ tag: "end", start: contentLength, end: contentLength, text: "" });
  return markers;
}

/** Concatenates all rendered <style> blocks in an HTML answer (skipping comments and non-rendered containers). */
export function extractStylesCss(content: string): string {
  const parts: string[] = [];
  for (const match of content.matchAll(
    /<!--[\s\S]*?-->|<(script|template|noscript)\b[\s\S]*?<\/\1\s*>|<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi,
  )) {
    if (match[2] === undefined) continue;
    const css = match[2].trim();
    if (css !== "") parts.push(css);
  }
  return parts.join("\n");
}

export interface ExtractedAnswerSection {
  answerHtml: string;
  answerHash: string;
  stylesCss: string;
}

/**
 * Extracts the inner HTML of the top <h2>Answer</h2> section, excluding a trailing section-divider <hr>
 * right before the next <h2>. Returns null when the section is absent or empty.
 */
export function extractAnswerSection(content: string): ExtractedAnswerSection | null {
  const masked = maskNonRendered(content);
  const markers = findMarkers(masked, content.length);
  const answerIndex = markers.findIndex((marker) => marker.tag === "h2" && marker.text.toLowerCase() === "answer");
  if (answerIndex < 0) return null;

  let sectionEnd = answerIndex + 1;
  while (markers[sectionEnd]!.tag !== "h2" && markers[sectionEnd]!.tag !== "end") sectionEnd++;

  const hasNextH2 = markers[sectionEnd]!.tag === "h2";
  const beforeEnd = sectionEnd - 1 > answerIndex ? markers[sectionEnd - 1]! : null;
  const trailingRule =
    hasNextH2 && beforeEnd?.tag === "hr" && masked.slice(beforeEnd.end, markers[sectionEnd]!.start).trim() === ""
      ? beforeEnd
      : null;

  const bodyStart = markers[answerIndex]!.end;
  const bodyEnd = (trailingRule ?? markers[sectionEnd]!).start;
  if (masked.slice(bodyStart, bodyEnd).trim() === "") return null;

  const answerHtml = content.slice(bodyStart, bodyEnd).trim();
  if (answerHtml === "") return null;

  const normalized = answerHtml.replace(/\r\n?/g, "\n").trim();
  const answerHash = createHash("sha256").update(normalized, "utf8").digest("hex");
  return {
    answerHtml,
    answerHash,
    stylesCss: extractStylesCss(content),
  };
}

/**
 * Removes any <h2>Running</h2> section and its adjacent section-divider <hr>.
 * Keeps everything else (including <style>, Specs, Answer, and For you) intact.
 */
export function stripRunningSection(content: string): string {
  let current = content;
  while (true) {
    const masked = maskNonRendered(current);
    const markers = findMarkers(masked, current.length);
    const onlyGap = (a: Marker, b: Marker): boolean => masked.slice(a.end, b.start).trim() === "";
    const runningIdx = markers.findIndex(
      (marker) => marker.tag === "h2" && marker.text.toLowerCase() === "running",
    );
    if (runningIdx < 0) return current;

    let sectionEnd = runningIdx + 1;
    while (markers[sectionEnd]!.tag !== "h2" && markers[sectionEnd]!.tag !== "end") sectionEnd++;

    const hasNextH2 = markers[sectionEnd]!.tag === "h2";
    let start = markers[runningIdx]!.start;
    const end = markers[sectionEnd]!.start;
    if (!hasNextH2) {
      const before = runningIdx > 0 ? markers[runningIdx - 1] : undefined;
      if (before?.tag === "hr" && onlyGap(before, markers[runningIdx]!)) {
        start = before.start;
      }
    }
    current = current.slice(0, start) + current.slice(end);
  }
}

function hasRenderedContent(html: string): boolean {
  const masked = maskNonRendered(html)
    .replace(/<!doctype\b[^>]*>/gi, "")
    .replace(/<head\b[\s\S]*?<\/head\s*>/gi, "")
    .replace(/<\/?(html|body)\b[^>]*>/gi, "");
  return masked.trim() !== "";
}

export interface ExtractedFullSnapshot {
  snapshotHash: string;
  fullHtml: string;
  doneJson: string;
  answerHtml: string;
  stylesCss: string;
  legacyAnswerHash: string | null;
}

/**
 * Extracts a full-panel snapshot for history storage.
 * Hashes everything outside <h2>Running</h2> (and its divider <hr>) when non-Running content is non-empty,
 * and uses a constant empty hash for Running-only documents so consecutive Running progress updates
 * update the open row in place without accumulating extra history entries.
 * Returns null only when the HTML file is empty/whitespace.
 */
export function extractFullSnapshot(content: string, done: readonly string[]): ExtractedFullSnapshot | null {
  if (content.trim() === "") return null;
  const stripped = stripRunningSection(content);
  const hashSource = hasRenderedContent(stripped) ? stripped : "";
  const normalized = hashSource.replace(/\r\n?/g, "\n").trim();
  const snapshotHash = createHash("sha256").update(normalized, "utf8").digest("hex");
  const legacyAnswer = extractAnswerSection(content);
  const normalizedDone = done.map(normalizeDoneEntry).filter((item) => item !== "");
  return {
    snapshotHash,
    fullHtml: content,
    doneJson: JSON.stringify(normalizedDone),
    answerHtml: legacyAnswer?.answerHtml ?? "",
    stylesCss: legacyAnswer?.stylesCss ?? extractStylesCss(content),
    legacyAnswerHash: legacyAnswer?.answerHash ?? null,
  };
}

const PROMPT_PREVIEW_MAX_CHARS = 240;

/** First non-empty line, whitespace-collapsed, trimmed, capped at PROMPT_PREVIEW_MAX_CHARS. */
export function formatPromptPreview(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const cleaned = headingKey(line);
    if (cleaned === "") continue;
    return cleaned.length > PROMPT_PREVIEW_MAX_CHARS
      ? `${cleaned.slice(0, PROMPT_PREVIEW_MAX_CHARS - 1).trimEnd()}…`
      : cleaned;
  }
  return null;
}

/**
 * Removes the "For you" topic whose <h3> text is `heading`, plus any divider <hr> that becomes redundant.
 * When no topic is left, removes the "For you" <h2> and its section divider <hr>.
 * Works on the source text, so the rest of the file keeps its formatting. Returns null when the topic is absent.
 */
function removeTopic(content: string, heading: string): string | null {
  const masked = maskNonRendered(content);
  const markers = findMarkers(masked, content.length);

  const onlyGap = (a: Marker, b: Marker): boolean => masked.slice(a.end, b.start).trim() === "";

  const forYou = markers.findIndex((marker) => marker.tag === "h2" && marker.text.toLowerCase() === "for you");
  if (forYou < 0) return null;
  let sectionEnd = forYou + 1;
  while (markers[sectionEnd]!.tag !== "h2" && markers[sectionEnd]!.tag !== "end") sectionEnd++;

  const topicIndices: number[] = [];
  for (let i = forYou + 1; i < sectionEnd; i++) {
    if (markers[i]!.tag === "h3") topicIndices.push(i);
  }
  const index = topicIndices.findIndex((i) => markers[i]!.text === heading);
  if (index < 0) return null;

  const hasNextH2 = markers[sectionEnd]!.tag === "h2";
  const beforeEnd = sectionEnd - 1 > forYou ? markers[sectionEnd - 1]! : null;
  const trailingRule = hasNextH2 && beforeEnd?.tag === "hr" && onlyGap(beforeEnd, markers[sectionEnd]!) ? beforeEnd : null;

  let start: number;
  let end: number;
  if (topicIndices.length > 1) {
    const markerIndex = topicIndices[index]!;
    start = markers[markerIndex]!.start;
    if (index < topicIndices.length - 1) {
      end = markers[topicIndices[index + 1]!]!.start;
    } else {
      const beforeTopic = markerIndex - 1 > forYou ? markers[markerIndex - 1]! : null;
      if (beforeTopic?.tag === "hr" && onlyGap(beforeTopic, markers[markerIndex]!)) {
        start = beforeTopic.start;
      }
      end = (trailingRule ?? markers[sectionEnd]!).start;
    }
  } else {
    start = markers[forYou]!.start;
    end = markers[sectionEnd]!.start;
    if (!hasNextH2) {
      const before = markers[forYou - 1];
      if (before?.tag === "hr" && onlyGap(before, markers[forYou]!)) {
        start = before.start;
        while (start > 0 && /\s/.test(content[start - 1]!)) start--;
      }
    }
  }
  return content.slice(0, start) + content.slice(end);
}

interface ListSpan {
  start: number;
  end: number;
}

interface LiSpan {
  start: number;
  end: number;
  innerStart: number;
  innerEnd: number;
  listIndex: number;
}

function findArtifactListItems(
  masked: string,
  bodyStart: number,
  bodyEnd: number,
): { lists: ListSpan[]; items: LiSpan[] } {
  const lists: ListSpan[] = [];
  const items: LiSpan[] = [];
  const tagRe = /<(\/?)(ul|ol|li)\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi;
  tagRe.lastIndex = bodyStart;

  let listDepth = 0;
  let currentListIndex = -1;
  let liDepth = 0;
  let openLi: { start: number; innerStart: number; listIndex: number } | null = null;

  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(masked)) !== null) {
    if (match.index >= bodyEnd) break;
    const isClose = match[1] === "/";
    const tag = match[2]!.toLowerCase();
    const tagStart = match.index;
    const tagEnd = tagStart + match[0].length;

    if (tag === "ul" || tag === "ol") {
      if (!isClose) {
        if (listDepth === 0) {
          currentListIndex = lists.length;
          lists.push({ start: tagStart, end: bodyEnd });
        }
        listDepth++;
      } else if (listDepth > 0) {
        if (listDepth === 1 && openLi !== null) {
          items.push({
            start: openLi.start,
            end: tagStart,
            innerStart: openLi.innerStart,
            innerEnd: tagStart,
            listIndex: openLi.listIndex,
          });
          openLi = null;
          liDepth = 0;
        }
        listDepth--;
        if (listDepth === 0 && currentListIndex >= 0) {
          lists[currentListIndex]!.end = tagEnd;
          currentListIndex = -1;
        }
      }
    } else if (tag === "li" && listDepth >= 1) {
      if (!isClose) {
        if (listDepth === 1) {
          if (openLi !== null) {
            items.push({
              start: openLi.start,
              end: tagStart,
              innerStart: openLi.innerStart,
              innerEnd: tagStart,
              listIndex: openLi.listIndex,
            });
          }
          openLi = { start: tagStart, innerStart: tagEnd, listIndex: currentListIndex };
          liDepth = 1;
        } else {
          liDepth++;
        }
      } else if (liDepth > 0) {
        if (listDepth === 1 && liDepth === 1 && openLi !== null) {
          items.push({
            start: openLi.start,
            end: tagEnd,
            innerStart: openLi.innerStart,
            innerEnd: tagStart,
            listIndex: openLi.listIndex,
          });
          openLi = null;
        }
        liDepth--;
      }
    }
  }

  if (openLi !== null) {
    items.push({
      start: openLi.start,
      end: bodyEnd,
      innerStart: openLi.innerStart,
      innerEnd: bodyEnd,
      listIndex: openLi.listIndex,
    });
  }

  return { lists, items };
}

function extractFirstAnchorHref(content: string, masked: string, start: number, end: number): string | null {
  const anchorRe = /<a\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
  const maskedSlice = masked.slice(start, end);
  for (const match of maskedSlice.matchAll(anchorRe)) {
    const rawAttrs = content.slice(start + match.index + 2, start + match.index + match[0].length - 1);
    const hrefMatch = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(rawAttrs);
    if (!hrefMatch) continue;
    const rawHref = hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "";
    const decodedHref = decodeHtmlEntities(rawHref);
    if (/^\s*javascript:/i.test(decodedHref)) continue;
    const normalized = normalizeArtifactHref(decodedHref);
    if (normalized !== "") return normalized;
  }
  return null;
}

function extractArtifactKeyFromLi(content: string, masked: string, start: number, end: number): string {
  const href = extractFirstAnchorHref(content, masked, start, end);
  if (href !== null) return artifactDoneKey(href);
  return artifactDoneKey(null, htmlText(masked.slice(start, end)));
}

function expandLineSpan(content: string, start: number, end: number): { start: number; end: number } {
  let lineStart = start;
  while (lineStart > 0 && (content[lineStart - 1] === " " || content[lineStart - 1] === "\t")) {
    lineStart--;
  }
  const atLineStart = lineStart === 0 || content[lineStart - 1] === "\n" || content[lineStart - 1] === "\r";
  let lineEnd = end;
  while (lineEnd < content.length && (content[lineEnd] === " " || content[lineEnd] === "\t")) {
    lineEnd++;
  }
  const hasNewlineAfter = content[lineEnd] === "\n" || content[lineEnd] === "\r";
  if (atLineStart && hasNewlineAfter) {
    const nlLen = content[lineEnd] === "\r" && content[lineEnd + 1] === "\n" ? 2 : 1;
    return { start: lineStart, end: lineEnd + nlLen };
  }
  return { start, end };
}

/**
 * Removes matching <li> item(s) inside <h2>Artifacts</h2> whose key equals `key` ("artifact:<normalizedHref>",
 * falling back to normalized <li> text when no <a> is present). When no <li> remains in <h2>Artifacts</h2>,
 * removes the whole section and its adjacent section-divider <hr>. Returns null when no item matches.
 */
export function removeArtifact(content: string, key: string): string | null {
  const trimmed = key.trim();
  const targetKey = trimmed.startsWith(ARTIFACT_DONE_PREFIX)
    ? normalizeDoneEntry(trimmed)
    : artifactDoneKey(trimmed);
  if (!targetKey.startsWith(ARTIFACT_DONE_PREFIX) || targetKey === ARTIFACT_DONE_PREFIX) return null;

  const masked = maskNonRendered(content);
  const markers = findMarkers(masked, content.length);
  const onlyGap = (a: Marker, b: Marker): boolean => masked.slice(a.end, b.start).trim() === "";

  const artifactsIdx = markers.findIndex(
    (marker) => marker.tag === "h2" && marker.text.toLowerCase() === "artifacts",
  );
  if (artifactsIdx < 0) return null;

  let sectionEnd = artifactsIdx + 1;
  while (markers[sectionEnd]!.tag !== "h2" && markers[sectionEnd]!.tag !== "end") sectionEnd++;

  const hasNextH2 = markers[sectionEnd]!.tag === "h2";
  const beforeEnd = sectionEnd - 1 > artifactsIdx ? markers[sectionEnd - 1]! : null;
  const trailingRule =
    hasNextH2 && beforeEnd?.tag === "hr" && onlyGap(beforeEnd, markers[sectionEnd]!) ? beforeEnd : null;

  const bodyStart = markers[artifactsIdx]!.end;
  const bodyEnd = (trailingRule ?? markers[sectionEnd]!).start;
  const { lists, items } = findArtifactListItems(masked, bodyStart, bodyEnd);
  if (items.length === 0) return null;

  const matching = items.filter(
    (item) => extractArtifactKeyFromLi(content, masked, item.innerStart, item.innerEnd) === targetKey,
  );
  if (matching.length === 0) return null;

  if (matching.length === items.length) {
    let start = markers[artifactsIdx]!.start;
    const end = markers[sectionEnd]!.start;
    if (!hasNextH2) {
      const before = markers[artifactsIdx - 1];
      if (before?.tag === "hr" && onlyGap(before, markers[artifactsIdx]!)) {
        start = before.start;
        while (start > 0 && /\s/.test(content[start - 1]!)) start--;
      }
    }
    return content.slice(0, start) + content.slice(end);
  }

  const totalByList = new Map<number, number>();
  const matchedByList = new Map<number, number>();
  for (const item of items) totalByList.set(item.listIndex, (totalByList.get(item.listIndex) ?? 0) + 1);
  for (const item of matching) matchedByList.set(item.listIndex, (matchedByList.get(item.listIndex) ?? 0) + 1);

  const spans: Array<{ start: number; end: number }> = [];
  const removedLists = new Set<number>();
  for (const [listIndex, matchedCount] of matchedByList) {
    if (matchedCount === totalByList.get(listIndex)) {
      removedLists.add(listIndex);
      const list = lists[listIndex]!;
      spans.push(expandLineSpan(content, list.start, list.end));
    }
  }
  for (const item of matching) {
    if (removedLists.has(item.listIndex)) continue;
    spans.push(expandLineSpan(content, item.start, item.end));
  }

  spans.sort((a, b) => b.start - a.start);
  let next = content;
  for (const span of spans) {
    next = next.slice(0, span.start) + next.slice(span.end);
  }
  return next;
}

type AnswerKind = keyof typeof ANSWER_FILES;
type ReadFile = Awaited<ReturnType<BbPluginApi["sdk"]["files"]["read"]>>;

function parseDoneList(content: string | null): string[] {
  if (content === null) return [];
  try {
    const value: unknown = JSON.parse(content);
    return Array.isArray(value)
      ? value
          .filter((item): item is string => typeof item === "string")
          .map(normalizeDoneEntry)
          .filter((item) => item !== "")
      : [];
  } catch {
    return [];
  }
}

/** The entries in answer-done.json; an unreadable file counts as an empty list. */
function doneList(file: ReadFile | null): string[] {
  if (file === null || file.contentEncoding !== "utf8") return [];
  return parseDoneList(file.content);
}

function httpStatus(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : null;
}

const LOCATION_TTL_MS = 60_000;
const UNAVAILABLE_LOCATION_TTL_MS = 2_000;
const REMOTE_READ_TTL_MS = 2_000;
const LOCAL_HOSTS_TTL_MS = 300_000;
const ACTIVE_PUBLISH_THROTTLE_MS = 2_500;
const IN_FLIGHT_RETRY_MS = 50;
const MAX_CACHED_THREADS = 200;
const DEFAULT_HISTORY_LIMIT = 20;
const PROMPT_PREVIEW_PAGE_SIZE = 20;
const PROMPT_PREVIEW_MAX_PAGES = 5;

export const HISTORY_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS answer_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    answer_hash TEXT NOT NULL,
    answer_html TEXT NOT NULL,
    styles_css TEXT NOT NULL,
    prompt_preview TEXT,
    recorded_at_ms INTEGER NOT NULL,
    finalized INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_answer_history_thread_id ON answer_history (thread_id, id DESC)`,
  `ALTER TABLE answer_history ADD COLUMN full_html TEXT`,
  `ALTER TABLE answer_history ADD COLUMN done_json TEXT`,
  `ALTER TABLE answer_history ADD COLUMN baseline_hash TEXT`,
];

type HistoryDatabase = ReturnType<BbPluginApi["storage"]["database"]>;

interface HistoryTopRow {
  id: number;
  answer_hash: string;
  baseline_hash: string | null;
  full_html: string | null;
  done_json: string | null;
  finalized: number;
}

interface HistorySummaryRow {
  count: number;
  prompt_count: number;
  latest_id: number;
  latest_hash: string;
  latest_recorded_at_ms: number;
  latest_is_full: number;
  latest_full_len: number;
  latest_done_len: number;
}

interface HistoryEntryRow {
  id: number;
  answer_html: string;
  styles_css: string;
  full_html: string | null;
  done_json: string | null;
  prompt_preview: string | null;
  recorded_at_ms: number;
}

function parseDoneJson(doneJson: string | null): string[] {
  return parseDoneList(doneJson);
}

export function createHistoryStore(db: HistoryDatabase) {
  const stmtLatest = db.prepare<[string], HistoryTopRow>(
    `SELECT id, answer_hash, baseline_hash, full_html, done_json, finalized FROM answer_history WHERE thread_id = ? ORDER BY id DESC LIMIT 1`,
  );
  const stmtSummary = db.prepare<[string, string, string], HistorySummaryRow>(
    `SELECT
       (SELECT COUNT(*) FROM answer_history WHERE thread_id = ?) AS count,
       (SELECT COUNT(*) FROM answer_history WHERE thread_id = ? AND prompt_preview IS NOT NULL) AS prompt_count,
       id AS latest_id,
       answer_hash AS latest_hash,
       recorded_at_ms AS latest_recorded_at_ms,
       CASE WHEN full_html IS NOT NULL THEN 1 ELSE 0 END AS latest_is_full,
       LENGTH(COALESCE(full_html, '')) AS latest_full_len,
       LENGTH(COALESCE(done_json, '')) AS latest_done_len
     FROM answer_history
     WHERE thread_id = ?
     ORDER BY id DESC
     LIMIT 1`,
  );
  const stmtInsert = db.prepare<
    [string, string, string, string, string, string, string | null, number, number]
  >(
    `INSERT INTO answer_history (
      thread_id, answer_hash, answer_html, styles_css, full_html, done_json, prompt_preview, recorded_at_ms, finalized
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const stmtUpdateOpen = db.prepare<[string, string, string, string, string, number, number]>(
    `UPDATE answer_history
     SET answer_hash = ?, baseline_hash = NULL, answer_html = ?, styles_css = ?, full_html = ?, done_json = ?, recorded_at_ms = ?
     WHERE id = ?`,
  );
  const stmtSetBaselineHash = db.prepare<[string, number]>(
    `UPDATE answer_history SET baseline_hash = ? WHERE id = ?`,
  );
  const stmtBackfillLegacy = db.prepare<[string, string, string, string, number]>(
    `UPDATE answer_history
     SET answer_hash = ?, full_html = ?, done_json = ?, styles_css = ?
     WHERE id = ?`,
  );
  const stmtUpdatePromptPreview = db.prepare<[string, number, string]>(
    `UPDATE answer_history SET prompt_preview = ? WHERE id = ? AND thread_id = ? AND prompt_preview IS NULL`,
  );
  const stmtFinalizeThread = db.prepare<[string]>(
    `UPDATE answer_history SET finalized = 1 WHERE thread_id = ? AND finalized = 0`,
  );
  const stmtPruneThread = db.prepare<[string, string, number]>(
    `DELETE FROM answer_history
     WHERE thread_id = ?
       AND id NOT IN (SELECT id FROM answer_history WHERE thread_id = ? ORDER BY id DESC LIMIT ?)`,
  );
  const stmtDeleteThread = db.prepare<[string]>(`DELETE FROM answer_history WHERE thread_id = ?`);
  const stmtListLatest = db.prepare<[string, number], HistoryEntryRow>(
    `SELECT id, answer_html, styles_css, full_html, done_json, prompt_preview, recorded_at_ms
     FROM answer_history
     WHERE thread_id = ?
     ORDER BY id DESC
     LIMIT ?`,
  );
  const stmtListBefore = db.prepare<[string, number, number], HistoryEntryRow>(
    `SELECT id, answer_html, styles_css, full_html, done_json, prompt_preview, recorded_at_ms
     FROM answer_history
     WHERE thread_id = ? AND id < ?
     ORDER BY id DESC
     LIMIT ?`,
  );
  const insertAndPrune = db.transaction(
    (
      threadId: string,
      snapshot: ExtractedFullSnapshot,
      recordedAtMs: number,
    ): number => {
      stmtFinalizeThread.run(threadId);
      const info = stmtInsert.run(
        threadId,
        snapshot.snapshotHash,
        snapshot.answerHtml,
        snapshot.stylesCss,
        snapshot.fullHtml,
        snapshot.doneJson,
        null,
        recordedAtMs,
        0,
      );
      stmtPruneThread.run(threadId, threadId, MAX_HISTORY_PER_THREAD);
      return Number(info.lastInsertRowid);
    },
  );

  function recordSnapshot(
    threadId: string,
    content: string,
    done: readonly string[],
    modifiedAtMs: number | null,
  ): number | null {
    const snapshot = extractFullSnapshot(content, done);
    if (snapshot === null) return null;
    const recordedAtMs = modifiedAtMs !== null && modifiedAtMs > 0 ? modifiedAtMs : Date.now();
    const latest = stmtLatest.get(threadId);

    if (latest !== undefined && latest.full_html === null) {
      if (snapshot.legacyAnswerHash !== null && latest.answer_hash === snapshot.legacyAnswerHash) {
        stmtBackfillLegacy.run(
          snapshot.snapshotHash,
          snapshot.fullHtml,
          snapshot.doneJson,
          snapshot.stylesCss,
          latest.id,
        );
        return null;
      }
      return insertAndPrune(threadId, snapshot, recordedAtMs);
    }

    if (
      latest !== undefined &&
      latest.baseline_hash !== null &&
      latest.baseline_hash === snapshot.snapshotHash
    ) {
      return null;
    }

    if (latest !== undefined && latest.answer_hash === snapshot.snapshotHash) {
      if (
        latest.finalized === 0 &&
        (latest.baseline_hash !== null ||
          latest.full_html !== snapshot.fullHtml ||
          latest.done_json !== snapshot.doneJson)
      ) {
        stmtUpdateOpen.run(
          snapshot.snapshotHash,
          snapshot.answerHtml,
          snapshot.stylesCss,
          snapshot.fullHtml,
          snapshot.doneJson,
          recordedAtMs,
          latest.id,
        );
      }
      return null;
    }

    // Replace an open Running-only placeholder row in place once real content arrives in the same turn.
    if (
      latest !== undefined &&
      latest.finalized === 0 &&
      latest.full_html !== null &&
      !hasRenderedContent(stripRunningSection(latest.full_html))
    ) {
      stmtUpdateOpen.run(
        snapshot.snapshotHash,
        snapshot.answerHtml,
        snapshot.stylesCss,
        snapshot.fullHtml,
        snapshot.doneJson,
        recordedAtMs,
        latest.id,
      );
      return null;
    }

    return insertAndPrune(threadId, snapshot, recordedAtMs);
  }

  const recordDoneBaseline = db.transaction(
    (
      threadId: string,
      preDoneContent: string,
      preDoneDone: readonly string[],
      preDoneModifiedAtMs: number | null,
      postDoneContent: string,
    ): number | null => {
      const insertedId = recordSnapshot(threadId, preDoneContent, preDoneDone, preDoneModifiedAtMs);
      const postDoneSnapshot = extractFullSnapshot(postDoneContent, []);
      if (postDoneSnapshot !== null) {
        const latest = stmtLatest.get(threadId);
        if (latest !== undefined) {
          stmtSetBaselineHash.run(postDoneSnapshot.snapshotHash, latest.id);
        }
      }
      return insertedId;
    },
  );

  return {
    recordSnapshot,
    recordDoneBaseline,

    updatePromptPreview(threadId: string, rowId: number, preview: string): boolean {
      const info = stmtUpdatePromptPreview.run(preview, rowId, threadId);
      return info.changes > 0;
    },

    finalize(threadId: string): void {
      stmtFinalizeThread.run(threadId);
    },

    deleteThread(threadId: string): void {
      stmtDeleteThread.run(threadId);
    },

    getSummary(threadId: string): {
      historyCount: number;
      latestHistoryId: number | null;
      historyVersion: string;
    } {
      try {
        const row = stmtSummary.get(threadId, threadId, threadId);
        if (row === undefined) {
          return { historyCount: 0, latestHistoryId: null, historyVersion: "0:0" };
        }
        return {
          historyCount: row.count,
          latestHistoryId: row.latest_id,
          historyVersion: `${row.count}:${row.latest_id}:${row.latest_hash.slice(0, 16)}:${row.latest_recorded_at_ms}:${row.prompt_count}:${row.latest_is_full}:${row.latest_full_len}:${row.latest_done_len}`,
        };
      } catch {
        return { historyCount: 0, latestHistoryId: null, historyVersion: "0:0" };
      }
    },

    list(
      threadId: string,
      limit: number,
      beforeId: number | null,
    ): { entries: HistoryEntry[]; hasMore: boolean } {
      const rows =
        beforeId === null
          ? stmtListLatest.all(threadId, limit + 1)
          : stmtListBefore.all(threadId, beforeId, limit + 1);
      const hasMore = rows.length > limit;
      const entries: HistoryEntry[] = rows.slice(0, limit).map((row) =>
        row.full_html === null
          ? {
              id: row.id,
              html: `<h2>Answer</h2>\n${row.answer_html}`,
              stylesCss: row.styles_css,
              done: [],
              isFullSnapshot: false,
              promptPreview: row.prompt_preview,
              recordedAtMs: row.recorded_at_ms,
            }
          : {
              id: row.id,
              html: row.full_html,
              stylesCss: "",
              done: parseDoneJson(row.done_json),
              isFullSnapshot: true,
              promptPreview: row.prompt_preview,
              recordedAtMs: row.recorded_at_ms,
            },
      );
      return { entries, hasMore };
    },
  };
}

interface FileStatKey {
  mtimeMs: number;
  size: number;
}

interface LocationCacheEntry {
  storageRootPath: string;
  storageHostId: string;
  threadHostId: string | null;
  expiresAt: number;
  unavailable?: false;
}

interface UnavailableLocationEntry {
  unavailable: true;
  expiresAt: number;
}

type CachedLocation = LocationCacheEntry | UnavailableLocationEntry;

type FileSnapshot =
  | { kind: "none" }
  | {
      kind: AnswerKind;
      baseVersion: string;
      modifiedAtMs: number | null;
      content: string;
      baseUrl: string;
      storageRootPath: string;
      hostId: string;
      done: string[];
    };

interface LocalStatStamp {
  markdown: FileStatKey | null;
  html: FileStatKey | null;
  done: FileStatKey | null;
}

interface CachedRead {
  snapshot: FileSnapshot;
  expiresAt: number;
  localStamp?: LocalStatStamp;
}

function sameFileStat(a: FileStatKey | null, b: FileStatKey | null): boolean {
  if (a === null || b === null) return a === b;
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function sameLocalStamp(a: LocalStatStamp, b: LocalStatStamp): boolean {
  return (
    sameFileStat(a.markdown, b.markdown) &&
    sameFileStat(a.html, b.html) &&
    sameFileStat(a.done, b.done)
  );
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_CACHED_THREADS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

async function statLocalFile(filePath: string): Promise<FileStatKey | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return null;
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

async function readLocalFile(filePath: string, info: FileStatKey): Promise<{
  content: string;
  sha256: string;
  sizeBytes: number;
  modifiedAtMs: number;
  isUtf8: boolean;
}> {
  const bytes = await readFile(filePath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  let content = "";
  let isUtf8 = true;
  if (bytes.byteLength <= MAX_BYTES) {
    try {
      content = utf8Decoder.decode(bytes);
    } catch {
      isUtf8 = false;
    }
  }
  return {
    content,
    sha256,
    sizeBytes: bytes.byteLength,
    modifiedAtMs: Math.floor(info.mtimeMs),
    isUtf8,
  };
}

function doneListFromContent(content: string | null): string[] {
  return parseDoneList(content);
}

export default async function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, HISTORY_MIGRATIONS);
  const historyStore = createHistoryStore(db);

  const locationCache = new Map<string, CachedLocation>();
  const readCache = new Map<string, CachedRead>();
  const inFlightReads = new Map<string, Promise<FileSnapshot>>();
  const readGeneration = new Map<string, number>();
  const turnEpoch = new Map<string, number>();
  const lastActivePublish = new Map<string, number>();
  const activeCaptureTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const historyLocks = new Map<string, Promise<void>>();
  let nextReadGeneration = 1;

  function clearActiveCaptureTimer(threadId: string): void {
    const timer = activeCaptureTimers.get(threadId);
    if (timer !== undefined) {
      clearTimeout(timer);
      activeCaptureTimers.delete(threadId);
    }
  }

  function withHistoryLock<T>(threadId: string, fn: () => Promise<T> | T): Promise<T> {
    const previous = historyLocks.get(threadId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    historyLocks.set(threadId, tail);
    void tail.finally(() => {
      if (historyLocks.get(threadId) === tail) historyLocks.delete(threadId);
    });
    return run;
  }

  async function latestUserPromptPreview(threadId: string): Promise<string | null> {
    try {
      let beforeSeq: string | undefined;
      for (let page = 0; page < PROMPT_PREVIEW_MAX_PAGES; page++) {
        const events = await bb.sdk.threads.events.list({
          threadId,
          types: ["client/turn/requested"],
          order: "desc",
          limit: String(PROMPT_PREVIEW_PAGE_SIZE),
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        });
        if (events.length === 0) return null;
        for (const event of events) {
          if (event.type !== "client/turn/requested") continue;
          if (event.data.initiator !== "user") continue;
          for (const block of event.data.input) {
            if (block.type !== "text" || block.visibility === "agent-only") continue;
            const preview = formatPromptPreview(block.text);
            if (preview !== null) return preview;
          }
        }
        if (events.length < PROMPT_PREVIEW_PAGE_SIZE) return null;
        const minSeq = events.reduce((min, event) => (event.seq < min ? event.seq : min), events[0]!.seq);
        if (minSeq <= 1) return null;
        beforeSeq = String(minSeq);
      }
      return null;
    } catch {
      return null;
    }
  }

  async function backfillPromptPreview(threadId: string, rowId: number): Promise<void> {
    const preview = await latestUserPromptPreview(threadId);
    if (preview === null) return;
    try {
      const updated = await withHistoryLock(threadId, () =>
        historyStore.updatePromptPreview(threadId, rowId, preview),
      );
      if (updated) publishChanged(threadId);
    } catch {
      // Ignore closed database handles during plugin reload.
    }
  }

  async function recordAnswerHistory(
    threadId: string,
    content: string,
    done: readonly string[],
    modifiedAtMs: number | null,
    generation: number,
  ): Promise<void> {
    if ((readGeneration.get(threadId) ?? 0) !== generation) return;
    try {
      const insertedId = await withHistoryLock(threadId, () => {
        if ((readGeneration.get(threadId) ?? 0) !== generation) return null;
        return historyStore.recordSnapshot(threadId, content, done, modifiedAtMs);
      });
      if (insertedId !== null) {
        void backfillPromptPreview(threadId, insertedId);
      }
    } catch {
      // History capture must never break rendering the live Answer pane.
    }
  }

  function finalizeHistory(threadId: string): Promise<void> {
    return withHistoryLock(threadId, () => {
      historyStore.finalize(threadId);
    });
  }

  function deleteHistory(threadId: string): Promise<void> {
    return withHistoryLock(threadId, () => {
      historyStore.deleteThread(threadId);
    });
  }

  const hostname = os.hostname();
  let localHostIds: { ids: Set<string>; expiresAt: number } | null = null;
  let localHostIdsInFlight: Promise<Set<string>> | null = null;

  async function isLocalHost(hostId: string): Promise<boolean> {
    const now = Date.now();
    if (localHostIds !== null && now < localHostIds.expiresAt) {
      return localHostIds.ids.has(hostId);
    }
    if (localHostIdsInFlight === null) {
      localHostIdsInFlight = bb.sdk.hosts
        .list()
        .then((hosts) => {
          const ids = new Set(
            hosts
              .filter((host) => host.machineProviderId === null && host.name === hostname)
              .map((host) => host.id),
          );
          localHostIds = { ids, expiresAt: Date.now() + LOCAL_HOSTS_TTL_MS };
          return ids;
        })
        .catch(() => new Set<string>())
        .finally(() => {
          localHostIdsInFlight = null;
        });
    }
    return (await localHostIdsInFlight).has(hostId);
  }

  function invalidateRead(threadId: string): void {
    setBounded(readGeneration, threadId, nextReadGeneration++);
    readCache.delete(threadId);
    inFlightReads.delete(threadId);
  }

  function evictThread(threadId: string): void {
    clearActiveCaptureTimer(threadId);
    setBounded(readGeneration, threadId, nextReadGeneration++);
    locationCache.delete(threadId);
    readCache.delete(threadId);
    inFlightReads.delete(threadId);
    lastActivePublish.delete(threadId);
    turnEpoch.delete(threadId);
  }

  async function getLocation(threadId: string): Promise<LocationCacheEntry | null> {
    const now = Date.now();
    const cached = locationCache.get(threadId);
    if (cached !== undefined && now < cached.expiresAt) {
      return cached.unavailable ? null : cached;
    }
    try {
      const { storageRootPath, hostId } = await bb.sdk.threads.storageLocation({ threadId });
      const entry: LocationCacheEntry = {
        storageRootPath,
        storageHostId: hostId,
        threadHostId: null,
        expiresAt: Date.now() + LOCATION_TTL_MS,
      };
      setBounded(locationCache, threadId, entry);
      return entry;
    } catch (error) {
      const status = httpStatus(error);
      // A provisioning or archived environment temporarily has no storage location.
      if (status === 404 || status === 409) {
        setBounded(locationCache, threadId, {
          unavailable: true,
          expiresAt: Date.now() + UNAVAILABLE_LOCATION_TTL_MS,
        });
        return null;
      }
      throw error;
    }
  }

  async function readIfPresent(
    rootPath: string,
    hostId: string,
    file: string,
  ): Promise<ReadFile | null> {
    try {
      return await bb.sdk.files.read({ path: path.join(rootPath, file), rootPath, hostId });
    } catch (error) {
      if (httpStatus(error) === 404) return null;
      throw error;
    }
  }

  /**
   * Writes `change(file)` to the file unless it returns null. The agent can write the file at the same
   * time, so the write checks the SHA-256 that was read, and reads again on a conflict.
   */
  async function updateFile(
    rootPath: string,
    hostId: string,
    file: string,
    change: (current: ReadFile | null) => string | null,
  ): Promise<{ wrote: boolean; before: ReadFile | null; after: string | null }> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await readIfPresent(rootPath, hostId, file);
      const content = change(current);
      if (content === null) {
        return { wrote: false, before: current, after: null };
      }
      const result = await bb.sdk.files.write({
        path: path.join(rootPath, file),
        rootPath,
        hostId,
        content,
        createParents: false,
        expectedSha256: current?.sha256 ?? null,
      });
      if (result.outcome === "written") {
        return { wrote: true, before: current, after: content };
      }
    }
    throw new Error(`${file} kept changing; try again.`);
  }

  /** The host of the thread's environment, or the storage host when the thread has no environment. */
  async function resolveThreadHostId(threadId: string, location: LocationCacheEntry): Promise<string> {
    if (location.threadHostId !== null) return location.threadHostId;
    const thread = await bb.sdk.threads.get({ threadId, include: "environment" });
    const environment = "environment" in thread ? thread.environment : null;
    const hostId = (environment as { hostId?: unknown } | null)?.hostId;
    const resolved = typeof hostId === "string" ? hostId : location.storageHostId;
    location.threadHostId = resolved;
    return resolved;
  }

  async function statLocalStamp(storageRootPath: string): Promise<LocalStatStamp> {
    const [markdown, html, done] = await Promise.all([
      statLocalFile(path.join(storageRootPath, ANSWER_FILES.markdown)),
      statLocalFile(path.join(storageRootPath, ANSWER_FILES.html)),
      statLocalFile(path.join(storageRootPath, DONE_FILE)),
    ]);
    return { markdown, html, done };
  }

  async function loadSnapshotLocal(
    threadId: string,
    location: LocationCacheEntry,
    generation: number,
  ): Promise<FileSnapshot> {
    const stamp = await statLocalStamp(location.storageRootPath);
    const cached = readCache.get(threadId);
    if (cached?.localStamp !== undefined && sameLocalStamp(cached.localStamp, stamp)) {
      return cached.snapshot;
    }
    const candidates: Array<readonly [AnswerKind, FileStatKey]> = [];
    if (stamp.markdown !== null) candidates.push(["markdown", stamp.markdown]);
    if (stamp.html !== null) candidates.push(["html", stamp.html]);
    if (candidates.length === 0) {
      const snapshot: FileSnapshot = { kind: "none" };
      if ((readGeneration.get(threadId) ?? 0) === generation) {
        setBounded(readCache, threadId, { snapshot, expiresAt: Infinity, localStamp: stamp });
      }
      return snapshot;
    }
    const [kind, fileStat] = candidates.reduce((a, b) => (b[1].mtimeMs > a[1].mtimeMs ? b : a));
    if (fileStat.size > MAX_BYTES) throw new Error(`${ANSWER_FILES[kind]} is larger than 5 MiB.`);
    const [file, doneFile, hostId] = await Promise.all([
      readLocalFile(path.join(location.storageRootPath, ANSWER_FILES[kind]), fileStat),
      stamp.done !== null && stamp.done.size <= MAX_BYTES
        ? readLocalFile(path.join(location.storageRootPath, DONE_FILE), stamp.done)
        : Promise.resolve(null),
      resolveThreadHostId(threadId, location),
    ]);
    if (file.sizeBytes > MAX_BYTES) throw new Error(`${ANSWER_FILES[kind]} is larger than 5 MiB.`);
    if (!file.isUtf8) throw new Error(`${ANSWER_FILES[kind]} is not UTF-8 text.`);
    const done = doneListFromContent(doneFile?.isUtf8 ? doneFile.content : null);
    if (kind === "html" && (readGeneration.get(threadId) ?? 0) === generation) {
      await recordAnswerHistory(threadId, file.content, done, file.modifiedAtMs, generation);
    }
    const snapshot: FileSnapshot = {
      kind,
      baseVersion: `${file.sha256}:${doneFile?.sha256 ?? ""}`,
      modifiedAtMs: file.modifiedAtMs,
      content: file.content,
      baseUrl: `/api/v1/threads/${encodeURIComponent(threadId)}/thread-storage/files/`,
      storageRootPath: location.storageRootPath,
      hostId,
      done,
    };
    if ((readGeneration.get(threadId) ?? 0) === generation) {
      setBounded(readCache, threadId, { snapshot, expiresAt: Infinity, localStamp: stamp });
    }
    return snapshot;
  }

  async function loadSnapshotRemote(
    threadId: string,
    location: LocationCacheEntry,
    generation: number,
  ): Promise<FileSnapshot> {
    const cached = readCache.get(threadId);
    if (cached !== undefined && cached.localStamp === undefined && Date.now() < cached.expiresAt) {
      return cached.snapshot;
    }
    const { storageRootPath, storageHostId } = location;
    const [markdown, html, doneFile] = await Promise.all([
      readIfPresent(storageRootPath, storageHostId, ANSWER_FILES.markdown),
      readIfPresent(storageRootPath, storageHostId, ANSWER_FILES.html),
      readIfPresent(storageRootPath, storageHostId, DONE_FILE),
    ]);
    // When both files exist, the one written last is the answer.
    const candidates = (
      [
        ["markdown", markdown],
        ["html", html],
      ] as const
    ).filter((entry): entry is readonly [AnswerKind, ReadFile] => entry[1] !== null);
    if (candidates.length === 0) {
      const snapshot: FileSnapshot = { kind: "none" };
      if ((readGeneration.get(threadId) ?? 0) === generation) {
        setBounded(readCache, threadId, { snapshot, expiresAt: Date.now() + REMOTE_READ_TTL_MS });
      }
      return snapshot;
    }
    const [kind, file] = candidates.reduce((a, b) =>
      (b[1].modifiedAtMs ?? 0) > (a[1].modifiedAtMs ?? 0) ? b : a,
    );
    if (file.contentEncoding !== "utf8") throw new Error(`${ANSWER_FILES[kind]} is not UTF-8 text.`);
    if (file.sizeBytes > MAX_BYTES) throw new Error(`${ANSWER_FILES[kind]} is larger than 5 MiB.`);
    const done = doneList(doneFile);
    if (kind === "html" && (readGeneration.get(threadId) ?? 0) === generation) {
      await recordAnswerHistory(threadId, file.content, done, file.modifiedAtMs ?? null, generation);
    }
    const snapshot: FileSnapshot = {
      kind,
      baseVersion: `${file.sha256}:${doneFile?.sha256 ?? ""}`,
      modifiedAtMs: file.modifiedAtMs ?? null,
      content: file.content,
      baseUrl: `/api/v1/threads/${encodeURIComponent(threadId)}/thread-storage/files/`,
      storageRootPath,
      hostId: await resolveThreadHostId(threadId, location),
      done,
    };
    if ((readGeneration.get(threadId) ?? 0) === generation) {
      setBounded(readCache, threadId, { snapshot, expiresAt: Date.now() + REMOTE_READ_TTL_MS });
    }
    return snapshot;
  }

  async function loadSnapshot(threadId: string): Promise<FileSnapshot> {
    const existing = inFlightReads.get(threadId);
    if (existing !== undefined) return existing;
    const generation = readGeneration.get(threadId) ?? 0;
    const promise = (async (): Promise<FileSnapshot> => {
      const location = await getLocation(threadId);
      if (location === null) return { kind: "none" };
      if (await isLocalHost(location.storageHostId)) {
        return loadSnapshotLocal(threadId, location, generation);
      }
      return loadSnapshotRemote(threadId, location, generation);
    })().finally(() => {
      if (inFlightReads.get(threadId) === promise) inFlightReads.delete(threadId);
    });
    inFlightReads.set(threadId, promise);
    return promise;
  }

  function publishChanged(threadId: string): void {
    try {
      bb.realtime.publish("answer-changed", { threadId });
    } catch {
      // Ignore stale handles during plugin reload.
    }
  }

  async function onTurnEnded(threadId: string): Promise<void> {
    const epochAtEnd = turnEpoch.get(threadId) ?? 0;
    clearActiveCaptureTimer(threadId);
    invalidateRead(threadId);
    try {
      await loadSnapshot(threadId);
    } catch {
      // Ignore unavailable or oversized answer files during background capture.
    }
    // Skip finalizing if a newer turn started while reading, so Turn 1 cannot finalize Turn 2's draft row.
    if ((turnEpoch.get(threadId) ?? 0) === epochAtEnd) {
      clearActiveCaptureTimer(threadId);
      try {
        await finalizeHistory(threadId);
      } catch {
        // Ignore closed database handles during plugin reload.
      }
    }
    publishChanged(threadId);
  }

  bb.events.on("thread.idle", ({ thread }) => {
    void onTurnEnded(thread.id);
  });

  bb.events.on("thread.failed", ({ thread }) => {
    void onTurnEnded(thread.id);
  });

  bb.events.on("thread.active", ({ thread }) => {
    setBounded(turnEpoch, thread.id, (turnEpoch.get(thread.id) ?? 0) + 1);
    invalidateRead(thread.id);
    void finalizeHistory(thread.id).catch(() => {});
  });

  bb.events.on("thread.archived", ({ thread }) => {
    evictThread(thread.id);
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    evictThread(thread.id);
    void deleteHistory(thread.id).catch(() => {});
  });

  async function captureAndPublish(threadId: string): Promise<void> {
    clearActiveCaptureTimer(threadId);
    invalidateRead(threadId);
    try {
      await loadSnapshot(threadId);
    } catch {
      // Ignore unavailable or oversized answer files during background capture.
    }
    publishChanged(threadId);
  }

  function scheduleTrailingCapture(threadId: string, delayMs: number): void {
    if (activeCaptureTimers.has(threadId)) return;
    const timer = setTimeout(() => {
      activeCaptureTimers.delete(threadId);
      void runActiveCapture(threadId);
    }, Math.max(0, delayMs));
    timer.unref?.();
    activeCaptureTimers.set(threadId, timer);
  }

  async function runActiveCapture(threadId: string): Promise<void> {
    const location = locationCache.get(threadId);
    const cached = readCache.get(threadId);
    if (location !== undefined && !location.unavailable && cached?.localStamp !== undefined) {
      try {
        const stamp = await statLocalStamp(location.storageRootPath);
        if (sameLocalStamp(cached.localStamp, stamp)) return;
        setBounded(lastActivePublish, threadId, Date.now());
        await captureAndPublish(threadId);
        return;
      } catch {
        // Fall through to throttled capture if stat fails.
      }
    }
    const now = Date.now();
    const last = lastActivePublish.get(threadId);
    const remainingMs = last === undefined ? 0 : ACTIVE_PUBLISH_THROTTLE_MS - (now - last);
    if (inFlightReads.has(threadId) || remainingMs > 0) {
      scheduleTrailingCapture(
        threadId,
        Math.max(remainingMs, inFlightReads.has(threadId) ? IN_FLIGHT_RETRY_MS : 1),
      );
      return;
    }
    setBounded(lastActivePublish, threadId, now);
    await captureAndPublish(threadId);
  }

  bb.events.on("experimental_thread.events", async ({ thread }) => {
    await runActiveCapture(thread.id);
  });

  async function applyDismissal(
    threadId: string,
    doneEntry: string,
    removeFromHtml: (content: string) => string | null,
  ): Promise<void> {
    const { storageRootPath, hostId } = await bb.sdk.threads.storageLocation({ threadId });
    const insertedId = await withHistoryLock(threadId, async () => {
      const preDoneFile = await readIfPresent(storageRootPath, hostId, DONE_FILE);
      const preDone = doneList(preDoneFile);
      const htmlResult = await updateFile(storageRootPath, hostId, ANSWER_FILES.html, (file) =>
        file === null || file.contentEncoding !== "utf8" ? null : removeFromHtml(file.content),
      );
      if (!htmlResult.wrote || htmlResult.before === null || htmlResult.after === null) {
        return null;
      }
      invalidateRead(threadId);
      try {
        return historyStore.recordDoneBaseline(
          threadId,
          htmlResult.before.content,
          preDone,
          htmlResult.before.modifiedAtMs ?? null,
          htmlResult.after,
        );
      } catch {
        // History capture must never break marking an item as done or dismissed.
        return null;
      }
    });
    if (insertedId !== null) {
      void backfillPromptPreview(threadId, insertedId);
    }
    await updateFile(storageRootPath, hostId, DONE_FILE, (file) => {
      const done = doneList(file);
      return done.includes(doneEntry) ? null : `${JSON.stringify([...done, doneEntry], null, 2)}\n`;
    });
    invalidateRead(threadId);
    publishChanged(threadId);
  }

  bb.rpc.register(rpcContract, {
    read: async ({ threadId, knownVersion }): Promise<Answer> => {
      const snapshot = await loadSnapshot(threadId);
      if (snapshot.kind === "none") return snapshot;
      const history =
        snapshot.kind === "html"
          ? historyStore.getSummary(threadId)
          : { historyCount: 0, latestHistoryId: null, historyVersion: "" };
      const version =
        snapshot.kind === "html"
          ? `${snapshot.baseVersion}:${history.historyVersion}`
          : snapshot.baseVersion;
      if (version === knownVersion) return { kind: "unchanged" };
      return {
        kind: snapshot.kind,
        version,
        modifiedAtMs: snapshot.modifiedAtMs,
        content: snapshot.content,
        baseUrl: snapshot.baseUrl,
        storageRootPath: snapshot.storageRootPath,
        hostId: snapshot.hostId,
        done: snapshot.done,
        historyCount: history.historyCount,
        latestHistoryId: history.latestHistoryId,
        historyVersion: history.historyVersion,
      };
    },
    history: async ({ threadId, limit, beforeId }) => {
      return historyStore.list(threadId, limit ?? DEFAULT_HISTORY_LIMIT, beforeId ?? null);
    },
    markDone: async ({ threadId, heading }) => {
      const key = headingKey(heading);
      if (key === "") return {};
      await applyDismissal(threadId, key, (content) => removeTopic(content, key));
      return {};
    },
    dismissArtifact: async ({ threadId, key }) => {
      const trimmed = key.trim();
      const normalized = trimmed.startsWith(ARTIFACT_DONE_PREFIX)
        ? normalizeDoneEntry(trimmed)
        : artifactDoneKey(trimmed);
      if (!normalized.startsWith(ARTIFACT_DONE_PREFIX) || normalized === ARTIFACT_DONE_PREFIX) {
        return {};
      }
      await applyDismissal(threadId, normalized, (content) => removeArtifact(content, normalized));
      return {};
    },
  });
}
