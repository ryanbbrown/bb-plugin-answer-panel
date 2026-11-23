import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Markdown, definePluginApp, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { NativeHtml } from "./native-html";
import type { Answer, rpcContract } from "./server";

const POLL_MS = 1000;
const UNDO_MS = 5000;
const NO_DONE: readonly string[] = [];

type Shown = Exclude<Answer, { kind: "none" } | { kind: "unchanged" }>;
type State =
  | { kind: "loading" }
  | { kind: "none" }
  | { kind: "error"; message: string }
  | { kind: "shown"; answer: Shown };

/** Reads the thread's answer file once a second while the page is visible. */
function useAnswer(threadId: string): State {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let knownVersion: string | null = null;

    const tick = async () => {
      if (document.visibilityState === "visible") {
        try {
          const result = await rpc.call("read", { threadId, knownVersion });
          if (stopped) return;
          if (result.kind === "none") {
            knownVersion = null;
            setState({ kind: "none" });
          } else if (result.kind !== "unchanged") {
            knownVersion = result.version;
            setState({ kind: "shown", answer: result });
          }
        } catch (error) {
          if (stopped) return;
          knownVersion = null;
          setState({ kind: "error", message: error instanceof Error ? error.message : String(error) });
        }
      }
      if (!stopped) timer = setTimeout(() => void tick(), POLL_MS);
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [rpc, threadId]);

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
