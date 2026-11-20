import { useEffect, useMemo, useRef, useState } from "react";
import { Markdown, definePluginApp, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { buildSrcDoc, parseFrameMessage, resolveLink } from "./frame";
import type { Answer, rpcContract } from "./server";

const POLL_MS = 1000;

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
    let knownSha256: string | null = null;

    const tick = async () => {
      if (document.visibilityState === "visible") {
        try {
          const result = await rpc.call("read", { threadId, knownSha256 });
          if (stopped) return;
          if (result.kind === "none") {
            knownSha256 = null;
            setState({ kind: "none" });
          } else if (result.kind !== "unchanged") {
            knownSha256 = result.sha256;
            setState({ kind: "shown", answer: result });
          }
        } catch (error) {
          if (stopped) return;
          knownSha256 = null;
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

function HtmlAnswer({ threadId, answer }: { threadId: string; answer: Shown }) {
  const navigate = useBbNavigate();
  const frame = useRef<HTMLIFrameElement>(null);
  const scrollY = useRef(0);
  // Rebuilt only when the answer changes; the saved scroll position goes into the new document.
  const srcDoc = useMemo(
    () => buildSrcDoc(answer.content, answer.baseUrl, scrollY.current),
    [answer],
  );

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      const message = parseFrameMessage(event.data);
      if (message === null) return;
      if (message.kind === "scroll") {
        scrollY.current = message.y;
        return;
      }
      const target = resolveLink(message.href);
      if (target === null) return;
      if (target.kind === "url") navigate.openUrl(target.url);
      else if (target.kind === "thread") navigate.toThread(target.threadId, { split: true });
      else if (target.kind === "host-file") {
        navigate.experimental_openFilePreview({
          target: { kind: "host", hostId: answer.hostId, path: target.path },
          location: null,
        });
      } else {
        navigate.experimental_openFilePreview({
          target: { kind: "thread-storage", threadId, path: target.path },
          location: null,
        });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [navigate, threadId, answer.hostId]);

  return (
    <iframe
      ref={frame}
      title="Answer"
      srcDoc={srcDoc}
      sandbox="allow-scripts allow-forms"
      className="block size-full min-h-0 flex-1 border-0"
    />
  );
}

function AnswerTab({ threadId }: { threadId: string }) {
  const state = useAnswer(threadId);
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
      <div className="flex size-full min-h-0 flex-col">
        <HtmlAnswer threadId={threadId} answer={answer} />
      </div>
    );
  }
  return (
    <div className="size-full overflow-auto p-4">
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
