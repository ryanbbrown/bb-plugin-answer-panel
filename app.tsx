import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Markdown,
  definePluginApp,
  experimental_useTabVisible,
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { NativeHtml } from "./native-html";
import type { Answer, rpcContract } from "./server";

const FALLBACK_POLL_MS = 15_000;
const UNCACHED_DEBOUNCE_MS = 60;
const CACHED_REVALIDATE_MS = 120;
const MAX_CACHED_ANSWERS = 64;
const UNDO_MS = 5000;
const NO_DONE: readonly string[] = [];

type Shown = Exclude<Answer, { kind: "none" } | { kind: "unchanged" }>;
type CachedState = { kind: "none" } | { kind: "shown"; answer: Shown };
type State = { kind: "loading" } | { kind: "error"; message: string } | CachedState;

// Keeps recent answers across thread switches so cycling back renders at once.
const answerCache = new Map<string, CachedState>();

function cacheAnswer(threadId: string, value: CachedState): void {
  if (answerCache.has(threadId)) answerCache.delete(threadId);
  answerCache.set(threadId, value);
  while (answerCache.size > MAX_CACHED_ANSWERS) {
    const oldest = answerCache.keys().next().value;
    if (oldest === undefined) break;
    answerCache.delete(oldest);
  }
}

function isAnswerChangedFor(payload: unknown, threadId: string): boolean {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { threadId?: unknown }).threadId === threadId
  );
}

