/** Renders an HTML answer as normal BB page content, with BB's own link components. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  UrlLink,
  experimental_FileLink as FileLink,
  useBbNavigate,
  type ExperimentalLiveFileTarget,
} from "@get-bb/plugin-sdk/app";
import type { HistoryEntry } from "./server";

export interface AnswerHistoryController {
  mode: "latest" | "entry" | "all";
  totalCount: number;
  position: number;
  canOlder: boolean;
  canNewer: boolean;
  hasNewAnswer: boolean;
  entries: readonly HistoryEntry[];
  activeEntry: HistoryEntry | null;
  latestHistoryId: number | null;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  onOlder: () => void;
  onNewer: () => void;
  onToggleAll: () => void;
  onJumpLatest: () => void;
  onLoadMore: () => void;
}

/** Styles plain semantic HTML in BB's theme. The answer's own CSS comes after it and wins. */
// b,strong use 700: a copy puts the computed font-weight on the clipboard, and Slack pastes a weight under 700 as plain text.
const BASE_CSS = `
color:var(--foreground);font-size:14px;line-height:1.55;overflow-wrap:anywhere;
h1,h2,h3,h4{line-height:1.3;margin:1.2em 0 .5em;font-weight:600}
h1{font-size:1.35em}h2{font-size:1.15em}h3{font-size:1em}
.answer-pane-top>:first-child,.answer-pane-entry-body>:first-child{margin-top:0}
p,ul,ol,table,pre{margin:.6em 0}
ul,ol{padding-left:1.4em}ul{list-style:disc}ol{list-style:decimal}li{margin:.25em 0}
hr{border:0;border-top:1px solid var(--border);margin:1.4em 0}
a{color:var(--primary);text-decoration:underline;text-underline-offset:2px;cursor:pointer}
code{font-family:var(--font-mono,ui-monospace,monospace);font-size:.9em;background:var(--muted);border-radius:4px;padding:.1em .3em}
pre{background:var(--muted);border-radius:var(--radius,6px);padding:10px 12px;overflow:auto}
pre code{background:none;padding:0}
table{border-collapse:collapse;width:100%!important;max-width:none!important;table-layout:auto!important;font-size:.95em}
th,td{border:1px solid var(--border);padding:4px 8px;text-align:left;vertical-align:top}
th,td,th :not(pre,pre *),td :not(pre,pre *){white-space:normal!important;overflow-wrap:break-word!important;word-break:normal!important}
.answer-pane-table-tight :is(th,td,th :not(pre,pre *),td :not(pre,pre *)){overflow-wrap:anywhere!important}
th,td{min-width:0!important;max-width:none!important}
th{background:var(--muted);font-weight:600}
.answer-pane-table{overflow-x:auto}
.answer-pane-resizable{position:relative}
.answer-pane-col-resize{position:absolute;top:0;right:-3px;width:6px;height:100%;cursor:col-resize;touch-action:none;user-select:none;z-index:1}
.answer-pane-col-resize:hover,.answer-pane-col-resize:active{background:var(--primary);opacity:.5}
blockquote{margin:.6em 0;padding-left:12px;border-left:3px solid var(--border);color:var(--muted-foreground)}
img,svg{max-width:100%}
b,strong{font-weight:700}
.answer-pane-topic{display:flex;align-items:baseline;gap:8px}
.answer-pane-topic-text{flex:1;min-width:0}
.answer-pane-done{flex:none;display:inline-flex;align-items:center;gap:4px;border:1px solid var(--border);border-radius:6px;padding:1px 8px;font-size:12px;font-weight:500;color:var(--muted-foreground);background:transparent;cursor:pointer}
.answer-pane-done:hover{color:var(--foreground);background:var(--muted)}
.answer-pane-heading{display:flex;align-items:center;gap:8px;min-width:0}
.answer-pane-heading-text{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.answer-pane-history-controls{flex:none;display:inline-flex;align-items:center;gap:4px;font-family:var(--font-sans,system-ui,-apple-system,sans-serif);font-size:12px;font-weight:500;font-style:normal;line-height:1.4;letter-spacing:normal;text-transform:none;text-decoration:none;color:var(--muted-foreground);white-space:nowrap}
.answer-pane-history-btn{flex:none;display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--border);border-radius:6px;padding:1px 7px;font-family:inherit;font-size:12px;font-weight:500;font-style:normal;line-height:1.4;letter-spacing:normal;text-transform:none;text-decoration:none;color:var(--muted-foreground);background:transparent;cursor:pointer;white-space:nowrap}
.answer-pane-history-btn:hover:not(:disabled){color:var(--foreground);background:var(--muted)}
.answer-pane-history-btn:disabled{opacity:.4;cursor:default}
.answer-pane-history-btn-active{color:var(--foreground);background:var(--muted);border-color:var(--muted-foreground)}
.answer-pane-history-btn-new{color:var(--primary);border-color:var(--primary);background:color-mix(in srgb,var(--primary) 10%,transparent)}
.answer-pane-history-btn-new:hover:not(:disabled){color:var(--primary);background:color-mix(in srgb,var(--primary) 18%,transparent)}
.answer-pane-history-pos{flex:none;color:var(--muted-foreground);font-size:12px;font-weight:500;font-variant-numeric:tabular-nums;padding:0 2px;white-space:nowrap;user-select:none}
.answer-pane-history-banner{display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;margin:0 0 10px;padding:5px 8px;border:1px solid var(--border);border-radius:6px;background:var(--muted);font-size:12px;line-height:1.4;color:var(--muted-foreground)}
.answer-pane-history-time{flex:none;white-space:nowrap;font-weight:500;color:var(--foreground)}
.answer-pane-history-sep{flex:none;white-space:nowrap}
.answer-pane-history-prompt{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:1;overflow-wrap:normal}
.answer-pane-history-spacer{flex:1;min-width:0}
.answer-pane-history-badge{flex:none;white-space:nowrap;border:1px solid var(--border);border-radius:4px;padding:0 5px;font-size:11px;font-weight:500;color:var(--foreground);background:var(--background)}
.answer-pane-history-feed{max-height:60vh;overflow-y:auto;border:1px solid var(--border);border-radius:8px;margin:0 0 12px;background:var(--background)}
.answer-pane-history-item{border-bottom:1px solid var(--border)}
.answer-pane-history-item:last-child{border-bottom:0}
.answer-pane-history-item-header{display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;padding:6px 10px;background:var(--muted);border-bottom:1px solid var(--border);font-size:12px;line-height:1.4;color:var(--muted-foreground)}
.answer-pane-history-item-body{padding:10px 12px}
.answer-pane-history-feed-footer{display:flex;justify-content:center;padding:8px;border-top:1px solid var(--border)}
.answer-pane-history-status{padding:10px 12px;font-size:12px;color:var(--muted-foreground)}
.answer-pane-history-error{margin:0 0 8px;font-size:12px;color:var(--destructive)}
.answer-pane-hidden{display:none!important}
`;

