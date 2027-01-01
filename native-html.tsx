/** Renders an HTML answer as normal BB page content, with BB's own link components. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  UrlLink,
  experimental_FileLink as FileLink,
  useBbNavigate,
  type ExperimentalLiveFileTarget,
} from "@get-bb/plugin-sdk/app";
import {
  openInExternalBrowser,
  resolveExternalHtmlUrl,
  resolveLink,
  type LinkTarget,
} from "./links";
import {
  CollapsedStateStore,
  artifactDoneKey,
  computeCollapsedNodes,
  findCollapsedSectionKeysContaining,
  findCollapsibleSections,
  normalizeArtifactHref,
  normalizeHeadingKey,
  type CollapsibleSection,
} from "./sections";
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
h1{font-size:1.55em;font-weight:700;letter-spacing:-.015em;margin:1.3em 0 .55em}
h2{font-size:1.35em;font-weight:700;letter-spacing:-.01em;margin:1.25em 0 .5em}
h3{font-size:1.15em;font-weight:600;letter-spacing:-.005em;margin:1.05em 0 .45em}
h4{font-size:1.05em;font-weight:600;margin:.95em 0 .4em}
.answer-pane-live>:first-child,.answer-pane-entry-body>:first-child{margin-top:0}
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
.answer-pane-collapsible{display:flex;align-items:flex-start;gap:6px;cursor:pointer;border-radius:6px;margin-left:-4px;margin-right:-4px;padding:2px 4px;transition:background-color 120ms ease}
.answer-pane-collapsible:hover{background:color-mix(in srgb,var(--muted) 70%,transparent)}
.answer-pane-collapsible.answer-pane-is-collapsed{margin-bottom:.3em}
.answer-pane-collapse-btn{flex:none;display:inline-flex;align-items:center;justify-content:center;width:1.2em;height:1.3em;margin:0;padding:0;border:0;border-radius:4px;background:transparent;color:var(--muted-foreground);cursor:pointer;user-select:none}
.answer-pane-collapsible:hover .answer-pane-collapse-btn,.answer-pane-collapse-btn:hover{color:var(--foreground)}
.answer-pane-collapse-btn:focus-visible{outline:2px solid var(--primary);outline-offset:1px;color:var(--foreground)}
.answer-pane-chevron{width:.85em;height:.85em;flex:none;transition:transform 140ms ease}
.answer-pane-is-collapsed .answer-pane-chevron{transform:rotate(-90deg)}
.answer-pane-heading-text,.answer-pane-topic-text{flex:1;min-width:0}
.answer-pane-topic{display:flex;align-items:flex-start;gap:8px}
.answer-pane-collapsible.answer-pane-topic{gap:6px}
.answer-pane-done{flex:none;display:inline-flex;align-items:center;gap:4px;border:1px solid var(--border);border-radius:6px;padding:1px 8px;font-size:12px;font-weight:500;line-height:1.4;letter-spacing:normal;color:var(--muted-foreground);background:transparent;cursor:pointer;user-select:none}
.answer-pane-done:hover{color:var(--foreground);background:var(--muted)}
.answer-pane-history-btn{flex:none;display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--border);border-radius:6px;padding:1px 7px;font-family:inherit;font-size:12px;font-weight:500;font-style:normal;line-height:1.4;letter-spacing:normal;text-transform:none;text-decoration:none;color:var(--muted-foreground);background:transparent;cursor:pointer;white-space:nowrap}
.answer-pane-history-btn:hover:not(:disabled){color:var(--foreground);background:var(--muted)}
.answer-pane-history-btn:disabled{opacity:.4;cursor:default}
.answer-pane-history-time{flex:none;white-space:nowrap;font-weight:500;color:var(--foreground)}
.answer-pane-history-sep{flex:none;white-space:nowrap}
.answer-pane-history-prompt{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:1;overflow-wrap:normal}
.answer-pane-history-badge{flex:none;white-space:nowrap;border:1px solid var(--border);border-radius:4px;padding:0 5px;font-size:11px;font-weight:500;color:var(--foreground);background:var(--background)}
.answer-pane-history-badge-subtle{color:var(--muted-foreground)}
.answer-pane-history-feed{display:flex;flex-direction:column;gap:14px}
.answer-pane-history-item{border:1px solid var(--border);border-radius:8px;overflow:hidden;background:var(--background)}
.answer-pane-history-item-header{display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;padding:6px 10px;background:var(--muted);border-bottom:1px solid var(--border);font-size:12px;line-height:1.4;color:var(--muted-foreground)}
.answer-pane-history-item-body{padding:12px}
.answer-pane-history-feed-footer{display:flex;justify-content:center;padding:4px 0}
.answer-pane-history-status{padding:10px 0;font-size:12px;color:var(--muted-foreground)}
.answer-pane-artifacts-list{list-style:none!important;padding-left:0!important;margin:.35em 0!important;display:flex;flex-direction:column;gap:1px}
.answer-pane-artifact{margin:0!important;display:flex;align-items:center;gap:8px;padding:3px 4px 3px 6px;border-radius:6px;transition:background-color 110ms ease}
.answer-pane-artifact:hover{background:color-mix(in srgb,var(--muted) 75%,transparent)}
.answer-pane-artifact-icon{flex:none;color:var(--muted-foreground);display:inline-flex;opacity:.75}
.answer-pane-artifact-label{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:13.5px;line-height:1.4}
.answer-pane-artifact-label a{text-decoration:none}
.answer-pane-artifact-label a:hover{text-decoration:underline}
.answer-pane-artifact-dismiss{flex:none;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:0;border-radius:4px;background:transparent;color:var(--muted-foreground);cursor:pointer;opacity:.45;transition:opacity 110ms ease,background-color 110ms ease,color 110ms ease}
.answer-pane-artifact:hover .answer-pane-artifact-dismiss,.answer-pane-artifact-dismiss:focus-visible{opacity:1}
.answer-pane-artifact-dismiss:hover{background:color-mix(in srgb,var(--border) 70%,transparent);color:var(--foreground);opacity:1}
.answer-pane-artifact-dismiss:focus-visible{outline:2px solid var(--primary);outline-offset:1px}
.answer-pane-hidden{display:none!important}
.answer-pane-collapsed{display:none!important}
`;

const CHECK_ICON =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
const CHEVRON_ICON =
  '<svg class="answer-pane-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
const FILE_ICON =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>';
const X_ICON =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

const NON_COLLAPSIBLE_ANCESTOR = "table, details, summary, blockquote, button";
const collapsedStore = new CollapsedStateStore();
const revealTargetByHost = new WeakMap<HTMLElement, (target: Element) => void>();

/** Reads normalized text while ignoring plugin-injected controls and preserving link-slot text before portal mount. */
function extractHeadingText(element: Element): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? "");
      return;
    }
    if (!(node instanceof Element)) return;
    if (
      node.classList.contains("answer-pane-done") ||
      node.classList.contains("answer-pane-collapse-btn") ||
      node.classList.contains("answer-pane-artifact-dismiss") ||
      node.classList.contains("answer-pane-artifact-icon")
    ) {
      return;
    }
    if (
      node.classList.contains("answer-pane-link-slot") &&
      node instanceof HTMLElement &&
      node.childNodes.length === 0
    ) {
      parts.push(node.dataset.answerPaneLinkText ?? "");
      return;
    }
    for (const child of Array.from(node.childNodes)) walk(child);
  };
  walk(element);
  return normalizeHeadingKey(parts.join(""));
}

