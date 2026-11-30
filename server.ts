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

export default async function plugin(bb: BbPluginApi) {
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
  async function threadHostId(threadId: string, storageHostId: string): Promise<string> {
    const thread = await bb.sdk.threads.get({ threadId, include: "environment" });
    const environment = "environment" in thread ? thread.environment : null;
    const hostId = (environment as { hostId?: unknown } | null)?.hostId;
    return typeof hostId === "string" ? hostId : storageHostId;
  }

  bb.rpc.register(rpcContract, {
    read: async ({ threadId, knownVersion }): Promise<Answer> => {
      const { storageRootPath, hostId } = await bb.sdk.threads.storageLocation({ threadId });
      const [markdown, html, doneFile] = await Promise.all([
        readIfPresent(storageRootPath, hostId, ANSWER_FILES.markdown),
        readIfPresent(storageRootPath, hostId, ANSWER_FILES.html),
        readIfPresent(storageRootPath, hostId, DONE_FILE),
      ]);
      // When both files exist, the one written last is the answer.
      const candidates = (
        [
          ["markdown", markdown],
          ["html", html],
        ] as const
      ).filter((entry): entry is readonly [AnswerKind, ReadFile] => entry[1] !== null);
      if (candidates.length === 0) return { kind: "none" };
      const [kind, file] = candidates.reduce((a, b) =>
        (b[1].modifiedAtMs ?? 0) > (a[1].modifiedAtMs ?? 0) ? b : a,
      );
      const version = `${file.sha256}:${doneFile?.sha256 ?? ""}`;
      if (version === knownVersion) return { kind: "unchanged" };
      if (file.contentEncoding !== "utf8") throw new Error(`${ANSWER_FILES[kind]} is not UTF-8 text.`);
      if (file.sizeBytes > MAX_BYTES) throw new Error(`${ANSWER_FILES[kind]} is larger than 5 MiB.`);
      return {
        kind,
        version,
        modifiedAtMs: file.modifiedAtMs ?? null,
        content: file.content,
        baseUrl: `/api/v1/threads/${encodeURIComponent(threadId)}/thread-storage/files/`,
        storageRootPath,
        hostId: await threadHostId(threadId, hostId),
        done: doneList(doneFile),
      };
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
      return {};
    },
  });
}
