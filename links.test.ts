import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  buildHostFileUrl,
  buildStorageFileUrl,
  isHtmlFilePath,
  openInExternalBrowser,
  relativePathWithinRoot,
  resolveExternalHtmlUrl,
  resolveLink,
  resolveMarkdownFileLink,
  type LinkContext,
} from "./links.ts";

const CONTEXT: LinkContext = {
  baseUrl: "/api/v1/threads/thr_abc123/thread-storage/files/",
  storageRootPath: "/home/ryan/.bb/thread-storage/thr_abc123",
  hostId: "host_fvfvspmy94",
};

describe("isHtmlFilePath", () => {
  it("matches .html and .htm case-insensitively and rejects other extensions", () => {
    assert.equal(isHtmlFilePath("report.html"), true);
    assert.equal(isHtmlFilePath("nested/Index.HTML"), true);
    assert.equal(isHtmlFilePath("/tmp/preview.htm"), true);
    assert.equal(isHtmlFilePath("/tmp/preview.HTM"), true);

    assert.equal(isHtmlFilePath("report.md"), false);
    assert.equal(isHtmlFilePath("report.html.bak"), false);
    assert.equal(isHtmlFilePath("report.xhtml"), false);
    assert.equal(isHtmlFilePath(""), false);
  });
});

describe("resolveLink", () => {
  it("classifies URLs, threads, host files, and storage files while preserving query/hash suffixes", () => {
    assert.deepEqual(resolveLink("https://example.com/a?x=1#y"), {
      kind: "url",
      url: "https://example.com/a?x=1#y",
    });
    assert.deepEqual(resolveLink("@thread:thr_abc123"), {
      kind: "thread",
      threadId: "thr_abc123",
    });
    assert.deepEqual(resolveLink("report.html"), {
      kind: "storage-file",
      path: "report.html",
      suffix: "",
    });
    assert.deepEqual(resolveLink("././sub/my%20report%20%231.html?tab=diff#sec-2"), {
      kind: "storage-file",
      path: "sub/my report #1.html",
      suffix: "?tab=diff#sec-2",
    });
    assert.deepEqual(resolveLink("/home/ryan/code/scratch/review.html#top"), {
      kind: "host-file",
      path: "/home/ryan/code/scratch/review.html",
      suffix: "#top",
    });
    assert.deepEqual(resolveLink("file:///home/ryan/out/view.htm"), {
      kind: "host-file",
      path: "/home/ryan/out/view.htm",
      suffix: "",
    });
    assert.deepEqual(resolveLink("file://localhost/home/ryan/out/view.html"), {
      kind: "host-file",
      path: "/home/ryan/out/view.html",
      suffix: "",
    });
  });

  it("rejects traversal, encoded slashes, empty paths, and unsupported schemes", () => {
    assert.equal(resolveLink("../secret.html"), null);
    assert.equal(resolveLink("..%2Fsecret.html"), null);
    assert.equal(resolveLink("/home/ryan/../secret.html"), null);
    assert.equal(resolveLink("sub/a%2Fb.html"), null);
    assert.equal(resolveLink("./"), null);
    assert.equal(resolveLink("javascript:alert(1)"), null);
    assert.equal(resolveLink("mailto:test@example.com"), null);
    assert.equal(resolveLink("bad%E0%A4%A.html"), null);
  });
});

describe("relativePathWithinRoot", () => {
  it("returns relative path only when strictly inside rootPath", () => {
    assert.equal(
      relativePathWithinRoot("/home/ryan/.bb/thread-storage/thr_1/sub/report.html", "/home/ryan/.bb/thread-storage/thr_1"),
      "sub/report.html",
    );
    assert.equal(
      relativePathWithinRoot("/home/ryan/.bb/thread-storage/thr_1/report.html", "/home/ryan/.bb/thread-storage/thr_1/"),
      "report.html",
    );
    assert.equal(
      relativePathWithinRoot("/home/ryan/.bb/thread-storage/thr_1-extra/report.html", "/home/ryan/.bb/thread-storage/thr_1"),
      null,
    );
    assert.equal(
      relativePathWithinRoot("/home/ryan/.bb/thread-storage/thr_1", "/home/ryan/.bb/thread-storage/thr_1"),
      null,
    );
    assert.equal(
      relativePathWithinRoot("/home/ryan/.bb/thread-storage/thr_1/../x.html", "/home/ryan/.bb/thread-storage/thr_1"),
      null,
    );
  });
});