function isForYou(element: Element): boolean {
  return element.tagName === "H2" && extractHeadingText(element).toLowerCase() === "for you";
}

function isArtifacts(element: Element): boolean {
  return element.tagName === "H2" && extractHeadingText(element).toLowerCase() === "artifacts";
}

function namedH2Section(
  container: HTMLElement,
  predicate: (element: Element) => boolean,
): { heading: Element; end: Element | null; rule: Element | null } | null {
  const children = Array.from(container.children);
  const start = children.findIndex(predicate);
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

/** The "For you" <h2>, the element where its topics end, and its section divider <hr>. */
function forYouSection(container: HTMLElement): { heading: Element; end: Element | null; rule: Element | null } | null {
  return namedH2Section(container, isForYou);
}

/** The "Artifacts" <h2>, the element where its list ends, and its section divider <hr>. */
function artifactsSection(container: HTMLElement): { heading: Element; end: Element | null; rule: Element | null } | null {
  return namedH2Section(container, isArtifacts);
}

/** Direct-child <ul>/<ol> lists inside <h2>Artifacts</h2>. */
function artifactLists(container: HTMLElement): HTMLElement[] {
  const section = artifactsSection(container);
  if (section === null) return [];
  const lists: HTMLElement[] = [];
  for (
    let element: Element | null = section.heading.nextElementSibling;
    element !== null && element !== section.end;
    element = element.nextElementSibling
  ) {
    if ((element.tagName === "UL" || element.tagName === "OL") && element instanceof HTMLElement) {
      lists.push(element);
    }
  }
  return lists;
}

function extractArtifactInfo(li: HTMLElement): { key: string; label: string; normalizedHref: string } {
  const linkCandidates = Array.from(
    li.querySelectorAll(".answer-pane-link-slot, span[data-answer-pane-link-href], a[href]"),
  );
  for (const candidate of linkCandidates) {
    if (!(candidate instanceof HTMLElement)) continue;
    const rawHref = candidate.dataset.answerPaneLinkHref ?? candidate.getAttribute("href") ?? "";
    const normalizedHref = normalizeArtifactHref(rawHref);
    if (normalizedHref === "") continue;
    const linkText =
      candidate.dataset.answerPaneLinkText !== undefined
        ? normalizeHeadingKey(candidate.dataset.answerPaneLinkText)
        : extractHeadingText(candidate);
    const label = linkText !== "" ? linkText : extractHeadingText(li);
    return {
      key: artifactDoneKey(normalizedHref),
      label: label !== "" ? label : normalizedHref,
      normalizedHref,
    };
  }
  const text = extractHeadingText(li);
  return {
    key: artifactDoneKey(null, text),
    label: text,
    normalizedHref: "",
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

function findEnclosingH2Text(parent: HTMLElement, container: HTMLElement): string {
  let cursor: HTMLElement | null = parent;
  while (cursor !== null && cursor !== container) {
    let sibling = cursor.previousElementSibling;
    while (sibling !== null) {
      if (sibling.tagName === "H2") return extractHeadingText(sibling);
      sibling = sibling.previousElementSibling;
    }
    cursor = cursor.parentElement;
  }
  return "";
}

/** Wraps non-whitespace text nodes inside collapsible h2/h3 sections so they can be collapsed cleanly. */
function wrapSectionTextNodes(parent: HTMLElement): void {
  let afterHeading = false;
  for (const node of Array.from(parent.childNodes)) {
    if (node instanceof Element) {
      if (node.tagName === "H2" || node.tagName === "H3") afterHeading = true;
      else if (node.tagName === "H1") afterHeading = false;
      continue;
    }
    if (!afterHeading || node.nodeType !== Node.TEXT_NODE) continue;
    if ((node.textContent ?? "").trim() === "") continue;
    const span = document.createElement("span");
    span.className = "answer-pane-text-node";
    node.replaceWith(span);
    span.append(node);
  }
}

/** Collects collapsible <h2> and <h3> sections across the container (excluding tables, details, blockquotes, and buttons). */
function collectCollapsibleSections(container: HTMLElement): CollapsibleSection<Element>[] {
  const parents: HTMLElement[] = [];
  const seenParents = new Set<HTMLElement>();
  for (const heading of Array.from(container.querySelectorAll("h2, h3"))) {
    if (!(heading instanceof HTMLElement)) continue;
    if (heading.closest(NON_COLLAPSIBLE_ANCESTOR) !== null) continue;
    const parent = heading.parentElement;
    if (parent === null || seenParents.has(parent)) continue;
    seenParents.add(parent);
    parents.push(parent);
  }
  const seenKeys = new Map<string, number>();
  const sections: CollapsibleSection<Element>[] = [];
  for (const parent of parents) {
    wrapSectionTextNodes(parent);
    const items = Array.from(parent.children).map((child) => ({
      node: child,
      tagName: child.tagName,
      text: child.tagName === "H2" || child.tagName === "H3" ? extractHeadingText(child) : "",
    }));
    const enclosingH2 = parent === container ? "" : findEnclosingH2Text(parent, container);
    sections.push(...findCollapsibleSections(items, enclosingH2, seenKeys));
  }
  return sections;
}

/** Adds collapse toggle controls and header click handlers to collapsible <h2> and <h3> headings. */
function setupCollapsibleHeadings(
  sections: readonly CollapsibleSection<Element>[],
  onToggle: (key: string) => void,
): void {
  for (const section of sections) {
    const heading = section.heading;
    if (!(heading instanceof HTMLElement)) continue;
    heading.dataset.answerPaneCollapseKey = section.key;

    const text = document.createElement("span");
    text.className = "answer-pane-heading-text";
    text.append(...Array.from(heading.childNodes));

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "answer-pane-collapse-btn";
    toggle.setAttribute("aria-expanded", "true");
    toggle.innerHTML = CHEVRON_ICON;
    toggle.addEventListener("click", (event) => {
      event.stopPropagation();
      onToggle(section.key);
    });

    heading.classList.add("answer-pane-collapsible");
    heading.append(toggle, text);

    heading.addEventListener("click", (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target === null || target.closest("a, button, [role='button'], .answer-pane-link-slot") !== null) return;
      const selection = window.getSelection();
      if (
        selection !== null &&
        !selection.isCollapsed &&
        (heading.contains(selection.anchorNode) || heading.contains(selection.focusNode))
      ) {
        return;
      }
      onToggle(section.key);
    });
  }
}

/** Applies the current collapsed section keys to the rendered DOM without touching Done visibility. */
function applyCollapsedSections(
  container: HTMLElement,
  sections: readonly CollapsibleSection<Element>[],
  collapsedKeys: ReadonlySet<string>,
): void {
  const collapsedNodes = computeCollapsedNodes(sections, collapsedKeys);
  for (const element of Array.from(container.querySelectorAll(".answer-pane-collapsed"))) {
    if (!collapsedNodes.has(element)) {
      element.classList.remove("answer-pane-collapsed");
    }
  }
  for (const node of collapsedNodes) {
    node.classList.add("answer-pane-collapsed");
  }
  for (const section of sections) {
    const heading = section.heading;
    if (!(heading instanceof HTMLElement)) continue;
    const collapsed = collapsedKeys.has(section.key);
    heading.classList.toggle("answer-pane-is-collapsed", collapsed);
    const toggle = heading.querySelector(":scope > .answer-pane-collapse-btn");
    if (toggle instanceof HTMLButtonElement) {
      toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
      const action = collapsed ? "Expand" : "Collapse";
      toggle.setAttribute("aria-label", section.title !== "" ? `${action} ${section.title}` : `${action} section`);
      toggle.title = `${action} section`;
    }
  }
}

/** Adds a Done button to each "For you" topic heading, and keeps the heading's key in `data-answer-pane-topic`. */
function addDoneButtons(container: HTMLElement, onDone: (key: string) => void): void {
  for (const heading of forYouHeadings(container)) {
    const key = extractHeadingText(heading);
    if (key === "") continue;
    heading.dataset.answerPaneTopic = key;
    if (heading.querySelector(":scope > .answer-pane-heading-text") === null) {
      const text = document.createElement("span");
      text.className = "answer-pane-topic-text";
      text.append(...Array.from(heading.childNodes));
      heading.append(text);
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "answer-pane-done";
    button.title = "Mark as done";
    button.innerHTML = `${CHECK_ICON}Done`;
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      onDone(key);
    });
    heading.classList.add("answer-pane-topic");
    heading.append(button);
  }
}

/**
 * Formats <h2>Artifacts</h2> list items as compact 1-line rows with a file icon and, when `onDismiss`
 * is provided (live view), a subtle × dismiss button keyed by "artifact:<normalizedHref>".
 */
function setupArtifactsSection(
  container: HTMLElement,
  onDismiss: ((key: string, label: string) => void) | null,
): void {
  for (const list of artifactLists(container)) {
    list.classList.add("answer-pane-artifacts-list");
    for (const child of Array.from(list.children)) {
      if (child.tagName !== "LI" || !(child instanceof HTMLElement)) continue;
      const { key, label, normalizedHref } = extractArtifactInfo(child);
      if (key !== "") child.dataset.answerPaneArtifact = key;
      child.classList.add("answer-pane-artifact");

      const icon = document.createElement("span");
      icon.className = "answer-pane-artifact-icon";
      icon.setAttribute("aria-hidden", "true");
      icon.innerHTML = FILE_ICON;

      const labelWrap = document.createElement("span");
      labelWrap.className = "answer-pane-artifact-label";
      const tooltip =
        normalizedHref !== "" && label !== "" && label !== normalizedHref
          ? `${label} — ${normalizedHref}`
          : label || normalizedHref;
      if (tooltip !== "") labelWrap.title = tooltip;
      labelWrap.append(...Array.from(child.childNodes));

      child.append(icon, labelWrap);

      if (onDismiss !== null && key !== "") {
        const displayLabel = label !== "" ? label : normalizedHref;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "answer-pane-artifact-dismiss";
        button.setAttribute("aria-label", displayLabel !== "" ? `Dismiss ${displayLabel}` : "Dismiss artifact");
        button.title = "Dismiss artifact";
        button.innerHTML = X_ICON;
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          onDismiss(key, displayLabel);
        });
        child.append(button);
      }
    }
  }
}