const CHECK_ICON =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

/** Trimmed text with runs of whitespace collapsed; the identity of a topic heading. Same rule as the server. */
function headingKey(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isAnswerHeading(element: Element): boolean {
  return element.tagName === "H2" && headingKey(element.textContent ?? "").toLowerCase() === "answer";
}

function isForYou(element: Element): boolean {
  return element.tagName === "H2" && headingKey(element.textContent ?? "").toLowerCase() === "for you";
}

/** The "For you" <h2>, the element where its topics end, and its section divider <hr>. */
function forYouSection(container: HTMLElement): { heading: Element; end: Element | null; rule: Element | null } | null {
  const children = Array.from(container.children);
  const start = children.findIndex(isForYou);
  if (start < 0) return null;
  const nextH2Index = children.findIndex((child, index) => index > start && child.tagName === "H2");
  const nextH2 = nextH2Index >= 0 ? children[nextH2Index]! : null;
  const beforeNextH2 = nextH2Index - 1 > start ? children[nextH2Index - 1] : undefined;
  const trailingRule = beforeNextH2?.tagName === "HR" ? beforeNextH2 : null;
  const beforeHeading = start > 0 ? children[start - 1] : undefined;
  const leadingRule = nextH2 === null && beforeHeading?.tagName === "HR" ? beforeHeading : null;
  return {
    heading: children[start]!,
    end: trailingRule ?? nextH2,
    rule: trailingRule ?? leadingRule,
  };
}

/** The <h3> topic headings of the "For you" section: from <h2>For you</h2> to the next <h2>. */
function forYouHeadings(container: HTMLElement): HTMLElement[] {
  const children = Array.from(container.children);
  const start = children.findIndex(isForYou);
  if (start < 0) return [];
  const headings: HTMLElement[] = [];
  for (const child of children.slice(start + 1)) {
    if (child.tagName === "H2") break;
    if (child.tagName === "H3" && child instanceof HTMLElement) headings.push(child);
  }
  return headings;
}

/** Adds a Done button to each "For you" topic heading, and keeps the heading's key in `data-topic`. */
function addDoneButtons(container: HTMLElement, onDone: (key: string) => void): void {
  for (const heading of forYouHeadings(container)) {
    const key = headingKey(heading.textContent ?? "");
    if (key === "") continue;
    heading.dataset.topic = key;
    const text = document.createElement("span");
    text.className = "answer-pane-topic-text";
    text.append(...Array.from(heading.childNodes));
    const button = document.createElement("button");
    button.type = "button";
    button.className = "answer-pane-done";
    button.title = "Mark as done";
    button.innerHTML = `${CHECK_ICON}Done`;
    button.addEventListener("click", () => onDone(key));
    heading.classList.add("answer-pane-topic");
    heading.append(text, button);
  }
}

const MIN_COLUMN_WIDTH = 40;

/** Column widths as fractions of the table width, by table header text, so that they stay when the agent rewrites the answer. */
type ColumnWidths = Map<string, number[]>;

function headerKey(row: HTMLTableRowElement): string {
  return Array.from(row.cells, (cell) => `${cell.colSpan}:${headingKey(cell.textContent ?? "")}`).join("|");
}

/** Gives the table fixed layout with a <colgroup> of widths in fractions of the table width, and returns its <col> elements. */
function setColumnWidths(table: HTMLTableElement, fractions: number[]): HTMLTableColElement[] {
  table.querySelectorAll("colgroup,col").forEach((element) => element.remove());
  const group = document.createElement("colgroup");
  const cols = fractions.map((fraction) => {
    const col = document.createElement("col");
    col.style.width = `${fraction * 100}%`;
    return col;
  });
  group.append(...cols);
  table.insertBefore(group, table.caption?.nextSibling ?? table.firstChild);
  table.style.setProperty("table-layout", "fixed", "important");
  return cols;
}

/** Current widths of the table's columns in pixels, measured from its first row. */
function measureColumns(row: HTMLTableRowElement): number[] {
  return Array.from(row.cells).flatMap((cell) => Array<number>(cell.colSpan).fill(cell.getBoundingClientRect().width / cell.colSpan));
}

/**
 * Puts each table in a horizontal scroll box and adds a drag handle between each two columns of its first row.
 * Dragging a handle moves width between the two columns beside it, so the table keeps the pane width.
 */
function makeColumnsResizable(container: HTMLElement, saved: ColumnWidths): () => void {
  // Measure again at each width change: a hidden pane measures 0, and the pane width can change.
  const fit = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      const table = target.firstElementChild;
      if (!(table instanceof HTMLTableElement) || target.clientWidth === 0) continue;
      table.classList.remove("answer-pane-table-tight");
      // Words break only between letters when the table cannot fit the pane otherwise.
      if (table.offsetWidth > target.clientWidth) table.classList.add("answer-pane-table-tight");
    }
  });
  for (const table of Array.from(container.querySelectorAll("table"))) {
    const header = table.rows[0];
    if (header === undefined || header.cells.length === 0) continue;
    const key = headerKey(header);
    const wrapper = document.createElement("div");
    wrapper.className = "answer-pane-table";
    table.replaceWith(wrapper);
    wrapper.append(table);
    fit.observe(wrapper);
    const cells = Array.from(header.cells);
    const count = cells.reduce((sum, cell) => sum + cell.colSpan, 0);
    const known = saved.get(key);
    if (known?.length === count) setColumnWidths(table, known);
    let column = 0;
    for (const cell of cells.slice(0, -1)) {
      column += cell.colSpan;
      const index = column - 1;
      const handle = document.createElement("span");
      handle.className = "answer-pane-col-resize";
      handle.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        const widths = measureColumns(header);
        const total = widths.reduce((sum, width) => sum + width, 0);
        const fractions = widths.map((width) => width / total);
        const cols = setColumnWidths(table, fractions);
        const startX = event.clientX;
        const [left, right] = [widths[index]!, widths[index + 1]!];
        handle.setPointerCapture(event.pointerId);
        const onMove = (move: PointerEvent) => {
          const delta = Math.min(Math.max(move.clientX - startX, MIN_COLUMN_WIDTH - left), right - MIN_COLUMN_WIDTH);
          fractions[index] = (left + delta) / total;
          fractions[index + 1] = (right - delta) / total;
          cols[index]!.style.width = `${fractions[index] * 100}%`;
          cols[index + 1]!.style.width = `${fractions[index + 1] * 100}%`;
        };
        const onUp = () => {
          handle.removeEventListener("pointermove", onMove);
          handle.removeEventListener("pointerup", onUp);
          handle.removeEventListener("pointercancel", onUp);
          saved.set(key, [...fractions]);
        };
        handle.addEventListener("pointermove", onMove);
        handle.addEventListener("pointerup", onUp);
        handle.addEventListener("pointercancel", onUp);
      });
      cell.classList.add("answer-pane-resizable");
      cell.append(handle);
    }
  }
  return () => fit.disconnect();
}

