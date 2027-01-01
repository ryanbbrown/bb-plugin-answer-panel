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
import { openInExternalBrowser, resolveMarkdownFileLink } from "./links";
import { HistoryBar, NativeHtml, type AnswerHistoryController } from "./native-html";
import type { Answer, HistoryEntry, rpcContract } from "./server";

const FALLBACK_POLL_MS = 15_000;
const UNCACHED_DEBOUNCE_MS = 60;
const CACHED_REVALIDATE_MS = 120;
const MAX_CACHED_ANSWERS = 64;
const UNDO_MS = 5000;
const HISTORY_PAGE_SIZE = 20;
const MAX_HISTORY_LIMIT = 999;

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

interface PendingDismiss {
  threadId: string;
  kind: "topic" | "artifact";
  key: string;
  label: string;
}

function dismissTimerKey(threadId: string, key: string): string {
  return `${threadId}\0${key}`;
}

/**
 * Dismissed "For you" topics and "Artifacts" rows. An item hides at once; after UNDO_MS the server
 * deletes its block from answer.html. Items stay hidden while pending or waiting for the refreshed answer.
 */
function useDoneItems(threadId: string, version: string | null) {
  const rpc = useRpc<typeof rpcContract>();
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [pending, setPending] = useState<PendingDismiss[]>([]);
  const [removed, setRemoved] = useState<Array<{ threadId: string; key: string; version: string | null }>>([]);
  const [error, setError] = useState<{ threadId: string; message: string } | null>(null);
  const versionByThreadRef = useRef(new Map<string, string | null>());
  versionByThreadRef.current.set(threadId, version);

  // Drop optimistic removed entries once the thread's answer version advances past when they were committed.
  useEffect(() => {
    setRemoved((list) => list.filter((item) => item.threadId !== threadId || item.version === version));
  }, [threadId, version]);

  const scheduleDismiss = useCallback(
    (kind: "topic" | "artifact", key: string, label: string) => {
      const targetThread = threadId;
      const timerId = dismissTimerKey(targetThread, key);
      if (timers.current.has(timerId)) return;
      setError((prev) => (prev?.threadId === targetThread ? null : prev));
      setPending((list) => [...list, { threadId: targetThread, kind, key, label }]);
      timers.current.set(
        timerId,
        setTimeout(async () => {
          timers.current.delete(timerId);
          const versionBeforeCommit = versionByThreadRef.current.get(targetThread) ?? null;
          try {
            if (kind === "artifact") {
              await rpc.call("dismissArtifact", { threadId: targetThread, key });
            } else {
              await rpc.call("markDone", { threadId: targetThread, heading: key });
            }
            setRemoved((list) => [...list, { threadId: targetThread, key, version: versionBeforeCommit }]);
          } catch (cause) {
            const detail = cause instanceof Error ? cause.message : String(cause);
            setError({
              threadId: targetThread,
              message:
                kind === "artifact"
                  ? `Cannot dismiss "${label}": ${detail}`
                  : `Cannot mark "${label}" as done: ${detail}`,
            });
          }
          setPending((list) =>
            list.filter((item) => !(item.threadId === targetThread && item.key === key)),
          );
        }, UNDO_MS),
      );
    },
    [rpc, threadId],
  );

  const markDone = useCallback(
    (heading: string) => {
      scheduleDismiss("topic", heading, heading);
    },
    [scheduleDismiss],
  );

  const dismissArtifact = useCallback(
    (key: string, label: string) => {
      scheduleDismiss("artifact", key, label);
    },
    [scheduleDismiss],
  );

  const undo = useCallback(
    (key: string) => {
      const timerId = dismissTimerKey(threadId, key);
      clearTimeout(timers.current.get(timerId));
      timers.current.delete(timerId);
      setPending((list) =>
        list.filter((item) => !(item.threadId === threadId && item.key === key)),
      );
    },
    [threadId],
  );

  const visiblePending = useMemo(
    () => pending.filter((item) => item.threadId === threadId),
    [pending, threadId],
  );
  const visibleError = error?.threadId === threadId ? error.message : null;
  const hidden = useMemo(
    () =>
      new Set([
        ...visiblePending.map((item) => item.key),
        ...removed.filter((item) => item.threadId === threadId).map((item) => item.key),
      ]),
    [visiblePending, removed, threadId],
  );
  return {
    pending: visiblePending,
    hidden,
    error: visibleError,
    markDone,
    dismissArtifact,
    undo,
  };
}