/**
 * Hides each "For you" topic whose heading is in `hiddenItems`, plus any trailing divider <hr>
 * on the last visible topic, or the whole "For you" section when all topics are hidden.
 */
function applyHiddenTopics(container: HTMLElement, hiddenItems: ReadonlySet<string>): void {
  const section = forYouSection(container);
  if (section === null) return;
  const headings = forYouHeadings(container);
  const hidden = headings.map((heading) =>
    hiddenItems.has(heading.dataset.answerPaneTopic ?? extractHeadingText(heading)),
  );
  const lastVisible = hidden.lastIndexOf(false);
  for (let i = 0; i < headings.length; i++) {
    const hide = hidden[i]!;
    const stop = headings[i + 1] ?? section.end;
    let lastElement: Element | null = null;
    for (
      let element: Element | null = headings[i]!;
      element !== null && element !== stop;
      element = element.nextElementSibling
    ) {
      element.classList.toggle("answer-pane-hidden", hide);
      lastElement = element;
    }
    if (!hide && i === lastVisible && i < headings.length - 1 && lastElement?.tagName === "HR") {
      lastElement.classList.add("answer-pane-hidden");
    }
  }
  const allHidden = headings.length > 0 && lastVisible < 0;
  const introStop = headings[0] ?? section.end;
  for (
    let element: Element | null = section.heading;
    element !== null && element !== introStop;
    element = element.nextElementSibling
  ) {
    element.classList.toggle("answer-pane-hidden", allHidden);
  }
}