const REMOVED_ELEMENTS = "script,iframe,frame,object,embed,base,meta,link,noscript,template,form";

/** Where a link in an answer points. */
type LinkTarget =
  | { kind: "url"; url: string }
  | { kind: "thread"; threadId: string }
  | { kind: "host-file"; path: string }
  | { kind: "storage-file"; path: string };

/**
 * Link forms: an http(s) URL, `thread:<id>` (also `@thread:<id>`), an absolute file path
 * on the thread's machine, or a path relative to the thread's storage folder.
 */
function resolveLink(href: string): LinkTarget | null {
  const value = href.trim();
  if (/^https?:\/\//i.test(value)) return { kind: "url", url: value };
  const thread = /^@?thread:(thr_[A-Za-z0-9_-]+)/.exec(value);
  if (thread) return { kind: "thread", threadId: thread[1]! };
  const local = value.replace(/^file:\/\//i, "");
  if (/^[a-z][a-z0-9+.-]*:/i.test(local)) return null;
  let path: string;
  try {
    path = decodeURI(local.split("#")[0]!);
  } catch {
    return null;
  }
  if (path === "") return null;
  if (path.startsWith("/")) return { kind: "host-file", path };
  if (path.split("/").includes("..")) return null;
  return { kind: "storage-file", path: path.replace(/^\.\//, "") };
}

interface Link {
  slot: HTMLElement;
  target: LinkTarget;
  html: string;
  title: string | null;
}

/** Parses the answer, removes active content, and returns the body, the CSS, and the links. */
function prepare(content: string, baseUrl: string): { body: HTMLElement; css: string; links: Omit<Link, "slot">[]; slots: HTMLElement[] } {
  const doc = new DOMParser().parseFromString(content, "text/html");
  const css = Array.from(doc.querySelectorAll("style"))
    .map((style) => style.textContent ?? "")
    .join("\n");
  doc.querySelectorAll("style").forEach((style) => style.remove());
  doc.querySelectorAll(REMOVED_ELEMENTS).forEach((element) => element.remove());
  const base = new URL(baseUrl, window.location.href);
  for (const element of Array.from(doc.body.querySelectorAll("*"))) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value.trim();
      if (name.startsWith("on") || /^\s*javascript:/i.test(value)) {
        element.removeAttribute(attribute.name);
      } else if (name === "src" && !/^(https?:|data:image\/)/i.test(value)) {
        element.setAttribute("src", new URL(value, base).href);
      }
    }
  }
  const links: Omit<Link, "slot">[] = [];
  const slots: HTMLElement[] = [];
  for (const anchor of Array.from(doc.body.querySelectorAll("a"))) {
    if (!(anchor instanceof HTMLAnchorElement)) continue;
    const href = anchor.getAttribute("href") ?? "";
    if (href.startsWith("#")) continue;
    const target = resolveLink(href);
    const slot = doc.createElement("span");
    if (target === null) {
      slot.innerHTML = anchor.innerHTML;
    } else {
      links.push({ target, html: anchor.innerHTML, title: anchor.getAttribute("title") });
      slots.push(slot);
    }
    anchor.replaceWith(slot);
  }
  return { body: doc.body, css, links, slots };
}

/** A file link rendered with BB's native FileLink so clicks preview the file and right-click shows BB's menu. */
function FileAnswerLink({
  html,
  title,
  target,
}: {
  html: string;
  title?: string;
  target: ExperimentalLiveFileTarget;
}): ReactNode {
  return (
    <FileLink target={target} location={null} title={title}>
      <span dangerouslySetInnerHTML={{ __html: html }} />
    </FileLink>
  );
}

function AnswerLink({
  link,
  threadId,
  hostId,
}: {
  link: Link;
  threadId: string;
  hostId: string;
}): ReactNode {
  const navigate = useBbNavigate();
  const children = <span dangerouslySetInnerHTML={{ __html: link.html }} />;
  const title = link.title ?? undefined;
  switch (link.target.kind) {
    case "url":
      return (
        <UrlLink href={link.target.url} title={title}>
          {children}
        </UrlLink>
      );
    case "host-file":
      return (
        <FileAnswerLink
          html={link.html}
          title={title}
          target={{ kind: "host", hostId, path: link.target.path }}
        />
      );
    case "storage-file":
      return (
        <FileAnswerLink
          html={link.html}
          title={title}
          target={{ kind: "thread-storage", threadId, path: link.target.path }}
        />
      );
    case "thread": {
      const target = link.target.threadId;
      return (
        <a
          href="#"
          title={title}
          onClick={(event) => {
            event.preventDefault();
            navigate.toThread(target);
          }}
        >
          {children}
        </a>
      );
    }
  }
}

function formatRelativeTime(timestampMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 45) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  const date = new Date(timestampMs);
  const now = new Date(nowMs);
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

function AnswerFragment({
  entryId,
  html,
  stylesCss,
  baseUrl,
  threadId,
  hostId,
  columnWidths,
}: {
  entryId: number;
  html: string;
  stylesCss: string;
  baseUrl: string;
  threadId: string;
  hostId: string;
  columnWidths: ColumnWidths;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [links, setLinks] = useState<Link[]>([]);
  const scopeClass = `answer-pane-entry-${entryId}`;

  useLayoutEffect(() => {
    const container = root.current;
    if (container === null) return;
    const { body, css, links: found, slots } = prepare(html, baseUrl);
    const combinedCss = [stylesCss, css].filter((part) => part.trim() !== "").join("\n");
    const children: Node[] = [];
    if (combinedCss !== "") {
      const style = document.createElement("style");
      style.textContent = `.${scopeClass}{${combinedCss}}`;
      children.push(style);
    }
    children.push(...Array.from(body.childNodes));
    container.replaceChildren(...children);
    const stopFit = makeColumnsResizable(container, columnWidths);
    setLinks(found.map((link, index) => ({ ...link, slot: slots[index]! })));
    return stopFit;
  }, [entryId, html, stylesCss, baseUrl, columnWidths, scopeClass]);

  return (
    <>
      <div ref={root} className={`answer-pane-entry-body ${scopeClass}`} />
      {links.map((link, index) =>
        createPortal(<AnswerLink link={link} threadId={threadId} hostId={hostId} />, link.slot, String(index)),
      )}
    </>
  );
}

function AnswerHistoryControls({ history }: { history: AnswerHistoryController }) {
  if (history.totalCount <= 1) return null;
  const showNewInHeader = history.hasNewAnswer && history.mode === "all";
  return (
    <>
      {showNewInHeader && (
        <button
          type="button"
          className="answer-pane-history-btn answer-pane-history-btn-new"
          onClick={history.onJumpLatest}
        >
          New answer
        </button>
      )}
      <button
        type="button"
        className="answer-pane-history-btn"
        aria-label="Older answer"
        title="Older answer"
        disabled={!history.canOlder || history.loading}
        onClick={history.onOlder}
      >
        ‹
      </button>
      <span className="answer-pane-history-pos">
        {history.position} / {history.totalCount}
      </span>
      <button
        type="button"
        className="answer-pane-history-btn"
        aria-label="Newer answer"
        title="Newer answer"
        disabled={!history.canNewer || history.loading}
        onClick={history.onNewer}
      >
        ›
      </button>
      <button
        type="button"
        className={`answer-pane-history-btn${history.mode === "all" ? " answer-pane-history-btn-active" : ""}`}
        aria-pressed={history.mode === "all"}
        title={history.mode === "all" ? "Close all answers" : "Show all answers"}
        onClick={history.onToggleAll}
      >
        All
      </button>
    </>
  );
}

function AnswerHistoryBody({
  history,
  baseUrl,
  threadId,
  hostId,
  columnWidths,
}: {
  history: AnswerHistoryController;
  baseUrl: string;
  threadId: string;
  hostId: string;
  columnWidths: ColumnWidths;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [history.mode, history.activeEntry?.id, history.entries.length]);

  if (history.mode === "entry") {
    const entry = history.activeEntry;
    if (entry === null) {
      return (
        <>
          {history.error !== null && <p className="answer-pane-history-error">{history.error}</p>}
          {history.loading && <div className="answer-pane-history-status">Loading answer…</div>}
        </>
      );
    }
    return (
      <>
        {history.error !== null && <p className="answer-pane-history-error">{history.error}</p>}
        <div className="answer-pane-history-banner">
          <span className="answer-pane-history-time" title={new Date(entry.recordedAtMs).toLocaleString()}>
            {formatRelativeTime(entry.recordedAtMs, nowMs)}
          </span>
          {entry.promptPreview !== null ? (
            <>
              <span className="answer-pane-history-sep" aria-hidden="true">
                ·
              </span>
              <span className="answer-pane-history-prompt" title={entry.promptPreview}>
                {entry.promptPreview}
              </span>
            </>
          ) : (
            <span className="answer-pane-history-spacer" />
          )}
          <button
            type="button"
            className={`answer-pane-history-btn${history.hasNewAnswer ? " answer-pane-history-btn-new" : ""}`}
            onClick={history.onJumpLatest}
          >
            {history.hasNewAnswer ? "New answer" : "Back to latest"}
          </button>
        </div>
        <AnswerFragment
          key={entry.id}
          entryId={entry.id}
          html={entry.answerHtml}
          stylesCss={entry.stylesCss}
          baseUrl={baseUrl}
          threadId={threadId}
          hostId={hostId}
          columnWidths={columnWidths}
        />
      </>
    );
  }

  if (history.mode === "all") {
    return (
      <>
        {history.error !== null && <p className="answer-pane-history-error">{history.error}</p>}
        <div className="answer-pane-history-feed">
          {history.entries.length === 0 && history.loading ? (
            <div className="answer-pane-history-status">Loading history…</div>
          ) : history.entries.length === 0 ? (
            <div className="answer-pane-history-status">No past answers yet.</div>
          ) : (
            history.entries.map((entry, index) => {
              const isLatest =
                history.latestHistoryId !== null ? entry.id === history.latestHistoryId : index === 0;
              return (
                <div key={entry.id} className="answer-pane-history-item">
                  <div className="answer-pane-history-item-header">
                    <span className="answer-pane-history-time" title={new Date(entry.recordedAtMs).toLocaleString()}>
                      {formatRelativeTime(entry.recordedAtMs, nowMs)}
                    </span>
                    {isLatest && <span className="answer-pane-history-badge">Latest</span>}
                    {entry.promptPreview !== null && (
                      <>
                        <span className="answer-pane-history-sep" aria-hidden="true">
                          ·
                        </span>
                        <span className="answer-pane-history-prompt" title={entry.promptPreview}>
                          {entry.promptPreview}
                        </span>
                      </>
                    )}
                  </div>
                  <div className="answer-pane-history-item-body">
                    <AnswerFragment
                      entryId={entry.id}
                      html={entry.answerHtml}
                      stylesCss={entry.stylesCss}
                      baseUrl={baseUrl}
                      threadId={threadId}
                      hostId={hostId}
                      columnWidths={columnWidths}
                    />
                  </div>
                </div>
              );
            })
          )}
          {history.hasMore && (
            <div className="answer-pane-history-feed-footer">
              <button
                type="button"
                className="answer-pane-history-btn"
                disabled={history.loadingMore || history.loading}
                onClick={history.onLoadMore}
              >
                {history.loadingMore ? "Loading…" : "Load older"}
              </button>
            </div>
          )}
        </div>
      </>
    );
  }

  return history.error !== null ? <p className="answer-pane-history-error">{history.error}</p> : null;
}

function syncHeadingAttributes(target: Element, source: Element): void {
  for (const attr of Array.from(target.attributes)) {
    if (attr.name !== "class") target.removeAttribute(attr.name);
  }
  for (const attr of Array.from(source.attributes)) {
    if (attr.name !== "class") target.setAttribute(attr.name, attr.value);
  }
  target.className = source.className;
  target.classList.add("answer-pane-heading");
}

export function NativeHtml({
  content,
  baseUrl,
  threadId,
  hostId,
  storageRootPath,
  hiddenTopics,
  onDone,
  history,
}: {
  content: string;
  baseUrl: string;
  threadId: string;
  hostId: string;
  storageRootPath: string;
  /** Keys of "For you" topics to hide. */
  hiddenTopics: ReadonlySet<string>;
  onDone: (key: string) => void;
  history: AnswerHistoryController;
}) {
  const root = useRef<HTMLDivElement>(null);
  const styleRef = useRef<HTMLStyleElement>(null);
  const topLiveRef = useRef<HTMLDivElement>(null);
  const restLiveRef = useRef<HTMLDivElement>(null);
  const answerHeadingRef = useRef<Element | null>(null);
  const [links, setLinks] = useState<Link[]>([]);
  const [hasAnswerHeading, setHasAnswerHeading] = useState(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const columnWidths = useRef<ColumnWidths>(new Map());
  const liveAnswerElsRef = useRef<Element[]>([]);

  // Persistent portal slot keeps header controls mounted and focused across live updates.
  const controlsSlotRef = useRef<HTMLSpanElement | null>(null);
  if (controlsSlotRef.current === null) {
    const slot = document.createElement("span");
    slot.className = "answer-pane-history-controls";
    controlsSlotRef.current = slot;
  }

  const isOverriding = hasAnswerHeading && history.totalCount > 1 && history.mode !== "latest";
  const showHistorySlot = isOverriding || (hasAnswerHeading && history.error !== null);
  const isOverridingRef = useRef(isOverriding);
  isOverridingRef.current = isOverriding;

  useLayoutEffect(() => {
    const topLive = topLiveRef.current;
    const restLive = restLiveRef.current;
    const styleEl = styleRef.current;
    if (topLive === null || restLive === null || styleEl === null) return;
    const { body, css, links: found, slots } = prepare(content, baseUrl);
    // Base styles apply to the whole pane; the answer's own CSS applies only to live sections.
    styleEl.textContent = `.answer-pane-html{${BASE_CSS}}\n.answer-pane-live{${css}}`;

    const children = Array.from(body.children);
    const answerIdx = children.findIndex(isAnswerHeading);
    const stopFits: Array<() => void> = [];

    if (answerIdx >= 0) {
      const parsedHeading = children[answerIdx]!;
      const nextH2Index = children.findIndex((child, index) => index > answerIdx && child.tagName === "H2");
      const hasNextH2 = nextH2Index >= 0;
      const beforeNextH2 = hasNextH2 && nextH2Index - 1 > answerIdx ? children[nextH2Index - 1]! : null;
      const restStartElement =
        hasNextH2 && beforeNextH2?.tagName === "HR" ? beforeNextH2 : hasNextH2 ? children[nextH2Index]! : null;

      const beforeNodes: Node[] = [];
      const answerNodes: Node[] = [];
      const restNodes: Node[] = [];
      let region: "before" | "answer" | "rest" = "before";
      for (const node of Array.from(body.childNodes)) {
        if (node === parsedHeading) {
          region = "answer";
          continue;
        }
        if (restStartElement !== null && node === restStartElement) {
          region = "rest";
        }
        if (region === "before") {
          beforeNodes.push(node);
        } else if (region === "answer") {
          if (node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim() !== "") {
            const wrapper = document.createElement("span");
            wrapper.append(node);
            answerNodes.push(wrapper);
          } else {
            answerNodes.push(node);
          }
        } else {
          restNodes.push(node);
        }
      }

      // Reuse the mounted <h2>Answer</h2> in place so controls stay attached and keep focus.
      let activeHeading = answerHeadingRef.current;
      if (activeHeading !== null && activeHeading.parentElement === topLive) {
        while (activeHeading.previousSibling !== null) activeHeading.previousSibling.remove();
        while (activeHeading.nextSibling !== null) activeHeading.nextSibling.remove();
        syncHeadingAttributes(activeHeading, parsedHeading);
        const textSpan = activeHeading.querySelector<HTMLElement>(":scope > .answer-pane-heading-text");
        if (textSpan !== null) {
          textSpan.replaceChildren(...Array.from(parsedHeading.childNodes));
        } else {
          const nextText = document.createElement("span");
          nextText.className = "answer-pane-heading-text";
          nextText.append(...Array.from(parsedHeading.childNodes));
          activeHeading.replaceChildren(nextText, controlsSlotRef.current!);
        }
        activeHeading.before(...beforeNodes);
        activeHeading.after(...answerNodes);
      } else {
        const text = document.createElement("span");
        text.className = "answer-pane-heading-text";
        text.append(...Array.from(parsedHeading.childNodes));
        parsedHeading.classList.add("answer-pane-heading");
        parsedHeading.append(text, controlsSlotRef.current!);
        topLive.replaceChildren(...beforeNodes, parsedHeading, ...answerNodes);
        activeHeading = parsedHeading;
        answerHeadingRef.current = activeHeading;
      }

      restLive.replaceChildren(...restNodes);

      addDoneButtons(topLive, (key) => onDoneRef.current(key));
      addDoneButtons(restLive, (key) => onDoneRef.current(key));
      stopFits.push(makeColumnsResizable(topLive, columnWidths.current));
      if (restLive.childNodes.length > 0) {
        stopFits.push(makeColumnsResizable(restLive, columnWidths.current));
      }

      // Collect live Answer elements after makeColumnsResizable so table wrappers are tracked and hidden too.
      const liveAnswerEls: Element[] = [];
      for (let el = activeHeading.nextElementSibling; el !== null; el = el.nextElementSibling) {
        el.classList.toggle("answer-pane-hidden", isOverridingRef.current);
        liveAnswerEls.push(el);
      }
      liveAnswerElsRef.current = liveAnswerEls;
      setHasAnswerHeading(true);
    } else {
      answerHeadingRef.current = null;
      liveAnswerElsRef.current = [];
      topLive.replaceChildren(...Array.from(body.childNodes));
      restLive.replaceChildren();
      addDoneButtons(topLive, (key) => onDoneRef.current(key));
      stopFits.push(makeColumnsResizable(topLive, columnWidths.current));
      setHasAnswerHeading(false);
    }

    setLinks(found.map((link, index) => ({ ...link, slot: slots[index]! })));
    return () => {
      for (const stop of stopFits) stop();
    };
  }, [content, baseUrl]);

  useLayoutEffect(() => {
    for (const element of liveAnswerElsRef.current) {
      element.classList.toggle("answer-pane-hidden", isOverriding);
    }
  }, [isOverriding, content, baseUrl]);

  // Each topic spans from its <h3> to the next <h3> or the end of "For you".
  // Hides a trailing divider <hr> on the last visible topic, or the whole section when all topics are hidden.
  useLayoutEffect(() => {
    const container = root.current;
    if (container === null) return;
    for (const live of Array.from(container.querySelectorAll<HTMLElement>(":scope > .answer-pane-live"))) {
      const section = forYouSection(live);
      if (section === null) continue;
      const headings = forYouHeadings(live);
      const hidden = headings.map((heading) => hiddenTopics.has(heading.dataset.topic ?? ""));
      const lastVisible = hidden.lastIndexOf(false);
      for (let i = 0; i < headings.length; i++) {
        const hide = hidden[i]!;
        const stop = headings[i + 1] ?? section.end;
        let lastElement: Element | null = null;
        for (let element: Element | null = headings[i]!; element !== null && element !== stop; element = element.nextElementSibling) {
          element.classList.toggle("answer-pane-hidden", hide);
          lastElement = element;
        }
        if (!hide && i === lastVisible && i < headings.length - 1 && lastElement?.tagName === "HR") {
          lastElement.classList.add("answer-pane-hidden");
        }
      }
      const allHidden = headings.length > 0 && lastVisible < 0;
      const introStop = headings[0] ?? section.end;
      for (let element: Element | null = section.heading; element !== null && element !== introStop; element = element.nextElementSibling) {
        element.classList.toggle("answer-pane-hidden", allHidden);
      }
      section.rule?.classList.toggle("answer-pane-hidden", allHidden);
    }
  }, [content, baseUrl, hiddenTopics]);

  // In-page links (#id) scroll inside the pane and leave BB's URL alone.
  useLayoutEffect(() => {
    const container = root.current;
    if (container === null) return;
    const onClick = (event: MouseEvent) => {
      const anchor = event.target instanceof Element ? event.target.closest("a[href^='#']") : null;
      if (anchor === null || !container.contains(anchor)) return;
      event.preventDefault();
      const id = decodeURIComponent(anchor.getAttribute("href")!.slice(1));
      const selector = `[id="${CSS.escape(id)}"]`;
      const fragmentScope = anchor.closest(".answer-pane-entry-body");
      (fragmentScope?.querySelector(selector) ?? container.querySelector(selector))?.scrollIntoView({
        block: "start",
      });
    };
    container.addEventListener("click", onClick);
    return () => container.removeEventListener("click", onClick);
  }, []);

  return (
    <>
      <div ref={root} className="answer-pane-html">
        <style ref={styleRef} />
        <div ref={topLiveRef} className="answer-pane-live answer-pane-top" />
        <div className={`answer-pane-history-slot${showHistorySlot ? "" : " answer-pane-hidden"}`}>
          {showHistorySlot && (
            <AnswerHistoryBody
              history={history}
              baseUrl={baseUrl}
              threadId={threadId}
              hostId={hostId}
              columnWidths={columnWidths.current}
            />
          )}
        </div>
        <div ref={restLiveRef} className="answer-pane-live" />
      </div>
      {hasAnswerHeading &&
        createPortal(<AnswerHistoryControls history={history} />, controlsSlotRef.current)}
      {links.map((link, index) =>
        createPortal(<AnswerLink link={link} threadId={threadId} hostId={hostId} />, link.slot, String(index)),
      )}
    </>
  );
}