function UndoBar({
  pending,
  error,
  undo,
}: {
  pending: readonly PendingDismiss[];
  error: string | null;
  undo: (key: string) => void;
}) {
  if (pending.length === 0 && error === null) return null;
  return (
    <div className="flex flex-none flex-col gap-1 border-t border-border bg-muted px-4 py-2 text-sm">
      {error !== null && <p className="text-destructive">{error}</p>}
      {pending.map((item) => (
        <div key={item.key} className="flex items-center gap-3">
          <span className="min-w-0 flex-1 truncate">
            {item.kind === "artifact"
              ? `Dismissed "${item.label}".`
              : `Marked "${item.label}" as done.`}
          </span>
          <button
            type="button"
            className="flex-none rounded-md border border-border px-2 py-0.5 font-medium hover:bg-background"
            onClick={() => undo(item.key)}
          >
            Undo
          </button>
        </div>
      ))}
    </div>
  );
}

function appendUniqueEntries(existing: readonly HistoryEntry[], older: readonly HistoryEntry[]): HistoryEntry[] {
  if (older.length === 0) return [...existing];
  const seen = new Set(existing.map((entry) => entry.id));
  const next = [...existing];
  for (const entry of older) {
    if (!seen.has(entry.id)) {
      seen.add(entry.id);
      next.push(entry);
    }
  }
  return next;
}

function mergeFreshEntries(
  fresh: readonly HistoryEntry[],
  existing: readonly HistoryEntry[],
  freshHasMore: boolean,
): { entries: HistoryEntry[]; keptOlder: boolean } {
  if (!freshHasMore || fresh.length === 0 || existing.length === 0) {
    return { entries: [...fresh], keptOlder: false };
  }
  const oldestFreshId = fresh[fresh.length - 1]!.id;
  // Splice existing older rows only when the fresh page reaches the previous head (no ID gap).
  if (oldestFreshId > existing[0]!.id) return { entries: [...fresh], keptOlder: false };
  const older = existing.filter((entry) => entry.id < oldestFreshId);
  if (older.length === 0) return { entries: [...fresh], keptOlder: false };
  return { entries: [...fresh, ...older], keptOlder: true };
}