/** Reads the thread's answer file via realtime invalidation with a slow fallback poll while visible. */
function useAnswer(threadId: string): State {
  const rpc = useRpc<typeof rpcContract>();
  const tabVisible = experimental_useTabVisible();
  const [state, setState] = useState<State>(() => answerCache.get(threadId) ?? { kind: "loading" });
  const knownVersionRef = useRef<string | null>(
    (() => {
      const cached = answerCache.get(threadId);
      return cached?.kind === "shown" ? cached.answer.version : null;
    })(),
  );
  const requestSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const pendingRefetchRef = useRef(false);
  const mountedThreadRef = useRef(threadId);
  const tabVisibleRef = useRef(tabVisible);
  tabVisibleRef.current = tabVisible;

  // Sync cached state immediately when switching threads.
  const prevThreadRef = useRef(threadId);
  if (prevThreadRef.current !== threadId) {
    prevThreadRef.current = threadId;
    mountedThreadRef.current = threadId;
    const cached = answerCache.get(threadId);
    knownVersionRef.current = cached?.kind === "shown" ? cached.answer.version : null;
    requestSeqRef.current += 1;
    inFlightRef.current = false;
    pendingRefetchRef.current = false;
    setState(cached ?? { kind: "loading" });
  }

  const fetchAnswer = useCallback(async () => {
    if (!tabVisibleRef.current || document.visibilityState !== "visible") return;
    if (inFlightRef.current) {
      pendingRefetchRef.current = true;
      return;
    }
    inFlightRef.current = true;
    const seq = ++requestSeqRef.current;
    const targetThread = threadId;
    try {
      const result = await rpc.call("read", {
        threadId: targetThread,
        knownVersion: knownVersionRef.current,
      });
      if (seq !== requestSeqRef.current || mountedThreadRef.current !== targetThread) return;
      if (result.kind === "none") {
        knownVersionRef.current = null;
        const next: CachedState = { kind: "none" };
        cacheAnswer(targetThread, next);
        setState(next);
      } else if (result.kind !== "unchanged") {
        knownVersionRef.current = result.version;
        const next: CachedState = { kind: "shown", answer: result };
        cacheAnswer(targetThread, next);
        setState(next);
      }
    } catch (error) {
      if (seq !== requestSeqRef.current || mountedThreadRef.current !== targetThread) return;
      knownVersionRef.current = null;
      setState({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      if (mountedThreadRef.current === targetThread) {
        inFlightRef.current = false;
        if (pendingRefetchRef.current) {
          pendingRefetchRef.current = false;
          void fetchAnswer();
        }
      }
    }
  }, [rpc, threadId]);

  useEffect(() => {
    mountedThreadRef.current = threadId;
    if (!tabVisible) return;
    let stopped = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const delayMs = answerCache.has(threadId) ? CACHED_REVALIDATE_MS : UNCACHED_DEBOUNCE_MS;

    const scheduleFallback = () => {
      fallbackTimer = setTimeout(() => {
        if (stopped) return;
        void fetchAnswer().finally(() => {
          if (!stopped) scheduleFallback();
        });
      }, FALLBACK_POLL_MS);
    };

    const initialTimer = setTimeout(() => {
      if (stopped) return;
      void fetchAnswer().finally(() => {
        if (!stopped) scheduleFallback();
      });
    }, delayMs);

    const onVisibility = () => {
      if (!stopped && document.visibilityState === "visible") void fetchAnswer();
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      stopped = true;
      clearTimeout(initialTimer);
      clearTimeout(fallbackTimer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [fetchAnswer, tabVisible, threadId]);

  useRealtime("answer-changed", (payload) => {
    if (tabVisibleRef.current && isAnswerChangedFor(payload, threadId)) {
      void fetchAnswer();
    }
  });

  const connection = useRealtimeConnectionState();
  const wasDisconnected = useRef(false);
  useEffect(() => {
    if (connection !== "connected") {
      wasDisconnected.current = true;
      return;
    }
    if (!wasDisconnected.current) return;
    wasDisconnected.current = false;
    if (tabVisibleRef.current) void fetchAnswer();
  }, [connection, fetchAnswer]);

  return state;
}

/**
 * "For you" topics that Ryan marked as done. A topic hides at once; after UNDO_MS the server removes it
 * from the file and adds it to the done list. A topic stays hidden while it is pending or in the done list.
 */
function useDoneTopics(threadId: string, version: string | null, done: readonly string[]) {
  const rpc = useRpc<typeof rpcContract>();
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [pending, setPending] = useState<string[]>([]);
  const [removed, setRemoved] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  // After a change, the server's done list includes the removed topics.
  useEffect(() => setRemoved([]), [version]);

  const markDone = useCallback(
    (heading: string) => {
      if (timers.current.has(heading)) return;
      setError(null);
      setPending((list) => [...list, heading]);
      timers.current.set(
        heading,
        setTimeout(async () => {
          timers.current.delete(heading);
          try {
            await rpc.call("markDone", { threadId, heading });
            setRemoved((list) => [...list, heading]);
          } catch (cause) {
            setError(`Cannot mark "${heading}" as done: ${cause instanceof Error ? cause.message : String(cause)}`);
          }
          setPending((list) => list.filter((item) => item !== heading));
        }, UNDO_MS),
      );
    },
    [rpc, threadId],
  );

  const undo = useCallback((heading: string) => {
    clearTimeout(timers.current.get(heading));
    timers.current.delete(heading);
    setPending((list) => list.filter((item) => item !== heading));
  }, []);

  const hidden = useMemo(() => new Set([...done, ...pending, ...removed]), [done, pending, removed]);
  return { pending, hidden, error, markDone, undo };
}

function UndoBar({ pending, error, undo }: { pending: string[]; error: string | null; undo: (heading: string) => void }) {
  if (pending.length === 0 && error === null) return null;
  return (
    <div className="flex flex-none flex-col gap-1 border-t border-border bg-muted px-4 py-2 text-sm">
      {error !== null && <p className="text-destructive">{error}</p>}
      {pending.map((heading) => (
        <div key={heading} className="flex items-center gap-3">
          <span className="min-w-0 flex-1 truncate">Marked "{heading}" as done.</span>
          <button
            type="button"
            className="flex-none rounded-md border border-border px-2 py-0.5 font-medium hover:bg-background"
            onClick={() => undo(heading)}
          >
            Undo
          </button>
        </div>
      ))}
    </div>
  );
}

function AnswerTab({ threadId }: { threadId: string }) {
  const state = useAnswer(threadId);
  const navigate = useBbNavigate();
  const shown = state.kind === "shown" ? state.answer : null;
  const done = useDoneTopics(threadId, shown?.version ?? null, shown?.done ?? NO_DONE);
  if (state.kind === "loading") return null;
  if (state.kind === "error") {
    return <p className="p-4 text-sm text-destructive">Cannot read the answer: {state.message}</p>;
  }
  if (state.kind === "none") {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        No answer yet. The agent writes it to <code>$BB_THREAD_STORAGE/answer.html</code> or{" "}
        <code>answer.md</code>.
      </p>
    );
  }
  const { answer } = state;
  if (answer.kind === "html") {
    return (
      <div className="flex size-full flex-col">
        <div className="min-h-0 flex-1 overflow-auto p-4">
          <NativeHtml
            content={answer.content}
            baseUrl={answer.baseUrl}
            threadId={threadId}
            hostId={answer.hostId}
            storageRootPath={answer.storageRootPath}
            hiddenTopics={done.hidden}
            onDone={done.markDone}
          />
        </div>
        <UndoBar pending={done.pending} error={done.error} undo={done.undo} />
      </div>
    );
  }
  return (
    <div
      className="size-full overflow-auto p-4"
      // Inside a plugin, a Markdown file link's own click does not open the file.
      onClickCapture={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const href = event.target instanceof Element ? event.target.closest("a")?.getAttribute("href") : null;
        if (!href?.startsWith("file://")) return;
        event.preventDefault();
        event.stopPropagation();
        const path = decodeURIComponent(new URL(href).pathname);
        navigate.experimental_openFilePreview({ target: { kind: "host", hostId: answer.hostId, path }, location: null });
      }}
    >
      <Markdown
        content={answer.content}
        experimental_document={{
          threadId,
          rootPath: answer.storageRootPath,
          target: { kind: "thread-storage", threadId, path: "answer.md" },
        }}
      />
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "fixed",
    id: "answer",
    title: "Answer",
    icon: "FileText",
    layout: "flush",
    component: AnswerTab,
  });
});