/**
 * Hides each <li> inside <h2>Artifacts</h2> whose key is in `hiddenItems`, and hides the entire
 * <h2>Artifacts</h2> section when all items are hidden. Strictly scoped to <h2>Artifacts</h2>.
 */
function applyHiddenArtifacts(container: HTMLElement, hiddenItems: ReadonlySet<string>): void {
  const section = artifactsSection(container);
  if (section === null) return;
  const lists = artifactLists(container);
  let totalItems = 0;
  let visibleItems = 0;
  for (const list of lists) {
    const items = Array.from(list.children).filter(
      (child): child is HTMLElement => child.tagName === "LI" && child instanceof HTMLElement,
    );
    let listVisible = 0;
    for (const item of items) {
      totalItems++;
      const key = item.dataset.answerPaneArtifact ?? extractArtifactInfo(item).key;
      const hide = key !== "" && hiddenItems.has(key);
      item.classList.toggle("answer-pane-hidden", hide);
      if (!hide) {
        visibleItems++;
        listVisible++;
      }
    }
    list.classList.toggle("answer-pane-hidden", items.length > 0 && listVisible === 0);
  }
  const allHidden = totalItems > 0 && visibleItems === 0;
  for (
    let element: Element | null = section.heading;
    element !== null && element !== section.end;
    element = element.nextElementSibling
  ) {
    if (lists.includes(element as HTMLElement)) {
      if (allHidden) element.classList.add("answer-pane-hidden");
      continue;
    }
    element.classList.toggle("answer-pane-hidden", allHidden);
  }
}

