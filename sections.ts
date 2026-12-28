/** Pure section-hierarchy and collapse-state helpers for rendered HTML answers. */

export interface SectionItem<T> {
  node: T;
  tagName: string;
  text: string;
}

export interface CollapsibleSection<T> {
  heading: T;
  level: 2 | 3;
  key: string;
  title: string;
  body: T[];
}

const EMPTY_SET: ReadonlySet<string> = new Set();

export const ARTIFACT_DONE_PREFIX = "artifact:";

/** Trimmed text with runs of whitespace collapsed; matches the server's heading normalization rule. */
export function normalizeHeadingKey(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Normalizes an artifact href for stable dismissal matching across client and server. */
export function normalizeArtifactHref(href: string): string {
  const trimmed = href.trim();
  if (trimmed === "") return "";
  return trimmed.replace(/^file:\/\//i, "").replace(/^(?:\.\/)+/, "");
}

/** Builds the answer-done.json key for an artifact: "artifact:<normalizedHref>", falling back to normalized text. */
export function artifactDoneKey(href: string | null | undefined, fallbackText = ""): string {
  const normalizedHref = href != null ? normalizeArtifactHref(href) : "";
  if (normalizedHref !== "") return `${ARTIFACT_DONE_PREFIX}${normalizedHref}`;
  const normalizedText = normalizeHeadingKey(fallbackText);
  return normalizedText !== "" ? `${ARTIFACT_DONE_PREFIX}${normalizedText}` : "";
}

/** Normalizes an answer-done.json entry: collapses whitespace on topic headings, preserves artifact targets verbatim. */
export function normalizeDoneEntry(entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed.startsWith(ARTIFACT_DONE_PREFIX)) return normalizeHeadingKey(trimmed);
  const target = trimmed.slice(ARTIFACT_DONE_PREFIX.length).trim();
  return target !== "" ? `${ARTIFACT_DONE_PREFIX}${target}` : "";
}

function headingLevel(tagName: string): number | null {
  const match = /^H([1-6])$/i.exec(tagName);
  return match ? Number(match[1]) : null;
}

/**
 * Finds collapsible <h2> and <h3> sections among sibling elements in a single parent container.
 *
 * Each heading owns the following non-<style> elements up to the next heading of the same or higher
 * level (H1/H2 for H2; H1/H2/H3 for H3). When followed by another such heading, a trailing divider
 * <hr> right before that next heading stays outside the collapsible body so section dividers remain
 * visible. Headings with no body elements are omitted.
 */
export function findCollapsibleSections<T>(
  items: readonly SectionItem<T>[],
  enclosingH2 = "",
  seenKeys: Map<string, number> = new Map(),
): CollapsibleSection<T>[] {
  const sections: CollapsibleSection<T>[] = [];
  let currentH2 = normalizeHeadingKey(enclosingH2);

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const tag = item.tagName.toUpperCase();
    if (tag === "H2") {
      currentH2 = normalizeHeadingKey(item.text);
    }
    if (tag !== "H2" && tag !== "H3") continue;

    const level: 2 | 3 = tag === "H2" ? 2 : 3;
    let end = i + 1;
    while (end < items.length) {
      const nextLevel = headingLevel(items[end]!.tagName);
      if (nextLevel !== null && nextLevel <= level) break;
      end++;
    }

    const candidates: SectionItem<T>[] = [];
    for (let j = i + 1; j < end; j++) {
      const candidate = items[j]!;
      const candidateTag = candidate.tagName.toUpperCase();
      if (candidateTag === "STYLE" || candidateTag === "#COMMENT") continue;
      if (candidateTag === "#TEXT" && candidate.text.trim() === "") continue;
      candidates.push(candidate);
    }

    if (end < items.length && candidates.length > 0 && candidates[candidates.length - 1]!.tagName.toUpperCase() === "HR") {
      candidates.pop();
    }

    if (candidates.length === 0) continue;

    const title = normalizeHeadingKey(item.text);
    const baseKey = level === 2 ? `h2:${title}` : `h3:${currentH2}\0${title}`;
    const count = (seenKeys.get(baseKey) ?? 0) + 1;
    seenKeys.set(baseKey, count);
    const key = count === 1 ? baseKey : `${baseKey}#${count}`;

    sections.push({
      heading: item.node,
      level,
      key,
      title,
      body: candidates.map((candidate) => candidate.node),
    });
  }

  return sections;
}

/** Returns the set of body nodes that should be hidden for the given collapsed section keys. */
export function computeCollapsedNodes<T>(
  sections: readonly CollapsibleSection<T>[],
  collapsedKeys: ReadonlySet<string>,
): Set<T> {
  const collapsed = new Set<T>();
  for (const section of sections) {
    if (!collapsedKeys.has(section.key)) continue;
    for (const node of section.body) {
      collapsed.add(node);
    }
  }
  return collapsed;
}

/**
 * Returns the keys of all currently collapsed sections whose body contains `target`
 * (directly or as a descendant, according to `contains`).
 */
export function findCollapsedSectionKeysContaining<T>(
  sections: readonly CollapsibleSection<T>[],
  collapsedKeys: ReadonlySet<string>,
  target: T,
  contains: (container: T, target: T) => boolean = (a, b) => a === b,
): string[] {
  const keys: string[] = [];
  for (const section of sections) {
    if (!collapsedKeys.has(section.key)) continue;
    if (section.body.some((node) => contains(node, target))) {
      keys.push(section.key);
    }
  }
  return keys;
}

/** Bounded in-memory LRU store keeping collapsed section keys per thread across live answer rewrites. */
export class CollapsedStateStore {
  private readonly byThread = new Map<string, ReadonlySet<string>>();
  private readonly maxThreads: number;

  constructor(maxThreads = 128) {
    this.maxThreads = maxThreads;
  }

  get(threadId: string): ReadonlySet<string> {
    const existing = this.byThread.get(threadId);
    if (existing === undefined) return EMPTY_SET;
    this.byThread.delete(threadId);
    this.byThread.set(threadId, existing);
    return existing;
  }

  toggle(threadId: string, key: string): ReadonlySet<string> {
    const current = this.get(threadId);
    const next = new Set(current);
    if (next.has(key)) {
      next.delete(key);
    } else {
      next.add(key);
    }
    this.byThread.delete(threadId);
    if (next.size > 0) {
      this.byThread.set(threadId, next);
      while (this.byThread.size > this.maxThreads) {
        const oldest = this.byThread.keys().next().value;
        if (oldest === undefined) break;
        this.byThread.delete(oldest);
      }
    }
    return next;
  }

  expand(threadId: string, keys: readonly string[]): ReadonlySet<string> {
    const current = this.get(threadId);
    if (current.size === 0 || keys.length === 0) return current;
    let changed = false;
    const next = new Set(current);
    for (const key of keys) {
      if (next.delete(key)) changed = true;
    }
    if (!changed) return current;
    this.byThread.delete(threadId);
    if (next.size > 0) {
      this.byThread.set(threadId, next);
    }
    return next;
  }
}
