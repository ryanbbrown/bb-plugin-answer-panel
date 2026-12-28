import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CollapsedStateStore,
  artifactDoneKey,
  computeCollapsedNodes,
  findCollapsedSectionKeysContaining,
  findCollapsibleSections,
  normalizeArtifactHref,
  normalizeDoneEntry,
  normalizeHeadingKey,
  type SectionItem,
} from "./sections.ts";

function item(id: string, tagName: string, text = ""): SectionItem<string> {
  return { node: id, tagName, text };
}

describe("normalizeHeadingKey", () => {
  it("trims and collapses internal whitespace runs", () => {
    assert.equal(normalizeHeadingKey("  For\n\t you  "), "For you");
    assert.equal(normalizeHeadingKey("   "), "");
  });
});

describe("artifact key normalization", () => {
  it("normalizes hrefs, falls back to text when href is absent/empty, and normalizes done entries", () => {
    const hrefCases: Array<[string, string]> = [
      ["p1-prompt-diff.html", "p1-prompt-diff.html"],
      ["  ./p1-prompt-diff.html  ", "p1-prompt-diff.html"],
      ["././nested/scorecard.md", "nested/scorecard.md"],
      ["Report  A.md", "Report  A.md"],
      ["./Report  A.md", "Report  A.md"],
      ["/home/ryan/code/scratch/progression.md", "/home/ryan/code/scratch/progression.md"],
      ["file:///home/ryan/code/scratch/progression.md", "/home/ryan/code/scratch/progression.md"],
      ["https://example.com/a?x=1&y=2", "https://example.com/a?x=1&y=2"],
      ["thread:thr_abc123", "thread:thr_abc123"],
      ["./", ""],
      ["file://", ""],
      ["   ", ""],
    ];
    for (const [input, expected] of hrefCases) {
      assert.equal(normalizeArtifactHref(input), expected, input);
    }

    assert.equal(artifactDoneKey("./report.md", "Report"), "artifact:report.md");
    assert.equal(artifactDoneKey("Report  A.md", "Report A"), "artifact:Report  A.md");
    assert.equal(artifactDoneKey("Report A.md", "Report A"), "artifact:Report A.md");
    assert.equal(artifactDoneKey(null, "  Plain\tArtifact  "), "artifact:Plain Artifact");
    assert.equal(artifactDoneKey(null, "./helper.sh — script"), "artifact:./helper.sh — script");
    assert.equal(artifactDoneKey("", "Fallback Label"), "artifact:Fallback Label");
    assert.equal(artifactDoneKey("   ", "   "), "");

    assert.equal(normalizeDoneEntry("  Topic   A "), "Topic A");
    assert.equal(normalizeDoneEntry("artifact:Report  A.md"), "artifact:Report  A.md");
    assert.equal(normalizeDoneEntry("artifact:./helper.sh — script"), "artifact:./helper.sh — script");
    assert.equal(normalizeDoneEntry("artifact:  Plain Text  "), "artifact:Plain Text");
    assert.equal(normalizeDoneEntry("artifact:   "), "");
  });
});

