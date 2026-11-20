import path from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** Answer files, relative to the thread's storage folder. */
const ANSWER_FILES = { markdown: "answer.md", html: "answer.html" } as const;
const MAX_BYTES = 5 * 1024 * 1024;

const answerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  // The file is the same as the one the caller already shows.
  z.object({ kind: z.literal("unchanged") }).strict(),
  z
    .object({
      kind: z.enum(["markdown", "html"]),
      sha256: z.string(),
      modifiedAtMs: z.number().nullable(),
      content: z.string(),
      // Base URL for relative links and assets in an HTML answer.
      baseUrl: z.string(),
      // Absolute storage folder, for Markdown file links.
      storageRootPath: z.string(),
      // The thread's machine, for links to absolute file paths.
      hostId: z.string(),
    })
    .strict(),
]);
export type Answer = z.infer<typeof answerSchema>;

export const rpcContract = defineRpcContract({
  read: {
    input: z
      .object({
        threadId: z.string().min(1).max(200),
        knownSha256: z.string().max(128).nullable(),
      })
      .strict(),
    output: answerSchema,
  },
  // Adds a built-in file preview tab to the thread's panel. Plugin file links cannot choose
  // the viewer (BB drops it), so this writes the tab that "Open with built-in preview" makes.
  openPreview: {
    input: z
      .object({
        threadId: z.string().min(1).max(200),
        file: z.object({ kind: z.enum(["host", "thread-storage"]), path: z.string().min(1).max(4096) }).strict(),
      })
      .strict(),
    output: z.object({ path: z.string() }).strict(),
  },
});

type AnswerKind = keyof typeof ANSWER_FILES;
type ReadFile = Awaited<ReturnType<BbPluginApi["sdk"]["files"]["read"]>>;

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

  /** The host of the thread's environment, or the storage host when the thread has no environment. */
  async function threadHostId(threadId: string, storageHostId: string): Promise<string> {
    const thread = await bb.sdk.threads.get({ threadId, include: "environment" });
    const environment = "environment" in thread ? thread.environment : null;
    const hostId = (environment as { hostId?: unknown } | null)?.hostId;
    return typeof hostId === "string" ? hostId : storageHostId;
  }

  bb.rpc.register(rpcContract, {
    read: async ({ threadId, knownSha256 }): Promise<Answer> => {
      const { storageRootPath, hostId } = await bb.sdk.threads.storageLocation({ threadId });
      const [markdown, html] = await Promise.all([
        readIfPresent(storageRootPath, hostId, ANSWER_FILES.markdown),
        readIfPresent(storageRootPath, hostId, ANSWER_FILES.html),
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
      if (file.sha256 === knownSha256) return { kind: "unchanged" };
      if (file.contentEncoding !== "utf8") throw new Error(`${ANSWER_FILES[kind]} is not UTF-8 text.`);
      if (file.sizeBytes > MAX_BYTES) throw new Error(`${ANSWER_FILES[kind]} is larger than 5 MiB.`);
      return {
        kind,
        sha256: file.sha256,
        modifiedAtMs: file.modifiedAtMs ?? null,
        content: file.content,
        baseUrl: `/api/v1/threads/${encodeURIComponent(threadId)}/thread-storage/files/`,
        storageRootPath,
        hostId: await threadHostId(threadId, hostId),
      };
    },
    openPreview: async ({ threadId, file }) => {
      const absolutePath =
        file.kind === "host"
          ? file.path
          : path.join((await bb.sdk.threads.storageLocation({ threadId })).storageRootPath, file.path);
      if (!path.isAbsolute(absolutePath)) throw new Error("File paths must be absolute.");
      const thread = await bb.sdk.threads.get({ threadId, include: "environment" });
      const environment = "environment" in thread ? thread.environment : null;
      const environmentId = (environment as { id?: unknown } | null)?.id;
      const envId = typeof environmentId === "string" ? environmentId : null;
      const { revision, tabs } = await bb.sdk.threads.tabs.get({ threadId });
      const exists = tabs.some((tab) => tab.kind === "host-file-preview" && tab.path === absolutePath);
      if (!exists) {
        const owner = envId === null ? `thread:${threadId}` : `thread:${threadId}:environment:${envId}`;
        await bb.sdk.threads.tabs.update({
          threadId,
          expectedRevision: revision,
          tabs: [
            ...tabs,
            {
              id: `host-file-preview:${encodeURIComponent(absolutePath)}:${encodeURIComponent(owner)}`,
              kind: "host-file-preview",
              environmentId: envId,
              hostId: null,
              threadId,
              lineRange: null,
              path: absolutePath,
            },
          ],
        });
      }
      return { path: absolutePath };
    },
  });
}
