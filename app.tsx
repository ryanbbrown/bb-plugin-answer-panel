import { useEffect, useState } from "react";
import { Markdown, definePluginApp, experimental_useAppPanel, useRpc } from "@get-bb/plugin-sdk/app";
import { NativeHtml, type OpenFile } from "./native-html";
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

/** Opens a file in BB's built-in preview tab and selects that tab. */
function useOpenFile(threadId: string): OpenFile {
  const rpc = useRpc<typeof rpcContract>();
  const panel = experimental_useAppPanel();
  return (file) => {
    void (async () => {
      const { path } = await rpc.call("openPreview", { threadId, file });
      // The new tab reaches this client through BB's tab sync, so wait for it.
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const tab = panel
          .getTabs()
          .tabs.find((candidate) => candidate.detail.kind === "file" && candidate.detail.path === path);
        if (tab !== undefined) {
          panel.selectTab(tab.key);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    })();
  };
}

function AnswerTab({ threadId }: { threadId: string }) {
  const state = useAnswer(threadId);
  const openFile = useOpenFile(threadId);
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
          openFile={openFile}
        />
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
