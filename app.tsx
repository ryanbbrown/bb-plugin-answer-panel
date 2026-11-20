import { useEffect, useMemo, useState } from "react";
import { Markdown, definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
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

/** bb's theme custom properties, so an HTML answer can use var(--foreground) and the like. */
function themeCss(): string {
  const style = getComputedStyle(document.documentElement);
  const vars: string[] = [];
  for (let i = 0; i < style.length; i++) {
    const name = style.item(i);
    if (name.startsWith("--")) vars.push(`${name}:${style.getPropertyValue(name)};`);
  }
  return `:root{${vars.join("")}}`;
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function HtmlAnswer({ answer }: { answer: Shown }) {
  const srcDoc = useMemo(() => {
    const base = new URL(answer.baseUrl, window.location.href).href;
    const head = [
      `<base href="${escapeAttribute(base)}">`,
      `<style>${themeCss()}html{color-scheme:light dark;background:var(--background)}body{margin:0;padding:16px;color:var(--foreground);font-family:system-ui,sans-serif}</style>`,
    ].join("");
    const match = /<head(\s[^>]*)?>/i.exec(answer.content);
    if (match) {
      const at = match.index + match[0].length;
      return answer.content.slice(0, at) + head + answer.content.slice(at);
    }
    return `<!doctype html><html><head>${head}</head><body>${answer.content}</body></html>`;
  }, [answer]);
  return (
    <iframe
      title="Answer"
      srcDoc={srcDoc}
      sandbox="allow-scripts allow-forms allow-popups"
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
        No answer yet. The agent writes it to <code>$BB_THREAD_STORAGE/answer.md</code> or{" "}
        <code>answer.html</code>.
      </p>
    );
  }
  const { answer } = state;
  if (answer.kind === "html") {
    return (
      <div className="flex size-full min-h-0 flex-col">
        <HtmlAnswer answer={answer} />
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