/** Keeps section-level <hr> dividers adjacent to "For you" / "Artifacts" free of leading, trailing, or duplicate rules. */
function applySectionDividerVisibility(container: HTMLElement): void {
  const candidates = new Set<Element>();
  for (const section of [forYouSection(container), artifactsSection(container)]) {
    if (section === null) continue;
    const before = section.heading.previousElementSibling;
    if (before?.tagName === "HR") candidates.add(before);
    if (section.rule !== null) candidates.add(section.rule);
  }
  if (candidates.size === 0) return;

  for (const hr of candidates) {
    hr.classList.remove("answer-pane-hidden");
  }

  const visible = Array.from(container.children).filter(
    (child) => child.tagName !== "STYLE" && !child.classList.contains("answer-pane-hidden"),
  );

  const hasNonHrAfter = new Array<boolean>(visible.length).fill(false);
  let seenNonHrAfter = false;
  for (let i = visible.length - 1; i >= 0; i--) {
    hasNonHrAfter[i] = seenNonHrAfter;
    if (visible[i]!.tagName !== "HR") seenNonHrAfter = true;
  }

  let seenNonHrBefore = false;
  let prevVisibleWasHr = false;
  for (let i = 0; i < visible.length; i++) {
    const child = visible[i]!;
    if (child.tagName !== "HR") {
      seenNonHrBefore = true;
      prevVisibleWasHr = false;
      continue;
    }
    if (candidates.has(child) && (!seenNonHrBefore || prevVisibleWasHr || !hasNonHrAfter[i])) {
      child.classList.add("answer-pane-hidden");
      continue;
    }
    prevVisibleWasHr = true;
  }
}

function applyHiddenSections(container: HTMLElement, hiddenItems: ReadonlySet<string>): void {
  applyHiddenTopics(container, hiddenItems);
  applyHiddenArtifacts(container, hiddenItems);
  applySectionDividerVisibility(container);
}

const MIN_COLUMN_WIDTH = 40;

/** Column widths as fractions of the table width, by table header text, so that they stay when the agent rewrites the answer. */
type ColumnWidths = Map<string, number[]>;

function headerKey(row: HTMLTableRowElement): string {
  return Array.from(row.cells, (cell) => `${cell.colSpan}:${normalizeHeadingKey(cell.textContent ?? "")}`).join("|");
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
    if (href.trim() !== "") {
      slot.dataset.answerPaneLinkHref = href;
      slot.dataset.answerPaneLinkText = anchor.textContent ?? "";
    }
    if (target === null) {
      slot.innerHTML = anchor.innerHTML;
    } else {
      slot.className = "answer-pane-link-slot";
      slot.dataset.answerPaneLinkText = anchor.textContent ?? "";
      links.push({ target, html: anchor.innerHTML, title: anchor.getAttribute("title") });
      slots.push(slot);
    }
    anchor.replaceWith(slot);
  }
  return { body: doc.body, css, links, slots };
}

/**
 * A file link rendered with BB's native FileLink so right-click keeps BB's menu.
 * For `.html`/`.htm` files, ordinary left-click opens the served file in the external browser
 * instead of BB's file preview panel.
 */
function FileAnswerLink({
  html,
  title,
  target,
  externalBrowserUrl,
}: {
  html: string;
  title?: string;
  target: ExperimentalLiveFileTarget;
  externalBrowserUrl: string | null;
}): ReactNode {
  return (
    <FileLink
      target={target}
      location={null}
      title={title}
      onClick={
        externalBrowserUrl !== null
          ? (event) => {
              if (
                event.defaultPrevented ||
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              ) {
                return;
              }
              event.preventDefault();
              openInExternalBrowser(externalBrowserUrl);
            }
          : undefined
      }
    >
      <span dangerouslySetInnerHTML={{ __html: html }} />
    </FileLink>
  );
}

function AnswerLink({
  link,
  baseUrl,
  storageRootPath,
  threadId,
  hostId,
}: {
  link: Link;
  baseUrl: string;
  storageRootPath: string;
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
          externalBrowserUrl={resolveExternalHtmlUrl(link.target, { baseUrl, storageRootPath, hostId })}
        />
      );
    case "storage-file":
      return (
        <FileAnswerLink
          html={link.html}
          title={title}
          target={{ kind: "thread-storage", threadId, path: link.target.path }}
          externalBrowserUrl={resolveExternalHtmlUrl(link.target, { baseUrl, storageRootPath, hostId })}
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

function useRelativeClock(active: boolean, resetKey: string): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [active, resetKey]);
  return nowMs;
}

const HISTORY_BTN_BASE =
  "flex-none inline-flex cursor-pointer items-center justify-center rounded-md border px-2 py-0.5 text-xs font-medium leading-tight whitespace-nowrap transition-colors disabled:opacity-40 disabled:cursor-default";
const HISTORY_BTN_DEFAULT =
  `${HISTORY_BTN_BASE} border-border bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground`;
const HISTORY_BTN_ACTIVE =
  `${HISTORY_BTN_BASE} border-muted-foreground bg-muted text-foreground`;