describe("findCollapsibleSections", () => {
  it("collects h2 and h3 sections and keeps inter-section <hr> dividers outside collapsible bodies", () => {
    const items = [
      item("h2-specs", "H2", "Specs"),
      item("specs-ul", "UL"),
      item("hr-1", "HR"),
      item("h2-answer", "H2", "Answer"),
      item("answer-p", "P"),
      item("hr-2", "HR"),
      item("h2-foryou", "H2", "For you"),
      item("h3-a", "H3", "Topic A"),
      item("a-p", "P"),
      item("h3-b", "H3", "Topic B"),
      item("b-p", "P"),
      item("hr-3", "HR"),
      item("h2-running", "H2", "Running"),
      item("running-ul", "UL"),
    ];

    const sections = findCollapsibleSections(items);
    assert.deepEqual(
      sections.map((s) => ({ heading: s.heading, level: s.level, key: s.key, body: s.body })),
      [
        { heading: "h2-specs", level: 2, key: "h2:Specs", body: ["specs-ul"] },
        { heading: "h2-answer", level: 2, key: "h2:Answer", body: ["answer-p"] },
        {
          heading: "h2-foryou",
          level: 2,
          key: "h2:For you",
          body: ["h3-a", "a-p", "h3-b", "b-p"],
        },
        { heading: "h3-a", level: 3, key: "h3:For you\0Topic A", body: ["a-p"] },
        { heading: "h3-b", level: 3, key: "h3:For you\0Topic B", body: ["b-p"] },
        { heading: "h2-running", level: 2, key: "h2:Running", body: ["running-ul"] },
      ],
    );
  });

  it("handles internal <hr> between For you topics differently when collapsing h3 vs enclosing h2", () => {
    const items = [
      item("h2-foryou", "H2", "For you"),
      item("h3-1", "H3", "Topic 1"),
      item("p-1", "P"),
      item("hr-internal", "HR"),
      item("h3-2", "H3", "Topic 2"),
      item("p-2", "P"),
      item("hr-section", "HR"),
      item("h2-running", "H2", "Running"),
      item("p-run", "P"),
    ];

    const sections = findCollapsibleSections(items);
    const byHeading = new Map(sections.map((s) => [s.heading, s]));

    // Collapsing Topic 1 leaves the divider before Topic 2 visible.
    assert.deepEqual(byHeading.get("h3-1")?.body, ["p-1"]);
    // Collapsing Topic 2 leaves the section divider before Running visible.
    assert.deepEqual(byHeading.get("h3-2")?.body, ["p-2"]);
    // Collapsing For you hides both topics and the internal divider, while keeping hr-section visible.
    assert.deepEqual(byHeading.get("h2-foryou")?.body, ["h3-1", "p-1", "hr-internal", "h3-2", "p-2"]);
  });

  it("includes a trailing <hr> at the end of a parent when no subsequent heading follows", () => {
    const items = [item("h2-answer", "H2", "Answer"), item("p-1", "P"), item("hr-end", "HR")];
    const sections = findCollapsibleSections(items);
    assert.equal(sections.length, 1);
    assert.deepEqual(sections[0]!.body, ["p-1", "hr-end"]);
  });

  it("omits empty headings, divider-only headings, and <style>-only headings", () => {
    const items = [
      item("h2-empty", "H2", "Empty"),
      item("h2-hr-only", "H2", "Rule only"),
      item("hr-1", "HR"),
      item("h2-real", "H2", "Real"),
      item("h3-empty", "H3", "No body"),
      item("h3-style-only", "H3", "Style only"),
      item("style-1", "STYLE"),
      item("h3-filled", "H3", "Filled"),
      item("p-1", "P"),
      item("style-2", "STYLE"),
    ];

    const sections = findCollapsibleSections(items);
    assert.deepEqual(
      sections.map((s) => ({ heading: s.heading, body: s.body })),
      [
        { heading: "h2-real", body: ["h3-empty", "h3-style-only", "h3-filled", "p-1"] },
        { heading: "h3-filled", body: ["p-1"] },
      ],
    );
  });

  it("keeps h4 inside h3 bodies and stops h2/h3 sections at h1", () => {
    const items = [
      item("h2-a", "H2", "Part A"),
      item("h3-a1", "H3", "Sub A1"),
      item("h4-detail", "H4", "Detail"),
      item("p-detail", "P"),
      item("h1-next", "H1", "Next Document"),
      item("p-after", "P"),
    ];

    const sections = findCollapsibleSections(items);
    assert.deepEqual(
      sections.map((s) => ({ heading: s.heading, body: s.body })),
      [
        { heading: "h2-a", body: ["h3-a1", "h4-detail", "p-detail"] },
        { heading: "h3-a1", body: ["h4-detail", "p-detail"] },
      ],
    );
  });

  it("scopes h3 keys by enclosing h2 and disambiguates duplicate headings", () => {
    const items = [
      item("h2-answer", "H2", "Answer"),
      item("h3-ans-sum", "H3", "Summary"),
      item("p-1", "P"),
      item("h3-ans-sum-2", "H3", "  Summary "),
      item("p-2", "P"),
      item("h2-foryou", "H2", "For you"),
      item("h3-fy-sum", "H3", "Summary"),
      item("p-3", "P"),
    ];

    const sections = findCollapsibleSections(items);
    assert.deepEqual(
      sections.map((s) => [s.heading, s.key]),
      [
        ["h2-answer", "h2:Answer"],
        ["h3-ans-sum", "h3:Answer\0Summary"],
        ["h3-ans-sum-2", "h3:Answer\0Summary#2"],
        ["h2-foryou", "h2:For you"],
        ["h3-fy-sum", "h3:For you\0Summary"],
      ],
    );
  });

  it("preserves existing section keys when new topics are inserted above them", () => {
    const before = findCollapsibleSections([
      item("h2-fy", "H2", "For you"),
      item("h3-existing", "H3", "Review PR #42"),
      item("p-1", "P"),
    ]);
    const after = findCollapsibleSections([
      item("h2-fy", "H2", "For you"),
      item("h3-new", "H3", "New urgent item"),
      item("p-0", "P"),
      item("h3-existing", "H3", "Review PR #42"),
      item("p-1", "P"),
    ]);

    const beforeKey = before.find((s) => s.heading === "h3-existing")?.key;
    const afterKey = after.find((s) => s.heading === "h3-existing")?.key;
    assert.equal(beforeKey, "h3:For you\0Review PR #42");
    assert.equal(afterKey, beforeKey);
  });

  it("includes non-whitespace text nodes and ignores whitespace-only text and comments", () => {
    const items = [
      item("h2-text-only", "H2", "Answer"),
      item("txt-only", "#text", "Plain text answer"),
      item("ws-1", "#text", "\n  "),
      item("h2-mixed", "H2", "Details"),
      item("txt-see", "#text", "See "),
      item("link-slot", "SPAN"),
      item("txt-dot", "#text", "."),
      item("hr-div", "HR"),
      item("ws-after-hr", "#text", "\n"),
      item("h2-empty", "H2", "Whitespace only"),
      item("ws-2", "#text", "   \t\n "),
      item("comment-1", "#comment", "ignored"),
      item("h2-after-hr-text", "H2", "Rule then text"),
      item("hr-inline", "HR"),
      item("txt-after-hr", "#text", "Trailing note"),
      item("h2-end", "H2", "End"),
      item("p-end", "P"),
    ];

    const sections = findCollapsibleSections(items);
    assert.deepEqual(
      sections.map((s) => ({ heading: s.heading, body: s.body })),
      [
        { heading: "h2-text-only", body: ["txt-only"] },
        { heading: "h2-mixed", body: ["txt-see", "link-slot", "txt-dot"] },
        { heading: "h2-after-hr-text", body: ["hr-inline", "txt-after-hr"] },
        { heading: "h2-end", body: ["p-end"] },
      ],
    );
  });

  it("supports enclosingH2 and shared seenKeys for nested wrapper containers", () => {
    const seenKeys = new Map<string, number>();
    const card1 = findCollapsibleSections(
      [item("h3-1", "H3", "Details"), item("p-1", "P")],
      "For you",
      seenKeys,
    );
    const card2 = findCollapsibleSections(
      [item("h3-2", "H3", "Details"), item("p-2", "P")],
      "For you",
      seenKeys,
    );

    assert.equal(card1[0]!.key, "h3:For you\0Details");
    assert.equal(card2[0]!.key, "h3:For you\0Details#2");
  });
});