/** Manages browsing past full snapshots of the HTML answer panel. */
function useAnswerHistory(
  threadId: string,
  isHtml: boolean,
  historyCount: number,
  latestHistoryId: number | null,
  historyVersion: string,
): AnswerHistoryController {
  const rpc = useRpc<typeof rpcContract>();
  const [mode, setMode] = useState<"latest" | "entry" | "all">("latest");
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [entriesTotal, setEntriesTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [viewingId, setViewingId] = useState<number | null>(null);
  const [hasNewAnswer, setHasNewAnswer] = useState(false);
  const [loadingFresh, setLoadingFresh] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loading = loadingFresh || loadingOlder;

  const mountedThreadRef = useRef(threadId);
  const freshSeqRef = useRef(0);
  const olderSeqRef = useRef(0);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const viewingIdRef = useRef(viewingId);
  viewingIdRef.current = viewingId;
  const historyCountRef = useRef(historyCount);
  historyCountRef.current = historyCount;
  const historyVersionRef = useRef(historyVersion);
  historyVersionRef.current = historyVersion;

  const prevThreadRef = useRef(threadId);
  const prevLatestIdRef = useRef<number | null>(latestHistoryId);
  const prevHistoryCountRef = useRef(historyCount);
  const prevHistoryVersionRef = useRef(historyVersion);
  const loadedHistoryVersionRef = useRef<string | null>(null);

  // Reset history view state immediately when switching threads.
  if (prevThreadRef.current !== threadId) {
    prevThreadRef.current = threadId;
    mountedThreadRef.current = threadId;
    freshSeqRef.current += 1;
    olderSeqRef.current += 1;
    prevLatestIdRef.current = latestHistoryId;
    prevHistoryCountRef.current = historyCount;
    prevHistoryVersionRef.current = historyVersion;
    loadedHistoryVersionRef.current = null;
    setMode("latest");
    setEntries([]);
    setEntriesTotal(0);
    setHasMore(false);
    setViewingId(null);
    setHasNewAnswer(false);
    setLoadingFresh(false);
    setLoadingOlder(false);
    setLoadingMore(false);
    setError(null);
  }

  useEffect(() => {
    mountedThreadRef.current = threadId;
  }, [threadId]);

  const fetchFresh = useCallback(
    async (
      limit: number,
      onLoaded?: (loaded: HistoryEntry[]) => void,
    ): Promise<void> => {
      const seq = ++freshSeqRef.current;
      const targetThread = threadId;
      const targetHistoryVersion = historyVersionRef.current;
      setLoadingFresh(true);
      setError(null);
      try {
        let result = await rpc.call("history", { threadId: targetThread, limit });
        if (seq !== freshSeqRef.current || mountedThreadRef.current !== targetThread) return;

        const currentViewingId = viewingIdRef.current;
        let merged = mergeFreshEntries(result.entries, entriesRef.current, result.hasMore);
        if (
          currentViewingId !== null &&
          !merged.entries.some((entry) => entry.id === currentViewingId) &&
          result.hasMore &&
          limit < MAX_HISTORY_LIMIT
        ) {
          result = await rpc.call("history", { threadId: targetThread, limit: MAX_HISTORY_LIMIT });
          if (seq !== freshSeqRef.current || mountedThreadRef.current !== targetThread) return;
          merged = mergeFreshEntries(result.entries, entriesRef.current, result.hasMore);
        }

        loadedHistoryVersionRef.current = targetHistoryVersion;
        setEntries(merged.entries);
        setEntriesTotal(Math.max(historyCountRef.current, merged.entries.length));
        if (!merged.keptOlder) {
          setHasMore(result.hasMore);
        }
        if (currentViewingId !== null && !merged.entries.some((entry) => entry.id === currentViewingId)) {
          setViewingId(null);
          if (modeRef.current === "entry") {
            setMode("latest");
            setHasNewAnswer(false);
          }
        }
        onLoaded?.(merged.entries);
      } catch (cause) {
        if (seq !== freshSeqRef.current || mountedThreadRef.current !== targetThread) return;
        setError(`Cannot load history: ${cause instanceof Error ? cause.message : String(cause)}`);
      } finally {
        if (seq === freshSeqRef.current && mountedThreadRef.current === targetThread) {
          setLoadingFresh(false);
        }
      }
    },
    [rpc, threadId],
  );

  // Return to latest if history drops to 0-1 entries or the answer switches to Markdown.
  useEffect(() => {
    if (!isHtml || historyCount <= 1) {
      setMode("latest");
      setViewingId(null);
      setHasNewAnswer(false);
      setError(null);
    }
  }, [isHtml, historyCount]);

  // Refresh history only when historyVersion changes (never on post-finalization Running-only or Done edits).
  useEffect(() => {
    const prevLatestId = prevLatestIdRef.current;
    const prevCount = prevHistoryCountRef.current;
    const prevVersion = prevHistoryVersionRef.current;
    prevLatestIdRef.current = latestHistoryId;
    prevHistoryCountRef.current = historyCount;
    prevHistoryVersionRef.current = historyVersion;

    if (!isHtml || historyCount <= 1) return;
    const latestAdvanced = prevLatestId !== null && latestHistoryId !== null && latestHistoryId > prevLatestId;
    if (latestAdvanced && modeRef.current !== "latest") {
      setHasNewAnswer(true);
      const countDelta = Math.max(0, historyCount - prevCount);
      const limit = Math.min(
        MAX_HISTORY_LIMIT,
        Math.max(HISTORY_PAGE_SIZE, entriesRef.current.length + Math.max(countDelta, 10)),
      );
      void fetchFresh(limit);
      return;
    }
    if (modeRef.current !== "latest" && prevVersion !== "" && historyVersion !== prevVersion) {
      const limit = Math.min(MAX_HISTORY_LIMIT, Math.max(HISTORY_PAGE_SIZE, entriesRef.current.length));
      void fetchFresh(limit);
    }
  }, [isHtml, historyCount, latestHistoryId, historyVersion, fetchFresh]);

  const onOlder = useCallback(() => {
    if (!isHtml || historyCount <= 1) return;
    const currentEntries = entriesRef.current;
    if (modeRef.current === "latest" || (modeRef.current === "all" && viewingIdRef.current === null)) {
      if (
        currentEntries.length >= 2 &&
        loadedHistoryVersionRef.current === historyVersionRef.current &&
        (latestHistoryId === null || currentEntries[0]!.id === latestHistoryId)
      ) {
        setMode("entry");
        setViewingId(currentEntries[1]!.id);
        return;
      }
      const limit = Math.min(MAX_HISTORY_LIMIT, Math.max(HISTORY_PAGE_SIZE, currentEntries.length));
      void fetchFresh(limit, (loaded) => {
        if (loaded.length >= 2) {
          setMode("entry");
          setViewingId(loaded[1]!.id);
        }
      });
      return;
    }

    const idx = currentEntries.findIndex((entry) => entry.id === viewingIdRef.current);
    if (idx >= 0 && idx + 1 < currentEntries.length) {
      setMode("entry");
      setViewingId(currentEntries[idx + 1]!.id);
      return;
    }
    if (!hasMore || currentEntries.length === 0) return;

    const seq = ++olderSeqRef.current;
    const targetThread = threadId;
    const beforeId = currentEntries[currentEntries.length - 1]!.id;
    setLoadingOlder(true);
    setError(null);
    void rpc
      .call("history", { threadId: targetThread, limit: HISTORY_PAGE_SIZE, beforeId })
      .then((result) => {
        if (seq !== olderSeqRef.current || mountedThreadRef.current !== targetThread) return;
        const next = appendUniqueEntries(entriesRef.current, result.entries);
        setEntries(next);
        setEntriesTotal((prevTotal) => Math.max(prevTotal, next.length));
        setHasMore(result.hasMore);
        if (result.entries.length > 0) {
          setMode("entry");
          setViewingId(result.entries[0]!.id);
        }
      })
      .catch((cause) => {
        if (seq !== olderSeqRef.current || mountedThreadRef.current !== targetThread) return;
        setError(`Cannot load older answers: ${cause instanceof Error ? cause.message : String(cause)}`);
      })
      .finally(() => {
        if (seq === olderSeqRef.current && mountedThreadRef.current === targetThread) {
          setLoadingOlder(false);
        }
      });
  }, [fetchFresh, hasMore, historyCount, isHtml, latestHistoryId, rpc, threadId]);

  const onNewer = useCallback(() => {
    const currentViewingId = viewingIdRef.current;
    if (modeRef.current === "latest" || currentViewingId === null) return;
    setError(null);
    const idx = entriesRef.current.findIndex((entry) => entry.id === currentViewingId);
    if (idx <= 1) {
      setMode("latest");
      setViewingId(null);
      setHasNewAnswer(false);
    } else {
      setMode("entry");
      setViewingId(entriesRef.current[idx - 1]!.id);
    }
  }, []);

  const onToggleAll = useCallback(() => {
    if (!isHtml || historyCount <= 1) return;
    if (modeRef.current === "all") {
      setError(null);
      const currentViewingId = viewingIdRef.current;
      if (currentViewingId !== null && entriesRef.current.some((entry) => entry.id === currentViewingId)) {
        setMode("entry");
      } else {
        setMode("latest");
        setViewingId(null);
        setHasNewAnswer(false);
      }
      return;
    }
    setMode("all");
    const currentEntries = entriesRef.current;
    const needsRefresh =
      currentEntries.length === 0 ||
      loadedHistoryVersionRef.current !== historyVersionRef.current ||
      (latestHistoryId !== null && currentEntries[0]?.id !== latestHistoryId);
    if (needsRefresh) {
      const limit = Math.min(MAX_HISTORY_LIMIT, Math.max(HISTORY_PAGE_SIZE, currentEntries.length));
      void fetchFresh(limit);
    }
  }, [fetchFresh, historyCount, isHtml, latestHistoryId]);

  const onJumpLatest = useCallback(() => {
    setMode("latest");
    setViewingId(null);
    setHasNewAnswer(false);
    setError(null);
  }, []);

  const onLoadMore = useCallback(() => {
    const currentEntries = entriesRef.current;
    if (!hasMore || loadingMore || loading || currentEntries.length === 0) return;
    const seq = ++olderSeqRef.current;
    const targetThread = threadId;
    const beforeId = currentEntries[currentEntries.length - 1]!.id;
    setLoadingMore(true);
    setError(null);
    void rpc
      .call("history", { threadId: targetThread, limit: HISTORY_PAGE_SIZE, beforeId })
      .then((result) => {
        if (seq !== olderSeqRef.current || mountedThreadRef.current !== targetThread) return;
        const next = appendUniqueEntries(entriesRef.current, result.entries);
        setEntries(next);
        setEntriesTotal((prevTotal) => Math.max(prevTotal, next.length));
        setHasMore(result.hasMore);
      })
      .catch((cause) => {
        if (seq !== olderSeqRef.current || mountedThreadRef.current !== targetThread) return;
        setError(`Cannot load older answers: ${cause instanceof Error ? cause.message : String(cause)}`);
      })
      .finally(() => {
        if (seq === olderSeqRef.current && mountedThreadRef.current === targetThread) {
          setLoadingMore(false);
        }
      });
  }, [hasMore, loading, loadingMore, rpc, threadId]);

  const totalCount = isHtml ? Math.max(historyCount, entries.length) : 0;
  const viewingIndex = viewingId !== null ? entries.findIndex((entry) => entry.id === viewingId) : -1;
  const activeEntry = mode === "entry" && viewingIndex >= 0 ? entries[viewingIndex]! : null;

  let position = totalCount;
  let canOlder = totalCount > 1;
  let canNewer = false;
  if ((mode === "entry" || mode === "all") && viewingIndex >= 0) {
    // Anchor position to the count when `entries` was loaded so a new answer in flight does not flicker the index.
    const baseTotal = entriesTotal > 0 ? entriesTotal : totalCount;
    position = Math.max(1, Math.min(totalCount, baseTotal - viewingIndex));
    canOlder = viewingIndex + 1 < entries.length || hasMore;
    canNewer = viewingIndex > 0;
  }

  return useMemo(
    () => ({
      mode,
      totalCount,
      position,
      canOlder,
      canNewer,
      hasNewAnswer,
      entries,
      activeEntry,
      latestHistoryId,
      hasMore,
      loading,
      loadingMore,
      error,
      onOlder,
      onNewer,
      onToggleAll,
      onJumpLatest,
      onLoadMore,
    }),
    [
      mode,
      totalCount,
      position,
      canOlder,
      canNewer,
      hasNewAnswer,
      entries,
      activeEntry,
      latestHistoryId,
      hasMore,
      loading,
      loadingMore,
      error,
      onOlder,
      onNewer,
      onToggleAll,
      onJumpLatest,
      onLoadMore,
    ],
  );
}

function AnswerTab({ threadId }: { threadId: string }) {
  const state = useAnswer(threadId);
  const navigate = useBbNavigate();
  const shown = state.kind === "shown" ? state.answer : null;
  const done = useDoneItems(threadId, shown?.version ?? null);
  const history = useAnswerHistory(
    threadId,
    shown?.kind === "html",
    shown?.kind === "html" ? shown.historyCount : 0,
    shown?.kind === "html" ? shown.latestHistoryId : null,
    shown?.kind === "html" ? shown.historyVersion : "",
  );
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
        <HistoryBar history={history} />
        <div className="min-h-0 flex-1 overflow-auto p-4">
          <NativeHtml
            content={answer.content}
            baseUrl={answer.baseUrl}
            storageRootPath={answer.storageRootPath}
            threadId={threadId}
            hostId={answer.hostId}
            hiddenTopics={done.hidden}
            onDone={done.markDone}
            onDismissArtifact={done.dismissArtifact}
            history={history}
          />
        </div>
        <UndoBar pending={done.pending} error={done.error} undo={done.undo} />
      </div>
    );
  }
  return (
    <div
      className="size-full overflow-auto p-4"
      // Inside a plugin, a Markdown file link's own click does not open the file; `.html`/`.htm`
      // links open in the external browser while other local files open in BB's preview panel.
      onClickCapture={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const href = event.target instanceof Element ? event.target.closest("a")?.getAttribute("href") : null;
        const resolved = resolveMarkdownFileLink(href, {
          baseUrl: answer.baseUrl,
          storageRootPath: answer.storageRootPath,
          hostId: answer.hostId,
        });
        if (resolved === null) return;
        event.preventDefault();
        event.stopPropagation();
        if (resolved.kind === "external-html") {
          openInExternalBrowser(resolved.url);
        } else {
          navigate.experimental_openFilePreview({
            target: { kind: "host", hostId: answer.hostId, path: resolved.path },
            location: null,
          });
        }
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