const HISTORY_BTN_NEW =
  `${HISTORY_BTN_BASE} border-primary bg-primary/10 text-primary hover:bg-primary/20`;

/** Compact fixed top bar for history navigation; renders nothing when <= 1 snapshot and no error. */
export function HistoryBar({ history }: { history: AnswerHistoryController }) {
  const showControls = history.totalCount > 1;
  const activeEntry = showControls && history.mode === "entry" ? history.activeEntry : null;
  const nowMs = useRelativeClock(activeEntry !== null, String(activeEntry?.id ?? ""));

  if (!showControls && history.error === null) return null;

  return (
    <div className="flex flex-none flex-col border-b border-border bg-background text-xs">
      {showControls && (
        <div className="flex items-center gap-1.5 px-3 py-1.5">
          <button
            type="button"
            className={`${HISTORY_BTN_DEFAULT}${history.loading ? " opacity-60" : ""}`}
            aria-label="Older snapshot"
            title="Older snapshot"
            aria-busy={history.loading}
            disabled={!history.canOlder}
            onClick={() => {
              if (!history.loading) history.onOlder();
            }}
          >
            ‹
          </button>
          <span className="flex-none px-0.5 text-xs font-medium tabular-nums text-muted-foreground select-none whitespace-nowrap">
            {history.position} / {history.totalCount}
          </span>
          <button
            type="button"
            className={`${HISTORY_BTN_DEFAULT}${history.loading ? " opacity-60" : ""}`}
            aria-label="Newer snapshot"
            title="Newer snapshot"
            aria-busy={history.loading}
            disabled={!history.canNewer}
            onClick={() => {
              if (!history.loading) history.onNewer();
            }}
          >
            ›
          </button>
          <button
            type="button"
            className={history.mode === "all" ? HISTORY_BTN_ACTIVE : HISTORY_BTN_DEFAULT}
            aria-pressed={history.mode === "all"}
            title={history.mode === "all" ? "Close all snapshots" : "Show all snapshots"}
            onClick={history.onToggleAll}
          >
            All
          </button>
          <span className="min-w-0 flex-1" />
          {history.mode !== "latest" && (
            <button
              type="button"
              className={history.hasNewAnswer ? HISTORY_BTN_NEW : HISTORY_BTN_DEFAULT}
              onClick={history.onJumpLatest}
            >
              {history.hasNewAnswer ? "New answer" : "Back to latest"}
            </button>
          )}
        </div>
      )}
      {activeEntry !== null && (
        <div className="flex min-w-0 items-center gap-1.5 border-t border-border bg-muted/60 px-3 py-1 text-xs text-muted-foreground">
          <span
            className="flex-none whitespace-nowrap font-medium text-foreground"
            title={new Date(activeEntry.recordedAtMs).toLocaleString()}
          >
            {formatRelativeTime(activeEntry.recordedAtMs, nowMs)}
          </span>
          {!activeEntry.isFullSnapshot && (
            <span className="flex-none whitespace-nowrap rounded border border-border bg-background px-1.5 text-[11px] font-medium text-muted-foreground">
              Answer only
            </span>
          )}
          {activeEntry.promptPreview !== null && (
            <>
              <span className="flex-none select-none" aria-hidden="true">
                ·
              </span>
              <span className="min-w-0 flex-1 truncate" title={activeEntry.promptPreview}>
                {activeEntry.promptPreview}
              </span>
            </>
          )}
        </div>
      )}
      {history.error !== null && (
        <p className={`${showControls ? "border-t border-border " : ""}px-3 py-1 text-xs text-destructive`}>
          {history.error}
        </p>
      )}
    </div>
  );
}

