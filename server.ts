import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** Answer files, relative to the thread's storage folder. */
const ANSWER_FILES = { markdown: "answer.md", html: "answer.html" } as const;
/** JSON array of the "For you" topic headings that Ryan marked as done. */
const DONE_FILE = "answer-done.json";
const MAX_BYTES = 5 * 1024 * 1024;

const answerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  // The answer and the done list are the same as the ones the caller already shows.
  z.object({ kind: z.literal("unchanged") }).strict(),
  z
    .object({
      kind: z.enum(["markdown", "html"]),
      // Changes when the answer file or the done list changes.
      version: z.string(),
      modifiedAtMs: z.number().nullable(),
      content: z.string(),
      // Base URL for relative links and assets in an HTML answer.
      baseUrl: z.string(),
      // Absolute storage folder, for Markdown file links.
      storageRootPath: z.string(),
      // The thread's machine, for links to absolute file paths.
      hostId: z.string(),
      // Headings of "For you" topics to hide.
      done: z.array(z.string()),
    })
    .strict(),
]);
export type Answer = z.infer<typeof answerSchema>;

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
  markDone: {
    input: z
      .object({
        threadId: z.string().min(1).max(200),
        heading: z.string().min(1).max(1000),
      })
      .strict(),
    output: z.object({}).strict(),
  },
});

/** Trimmed text with runs of whitespace collapsed; the identity of a topic heading. */
export function headingKey(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function htmlText(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity: string) => {
      if (entity[0] === "#") {
        const code = entity[1] === "x" || entity[1] === "X" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
        return String.fromCodePoint(code);
      }
      return ENTITIES[entity.toLowerCase()] ?? match;
    });
}

interface Marker {
  tag: "h2" | "h3" | "hr" | "end";
  start: number;
  end: number;
  text: string;
}

/**
 * Removes the "For you" topic whose <h3> text is `heading`, plus any divider <hr> that becomes redundant.
 * When no topic is left, removes the "For you" <h2> and its section divider <hr>.
 * Works on the source text, so the rest of the file keeps its formatting. Returns null when the topic is absent.
 */
