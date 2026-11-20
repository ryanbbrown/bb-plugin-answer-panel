import { useEffect, useState } from "react";
import { Markdown, definePluginApp, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { NativeHtml } from "./native-html";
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

function AnswerTab({ threadId }: { threadId: string }) {
  const state = useAnswer(threadId);
  const navigate = useBbNavigate();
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
      <div className="size-full overflow-auto p-4">
        <NativeHtml
          content={answer.content}
          baseUrl={answer.baseUrl}
          threadId={threadId}
          hostId={answer.hostId}
          storageRootPath={answer.storageRootPath}
        />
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