/** Renders a read-only historical snapshot (no Done buttons), applying the snapshot's own done list. */
function SnapshotFragment({
  entry,
  baseUrl,
  storageRootPath,
  threadId,
  hostId,
  columnWidths,
}: {
  entry: HistoryEntry;
  baseUrl: string;
  storageRootPath: string;
  threadId: string;
  hostId: string;
  columnWidths: ColumnWidths;
}) {
  const root = useRef<HTMLDivElement>(null);
  const sectionsRef = useRef<CollapsibleSection<Element>[]>([]);
  const [links, setLinks] = useState<Link[]>([]);
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const collapsedKeysRef = useRef(collapsedKeys);
  collapsedKeysRef.current = collapsedKeys;
  const toggleCollapsedRef = useRef<(key: string) => void>(() => {});
  toggleCollapsedRef.current = (key: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const scopeClass = `answer-pane-entry-${entry.id}`;
  const doneKey = entry.done.join("\0");
  const doneSet = useMemo(() => new Set(entry.done), [doneKey]);

  useLayoutEffect(() => {
    const container = root.current;
    if (container === null) return;
    revealTargetByHost.set(container, (target) => {
      const toExpand = findCollapsedSectionKeysContaining(
        sectionsRef.current,
        collapsedKeysRef.current,
        target,
        (node, el) => node.contains(el),
      );
      if (toExpand.length === 0) return;
      const nextKeys = new Set(collapsedKeysRef.current);
      for (const key of toExpand) nextKeys.delete(key);
      collapsedKeysRef.current = nextKeys;
      applyCollapsedSections(container, sectionsRef.current, nextKeys);
      setCollapsedKeys(nextKeys);
    });
    return () => {
      revealTargetByHost.delete(container);
    };
  }, []);

  useLayoutEffect(() => {
    const container = root.current;
    if (container === null) return;
    const { body, css, links: found, slots } = prepare(entry.html, baseUrl);
    const combinedCss = [entry.stylesCss, css].filter((part) => part.trim() !== "").join("\n");
    const children: Node[] = Array.from(body.childNodes);
    if (combinedCss !== "") {
      const style = document.createElement("style");
      style.textContent = `.${scopeClass}{${combinedCss}}`;
      children.push(style);
    }
    container.replaceChildren(...children);
    const stopFit = makeColumnsResizable(container, columnWidths);
    const sections = collectCollapsibleSections(container);
    sectionsRef.current = sections;
    setupCollapsibleHeadings(sections, (key) => toggleCollapsedRef.current(key));
    setupArtifactsSection(container, null);
    setLinks(found.map((link, index) => ({ ...link, slot: slots[index]! })));
    return stopFit;
  }, [entry.id, entry.html, entry.stylesCss, baseUrl, columnWidths, scopeClass]);

  useLayoutEffect(() => {
    const container = root.current;
    if (container === null) return;
    applyHiddenSections(container, doneSet);
  }, [entry.id, entry.html, entry.stylesCss, baseUrl, doneSet]);

  useLayoutEffect(() => {
    const container = root.current;
    if (container === null) return;
    applyCollapsedSections(container, sectionsRef.current, collapsedKeys);
  }, [entry.id, entry.html, entry.stylesCss, baseUrl, collapsedKeys]);

  return (
    <>
      <div ref={root} className={`answer-pane-entry-body ${scopeClass}`} />
      {links.map((link, index) =>
        createPortal(
          <AnswerLink
            link={link}
            baseUrl={baseUrl}
            storageRootPath={storageRootPath}
            threadId={threadId}
            hostId={hostId}
          />,
          link.slot,
          String(index),
        ),
      )}
    </>
  );
}

/** Renders the live answer.html with Done/dismiss buttons and live hidden items. */
function LiveHtml({
  content,
  baseUrl,
  storageRootPath,
  threadId,
  hostId,
  hiddenTopics,
  onDone,
  onDismissArtifact,
  columnWidths,
}: {
  content: string;
  baseUrl: string;
  storageRootPath: string;
  threadId: string;
  hostId: string;
  hiddenTopics: ReadonlySet<string>;
  onDone: (key: string) => void;
  onDismissArtifact: (key: string, label: string) => void;
  columnWidths: ColumnWidths;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const styleRef = useRef<HTMLStyleElement>(null);
  const sectionsRef = useRef<CollapsibleSection<Element>[]>([]);
  const [links, setLinks] = useState<Link[]>([]);
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(() => collapsedStore.get(threadId));
  const prevThreadRef = useRef(threadId);
  if (prevThreadRef.current !== threadId) {
    prevThreadRef.current = threadId;
    setCollapsedKeys(collapsedStore.get(threadId));
  }
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const onDismissArtifactRef = useRef(onDismissArtifact);
  onDismissArtifactRef.current = onDismissArtifact;
  const toggleCollapsedRef = useRef<(key: string) => void>(() => {});
  toggleCollapsedRef.current = (key: string) => {
    setCollapsedKeys(collapsedStore.toggle(threadId, key));
  };

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    revealTargetByHost.set(container, (target) => {
      const currentKeys = collapsedStore.get(threadId);
      const toExpand = findCollapsedSectionKeysContaining(
        sectionsRef.current,
        currentKeys,
        target,
        (node, el) => node.contains(el),
      );
      if (toExpand.length === 0) return;
      const nextKeys = collapsedStore.expand(threadId, toExpand);
      applyCollapsedSections(container, sectionsRef.current, nextKeys);
      setCollapsedKeys(nextKeys);
    });
    return () => {
      revealTargetByHost.delete(container);
    };
  }, [threadId]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const styleEl = styleRef.current;
    if (container === null || styleEl === null) return;
    const { body, css, links: found, slots } = prepare(content, baseUrl);
    styleEl.textContent = css.trim() !== "" ? `.answer-pane-live{${css}}` : "";
    container.replaceChildren(...Array.from(body.childNodes));
    const stopFit = makeColumnsResizable(container, columnWidths);
    const sections = collectCollapsibleSections(container);
    sectionsRef.current = sections;
    setupCollapsibleHeadings(sections, (key) => toggleCollapsedRef.current(key));
    addDoneButtons(container, (key) => onDoneRef.current(key));
    setupArtifactsSection(container, (key, label) => onDismissArtifactRef.current(key, label));
    setLinks(found.map((link, index) => ({ ...link, slot: slots[index]! })));
    return stopFit;
  }, [content, baseUrl, columnWidths]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    applyHiddenSections(container, hiddenTopics);
  }, [content, baseUrl, hiddenTopics]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    applyCollapsedSections(container, sectionsRef.current, collapsedKeys);
  }, [content, baseUrl, collapsedKeys]);

  return (
    <>
      <style ref={styleRef} />
      <div ref={containerRef} className="answer-pane-live" />
      {links.map((link, index) =>
        createPortal(
          <AnswerLink
            link={link}
            baseUrl={baseUrl}
            storageRootPath={storageRootPath}
            threadId={threadId}
            hostId={hostId}
          />,
          link.slot,
          String(index),
        ),
      )}
    </>
  );
}