describe("computeCollapsedNodes", () => {
  it("composes nested h2 and h3 collapse states independently", () => {
    const sections = findCollapsibleSections([
      item("h2-foryou", "H2", "For you"),
      item("h3-a", "H3", "Topic A"),
      item("p-a", "P"),
      item("h3-b", "H3", "Topic B"),
      item("p-b", "P"),
    ]);

    // Collapse only Topic B: header stays visible, only p-b is collapsed.
    const topicBOnly = computeCollapsedNodes(sections, new Set(["h3:For you\0Topic B"]));
    assert.deepEqual([...topicBOnly], ["p-b"]);
    assert.equal(topicBOnly.has("h3-b"), false);

    // Collapse For you as well: h2-foryou stays visible; everything under it is collapsed.
    const bothCollapsed = computeCollapsedNodes(
      sections,
      new Set(["h2:For you", "h3:For you\0Topic B"]),
    );
    assert.deepEqual([...bothCollapsed], ["h3-a", "p-a", "h3-b", "p-b"]);
    assert.equal(bothCollapsed.has("h2-foryou"), false);

    // Expand For you again: Topic A returns expanded, while Topic B remains collapsed.
    const afterReexpand = computeCollapsedNodes(sections, new Set(["h3:For you\0Topic B"]));
    assert.deepEqual([...afterReexpand], ["p-b"]);
  });

  it("ignores keys not present in the current document", () => {
    const sections = findCollapsibleSections([item("h2-a", "H2", "Answer"), item("p-a", "P")]);
    const collapsed = computeCollapsedNodes(sections, new Set(["h2:Missing"]));
    assert.equal(collapsed.size, 0);
  });
});