function removeTopic(content: string, heading: string): string | null {
  // Blank out comments and non-rendered blocks so that tags inside them do not count. Offsets stay the same.
  const masked = content.replace(
    /<!--[\s\S]*?-->|<(style|script|template|noscript)\b[\s\S]*?<\/\1\s*>/gi,
    (match) => " ".repeat(match.length),
  );
  const markers: Marker[] = [];
  for (const match of masked.matchAll(/<(h[23])\b[^>]*>([\s\S]*?)<\/\1\s*>|<hr\b[^>]*>|<\/body\s*>/gi)) {
    const start = match.index;
    const end = start + match[0].length;
    const tag = match[1] ? (match[1].toLowerCase() as "h2" | "h3") : /^<hr/i.test(match[0]) ? "hr" : "end";
    markers.push({ tag, start, end, text: match[2] ? headingKey(htmlText(match[2])) : "" });
  }
  markers.push({ tag: "end", start: content.length, end: content.length, text: "" });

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

type AnswerKind = keyof typeof ANSWER_FILES;
type ReadFile = Awaited<ReturnType<BbPluginApi["sdk"]["files"]["read"]>>;

/** The headings in answer-done.json; an unreadable file counts as an empty list. */
function doneList(file: ReadFile | null): string[] {
  if (file === null || file.contentEncoding !== "utf8") return [];
  try {
    const value: unknown = JSON.parse(file.content);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").map(headingKey) : [];
  } catch {
    return [];
  }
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
const MAX_CACHED_THREADS = 200;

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

type SnapshotValue =
  | { kind: "none" }
  | Exclude<Answer, { kind: "none" } | { kind: "unchanged" }>;

interface LocalStatStamp {
  markdown: FileStatKey | null;
  html: FileStatKey | null;
  done: FileStatKey | null;
}

interface CachedRead {
  snapshot: SnapshotValue;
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
  if (content === null) return [];
  try {
    const value: unknown = JSON.parse(content);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").map(headingKey) : [];
  } catch {
    return [];
  }
}

export default async function plugin(bb: BbPluginApi) {
  const locationCache = new Map<string, CachedLocation>();
  const readCache = new Map<string, CachedRead>();
  const inFlightReads = new Map<string, Promise<SnapshotValue>>();
  const lastActivePublish = new Map<string, number>();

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
    readCache.delete(threadId);
  }

  function evictThread(threadId: string): void {
    locationCache.delete(threadId);
    readCache.delete(threadId);
    lastActivePublish.delete(threadId);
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
  ): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await readIfPresent(rootPath, hostId, file);
      const content = change(current);
      if (content === null) return;
      const result = await bb.sdk.files.write({
        path: path.join(rootPath, file),
        rootPath,
        hostId,
        content,
        createParents: false,
        expectedSha256: current?.sha256 ?? null,
      });
      if (result.outcome === "written") return;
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

  async function loadSnapshotLocal(threadId: string, location: LocationCacheEntry): Promise<SnapshotValue> {
    const stamp = await statLocalStamp(location.storageRootPath);
    const cached = readCache.get(threadId);
    if (cached?.localStamp !== undefined && sameLocalStamp(cached.localStamp, stamp)) {
      return cached.snapshot;
    }
    const candidates: Array<readonly [AnswerKind, FileStatKey]> = [];
    if (stamp.markdown !== null) candidates.push(["markdown", stamp.markdown]);
    if (stamp.html !== null) candidates.push(["html", stamp.html]);
    if (candidates.length === 0) {
      const snapshot: SnapshotValue = { kind: "none" };
      setBounded(readCache, threadId, { snapshot, expiresAt: Infinity, localStamp: stamp });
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
    const snapshot: SnapshotValue = {
      kind,
      version: `${file.sha256}:${doneFile?.sha256 ?? ""}`,
      modifiedAtMs: file.modifiedAtMs,
      content: file.content,
      baseUrl: `/api/v1/threads/${encodeURIComponent(threadId)}/thread-storage/files/`,
      storageRootPath: location.storageRootPath,
      hostId,
      done: doneListFromContent(doneFile?.isUtf8 ? doneFile.content : null),
    };
    setBounded(readCache, threadId, { snapshot, expiresAt: Infinity, localStamp: stamp });
    return snapshot;
  }

  async function loadSnapshotRemote(threadId: string, location: LocationCacheEntry): Promise<SnapshotValue> {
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
      const snapshot: SnapshotValue = { kind: "none" };
      setBounded(readCache, threadId, { snapshot, expiresAt: Date.now() + REMOTE_READ_TTL_MS });
      return snapshot;
    }
    const [kind, file] = candidates.reduce((a, b) =>
      (b[1].modifiedAtMs ?? 0) > (a[1].modifiedAtMs ?? 0) ? b : a,
    );
    if (file.contentEncoding !== "utf8") throw new Error(`${ANSWER_FILES[kind]} is not UTF-8 text.`);
    if (file.sizeBytes > MAX_BYTES) throw new Error(`${ANSWER_FILES[kind]} is larger than 5 MiB.`);
    const snapshot: SnapshotValue = {
      kind,
      version: `${file.sha256}:${doneFile?.sha256 ?? ""}`,
      modifiedAtMs: file.modifiedAtMs ?? null,
      content: file.content,
      baseUrl: `/api/v1/threads/${encodeURIComponent(threadId)}/thread-storage/files/`,
      storageRootPath,
      hostId: await resolveThreadHostId(threadId, location),
      done: doneList(doneFile),
    };
    setBounded(readCache, threadId, { snapshot, expiresAt: Date.now() + REMOTE_READ_TTL_MS });
    return snapshot;
  }

  async function loadSnapshot(threadId: string): Promise<SnapshotValue> {
    const existing = inFlightReads.get(threadId);
    if (existing !== undefined) return existing;
    const promise = (async (): Promise<SnapshotValue> => {
      const location = await getLocation(threadId);
      if (location === null) return { kind: "none" };
      if (await isLocalHost(location.storageHostId)) {
        return loadSnapshotLocal(threadId, location);
      }
      return loadSnapshotRemote(threadId, location);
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

  bb.events.on("thread.idle", ({ thread }) => {
    invalidateRead(thread.id);
    publishChanged(thread.id);
  });

  bb.events.on("thread.active", ({ thread }) => {
    invalidateRead(thread.id);
  });

  bb.events.on("thread.archived", ({ thread }) => {
    evictThread(thread.id);
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    evictThread(thread.id);
  });

  bb.events.on("experimental_thread.events", async ({ thread }) => {
    const location = locationCache.get(thread.id);
    const cached = readCache.get(thread.id);
    if (location !== undefined && !location.unavailable && cached?.localStamp !== undefined) {
      try {
        const stamp = await statLocalStamp(location.storageRootPath);
        if (sameLocalStamp(cached.localStamp, stamp)) return;
        invalidateRead(thread.id);
        publishChanged(thread.id);
        return;
      } catch {
        // Fall through to throttled invalidation if stat fails.
      }
    }
    const now = Date.now();
    const last = lastActivePublish.get(thread.id) ?? 0;
    if (now - last < ACTIVE_PUBLISH_THROTTLE_MS) return;
    setBounded(lastActivePublish, thread.id, now);
    invalidateRead(thread.id);
    publishChanged(thread.id);
  });

  bb.rpc.register(rpcContract, {
    read: async ({ threadId, knownVersion }): Promise<Answer> => {
      const snapshot = await loadSnapshot(threadId);
      if (snapshot.kind === "none") return snapshot;
      if (snapshot.version === knownVersion) return { kind: "unchanged" };
      return snapshot;
    },
    markDone: async ({ threadId, heading }) => {
      const key = headingKey(heading);
      const { storageRootPath, hostId } = await bb.sdk.threads.storageLocation({ threadId });
      await updateFile(storageRootPath, hostId, ANSWER_FILES.html, (file) =>
        file === null || file.contentEncoding !== "utf8" ? null : removeTopic(file.content, key),
      );
      await updateFile(storageRootPath, hostId, DONE_FILE, (file) => {
        const done = doneList(file);
        return done.includes(key) ? null : `${JSON.stringify([...done, key], null, 2)}\n`;
      });
      invalidateRead(threadId);
      publishChanged(threadId);
      return {};
    },
  });
}