/** Newest-first scrollable feed of full snapshots rendered directly in the pane's main scroll area. */
function AllHistoryFeed({
  history,
  baseUrl,
  storageRootPath,
  threadId,
  hostId,
  columnWidths,
}: {
  history: AnswerHistoryController;
  baseUrl: string;
  storageRootPath: string;
  threadId: string;
  hostId: string;
  columnWidths: ColumnWidths;
}) {
  const nowMs = useRelativeClock(true, String(history.entries.length));

  if (history.entries.length === 0 && history.loading) {
    return <div className="answer-pane-history-status">Loading history…</div>;
  }
  if (history.entries.length === 0) {
    return <div className="answer-pane-history-status">No past snapshots yet.</div>;
  }

  return (
    <div className="answer-pane-history-feed">
      {history.entries.map((entry, index) => {
        const isLatest =
          history.latestHistoryId !== null ? entry.id === history.latestHistoryId : index === 0;
        return (
          <div key={entry.id} className="answer-pane-history-item">
            <div className="answer-pane-history-item-header">
              <span className="answer-pane-history-time" title={new Date(entry.recordedAtMs).toLocaleString()}>
                {formatRelativeTime(entry.recordedAtMs, nowMs)}
              </span>
              {isLatest && <span className="answer-pane-history-badge">Latest</span>}
              {!entry.isFullSnapshot && (
                <span className="answer-pane-history-badge answer-pane-history-badge-subtle">Answer only</span>
              )}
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
              <SnapshotFragment
                entry={entry}
                baseUrl={baseUrl}
                storageRootPath={storageRootPath}
                threadId={threadId}
                hostId={hostId}
                columnWidths={columnWidths}
              />
            </div>
          </div>
        );
      })}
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
  );
}

export function NativeHtml({
  content,
  baseUrl,
  storageRootPath,
  threadId,
  hostId,
  hiddenTopics,
  onDone,
  onDismissArtifact,
  history,
}: {
  content: string;
  baseUrl: string;
  storageRootPath: string;
  threadId: string;
  hostId: string;
  /** Keys of "For you" topics and "artifact:<href>" items to hide. */
  hiddenTopics: ReadonlySet<string>;
  onDone: (key: string) => void;
  onDismissArtifact: (key: string, label: string) => void;
  history: AnswerHistoryController;
}) {
  const root = useRef<HTMLDivElement>(null);
  const columnWidths = useRef<ColumnWidths>(new Map());
  const effectiveMode = history.totalCount > 1 ? history.mode : "latest";

  // In-page links (#id) scroll inside the pane and leave BB's URL alone.
  useLayoutEffect(() => {
    const container = root.current;
    if (container === null) return;
    const onClick = (event: MouseEvent) => {
      const anchor = event.target instanceof Element ? event.target.closest("a[href^='#']") : null;
      if (anchor === null || !container.contains(anchor)) return;
      const rawId = anchor.getAttribute("href")!.slice(1);
      if (rawId === "") return;
      event.preventDefault();
      let id: string;
      try {
        id = decodeURIComponent(rawId);
      } catch {
        return;
      }
      const selector = `[id="${CSS.escape(id)}"]`;
      const fragmentScope = anchor.closest<HTMLElement>(".answer-pane-entry-body, .answer-pane-live");
      const target = fragmentScope?.querySelector(selector) ?? container.querySelector(selector);
      if (target === null) return;
      const targetHost = target.closest<HTMLElement>(".answer-pane-entry-body, .answer-pane-live");
      if (targetHost !== null) {
        revealTargetByHost.get(targetHost)?.(target);
      }
      target.scrollIntoView({ block: "start" });
    };
    container.addEventListener("click", onClick);
    return () => container.removeEventListener("click", onClick);
  }, []);

  return (
    <div ref={root} className="answer-pane-html">
      <style>{`.answer-pane-html{${BASE_CSS}}`}</style>
      {effectiveMode === "latest" ? (
        <LiveHtml
          content={content}
          baseUrl={baseUrl}
          storageRootPath={storageRootPath}
          threadId={threadId}
          hostId={hostId}
          hiddenTopics={hiddenTopics}
          onDone={onDone}
          onDismissArtifact={onDismissArtifact}
          columnWidths={columnWidths.current}
        />
      ) : effectiveMode === "entry" ? (
        history.activeEntry !== null ? (
          <SnapshotFragment
            key={history.activeEntry.id}
            entry={history.activeEntry}
            baseUrl={baseUrl}
            storageRootPath={storageRootPath}
            threadId={threadId}
            hostId={hostId}
            columnWidths={columnWidths.current}
          />
        ) : history.loading ? (
          <div className="answer-pane-history-status">Loading snapshot…</div>
        ) : null
      ) : (
        <AllHistoryFeed
          history={history}
          baseUrl={baseUrl}
          storageRootPath={storageRootPath}
          threadId={threadId}
          hostId={hostId}
          columnWidths={columnWidths.current}
        />
      )}
    </div>
  );
}