describe("findCollapsedSectionKeysContaining", () => {
  it("finds all collapsed enclosing sections for a direct or nested target without expanding an already-visible heading", () => {
    const sections = findCollapsibleSections([
      item("h2-foryou", "H2", "For you"),
      item("h3-a", "H3", "Topic A"),
      item("ul-a", "UL"),
      item("h3-b", "H3", "Topic B"),
      item("p-b", "P"),
    ]);

    const contains = (container: string, target: string) =>
      container === target || (container === "ul-a" && target === "li-a-nested");

    // Both For you and Topic A are collapsed; targeting a nested element inside Topic A expands both.
    const bothCollapsed = new Set(["h2:For you", "h3:For you\0Topic A"]);
    assert.deepEqual(
      findCollapsedSectionKeysContaining(sections, bothCollapsed, "li-a-nested", contains),
      ["h2:For you", "h3:For you\0Topic A"],
    );

    // Targeting the Topic A heading itself while For you and Topic A are collapsed only expands For you.
    assert.deepEqual(
      findCollapsedSectionKeysContaining(sections, bothCollapsed, "h3-a", contains),
      ["h2:For you"],
    );

    // When For you is expanded and only Topic A is collapsed, targeting the Topic A heading needs no expansion.
    const topicAOnly = new Set(["h3:For you\0Topic A"]);
    assert.deepEqual(findCollapsedSectionKeysContaining(sections, topicAOnly, "h3-a", contains), []);

    // Targeting an element in an expanded section returns nothing.
    assert.deepEqual(findCollapsedSectionKeysContaining(sections, topicAOnly, "p-b", contains), []);
  });
});

describe("CollapsedStateStore", () => {
  it("toggles keys per thread and evicts empty sets", () => {
    const store = new CollapsedStateStore(4);

    assert.equal(store.get("thr_1").size, 0);
    const s1 = store.toggle("thr_1", "h2:For you");
    assert.deepEqual([...s1], ["h2:For you"]);
    assert.equal(store.get("thr_2").size, 0);

    const s2 = store.toggle("thr_1", "h3:For you\0Topic A");
    assert.deepEqual([...s2], ["h2:For you", "h3:For you\0Topic A"]);

    const s3 = store.toggle("thr_1", "h2:For you");
    assert.deepEqual([...s3], ["h3:For you\0Topic A"]);

    const s4 = store.toggle("thr_1", "h3:For you\0Topic A");
    assert.equal(s4.size, 0);
    assert.equal(store.get("thr_1").size, 0);
  });

  it("expands multiple collapsed keys at once, preserves others, and no-ops when absent", () => {
    const store = new CollapsedStateStore(4);
    store.toggle("thr_1", "h2:For you");
    store.toggle("thr_1", "h3:For you\0Topic A");
    store.toggle("thr_1", "h2:Running");

    const before = store.get("thr_1");
    assert.equal(store.expand("thr_1", ["h2:Missing"]), before);

    const afterPartial = store.expand("thr_1", ["h2:For you", "h3:For you\0Topic A"]);
    assert.deepEqual([...afterPartial], ["h2:Running"]);
    assert.deepEqual([...store.get("thr_1")], ["h2:Running"]);

    const afterAll = store.expand("thr_1", ["h2:Running"]);
    assert.equal(afterAll.size, 0);
    assert.equal(store.get("thr_1").size, 0);
  });

  it("enforces LRU maxThreads capacity and refreshes recency on get()", () => {
    const store = new CollapsedStateStore(2);

    store.toggle("thr_1", "h2:A");
    store.toggle("thr_2", "h2:B");
    // Touch thr_1 so thr_2 becomes the least recently used.
    assert.deepEqual([...store.get("thr_1")], ["h2:A"]);

    store.toggle("thr_3", "h2:C");

    assert.deepEqual([...store.get("thr_1")], ["h2:A"]);
    assert.equal(store.get("thr_2").size, 0);
    assert.deepEqual([...store.get("thr_3")], ["h2:C"]);
  });
});