describe("external HTML URL builders", () => {
  it("builds segment-encoded BB HTTP URLs for storage and host files", () => {
    assert.equal(
      buildStorageFileUrl(CONTEXT.baseUrl, "reports/my report #1.html", "#summary"),
      "/api/v1/threads/thr_abc123/thread-storage/files/reports/my%20report%20%231.html#summary",
    );
    assert.equal(
      buildHostFileUrl(CONTEXT.hostId, "/home/ryan/code/my report.html", "?v=2#top"),
      "/api/v1/hosts/host_fvfvspmy94/files/home/ryan/code/my%20report.html?v=2#top",
    );
  });

  it("resolves external URLs for local .html/.htm links and returns null for non-HTML files", () => {
    assert.equal(
      resolveExternalHtmlUrl({ kind: "storage-file", path: "diff.html", suffix: "#h1" }, CONTEXT),
      "/api/v1/threads/thr_abc123/thread-storage/files/diff.html#h1",
    );
    assert.equal(
      resolveExternalHtmlUrl(
        { kind: "host-file", path: "/home/ryan/.bb/thread-storage/thr_abc123/nested/diff.htm", suffix: "" },
        CONTEXT,
      ),
      "/api/v1/threads/thr_abc123/thread-storage/files/nested/diff.htm",
    );
    assert.equal(
      resolveExternalHtmlUrl(
        { kind: "host-file", path: "/home/ryan/code/scratch/review.html", suffix: "?tab=1" },
        CONTEXT,
      ),
      "/api/v1/hosts/host_fvfvspmy94/files/home/ryan/code/scratch/review.html?tab=1",
    );
    assert.equal(
      resolveExternalHtmlUrl({ kind: "storage-file", path: "notes.md", suffix: "" }, CONTEXT),
      null,
    );
    assert.equal(
      resolveExternalHtmlUrl({ kind: "host-file", path: "/home/ryan/notes.md", suffix: "" }, CONTEXT),
      null,
    );
    assert.equal(
      resolveExternalHtmlUrl({ kind: "host-file", path: "/home/ryan/../secret.html", suffix: "" }, CONTEXT),
      null,
    );
  });
});

describe("resolveMarkdownFileLink", () => {
  it("routes .html/.htm file:// links to BB HTTP URLs and leaves other files in preview", () => {
    assert.deepEqual(
      resolveMarkdownFileLink(
        "file:///home/ryan/.bb/thread-storage/thr_abc123/my%20diff.html#line-4",
        CONTEXT,
      ),
      {
        kind: "external-html",
        url: "/api/v1/threads/thr_abc123/thread-storage/files/my%20diff.html#line-4",
      },
    );
    assert.deepEqual(
      resolveMarkdownFileLink("file:///home/ryan/code/scratch/mockup.htm?mode=dark", CONTEXT),
      {
        kind: "external-html",
        url: "/api/v1/hosts/host_fvfvspmy94/files/home/ryan/code/scratch/mockup.htm?mode=dark",
      },
    );
    assert.deepEqual(
      resolveMarkdownFileLink("file:///home/ryan/code/scratch/plan.md", CONTEXT),
      {
        kind: "preview",
        path: "/home/ryan/code/scratch/plan.md",
      },
    );
    assert.equal(resolveMarkdownFileLink("https://example.com/a.html", CONTEXT), null);
    assert.equal(resolveMarkdownFileLink("#section", CONTEXT), null);
    assert.equal(resolveMarkdownFileLink(null, CONTEXT), null);
    assert.equal(resolveMarkdownFileLink("file:///bad%E0%A4%A.html", CONTEXT), null);
  });
});

describe("openInExternalBrowser", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it("uses bbDesktop.openExternalUrl on desktop BB without calling window.open", () => {
    const desktopOpened: string[] = [];
    const webOpened: unknown[][] = [];
    (globalThis as { window?: unknown }).window = {
      location: { href: "https://jump-box-ryan.barracuda-minnow.ts.net/projects/proj_1/threads/thr_abc123" },
      bbDesktop: { openExternalUrl: (url: string) => desktopOpened.push(url) },
      open: (...args: unknown[]) => webOpened.push(args),
    };

    openInExternalBrowser("/api/v1/threads/thr_abc123/thread-storage/files/report.html#sec");
    assert.deepEqual(desktopOpened, [
      "https://jump-box-ryan.barracuda-minnow.ts.net/api/v1/threads/thr_abc123/thread-storage/files/report.html#sec",
    ]);
    assert.deepEqual(webOpened, []);
  });

  it("uses bb.native.post on mobile BB when open-external capability is present", () => {
    const posted: unknown[] = [];
    const webOpened: unknown[][] = [];
    (globalThis as { window?: unknown }).window = {
      location: { href: "https://bb.example/threads/thr_abc123" },
      bb: { native: { capabilities: ["open-external"], post: (msg: unknown) => posted.push(msg) } },
      open: (...args: unknown[]) => webOpened.push(args),
    };

    openInExternalBrowser("/api/v1/hosts/host_1/files/tmp/view.html");
    assert.deepEqual(posted, [
      { type: "open-external", url: "https://bb.example/api/v1/hosts/host_1/files/tmp/view.html" },
    ]);
    assert.deepEqual(webOpened, []);
  });

  it("falls back to window.open with _blank and noopener,noreferrer on web BB", () => {
    const webOpened: unknown[][] = [];
    (globalThis as { window?: unknown }).window = {
      location: { href: "http://localhost:3000/threads/thr_abc123" },
      open: (...args: unknown[]) => webOpened.push(args),
    };

    openInExternalBrowser("/api/v1/threads/thr_abc123/thread-storage/files/report.html");
    assert.deepEqual(webOpened, [
      [
        "http://localhost:3000/api/v1/threads/thr_abc123/thread-storage/files/report.html",
        "_blank",
        "noopener,noreferrer",
      ],
    ]);
  });

  it("refuses non-http(s) URLs", () => {
    const webOpened: unknown[][] = [];
    (globalThis as { window?: unknown }).window = {
      location: { href: "http://localhost:3000/threads/thr_abc123" },
      open: (...args: unknown[]) => webOpened.push(args),
    };

    openInExternalBrowser("javascript:alert(1)");
    assert.deepEqual(webOpened, []);
  });
});
