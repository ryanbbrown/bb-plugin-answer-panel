import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin, {
  HISTORY_MIGRATIONS,
  MAX_HISTORY_PER_THREAD,
  createHistoryStore,
  extractAnswerSection,
  extractFullSnapshot,
  removeArtifact,
  rpcContract,
  stripRunningSection,
  type Answer,
  type HistoryEntry,
} from "./server.ts";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function createMigratedDb(): Database.Database {
  const db = new Database(":memory:");
  for (const sql of HISTORY_MIGRATIONS) {
    db.exec(sql);
  }
  return db;
}

describe("stripRunningSection and extractFullSnapshot", () => {
  it("ignores Running-only changes while capturing Answer, For you, Specs, and style changes", () => {
    const base = [
      "<style>.note { color: red; }</style>",
      "<h2>Specs</h2>",
      "<p>Spec v1</p>",
      "<hr>",
      "<h2>Answer</h2>",
      "<p>Answer v1</p>",
      "<hr>",
      "<h2>For you</h2>",
      "<h3>Topic A</h3>",
      "<p>Details A</p>",
      "<hr>",
      "<h2>Running</h2>",
      "<p>Worker 1</p>",
    ].join("\n");

    const runningChanged = base.replace("<p>Worker 1</p>", "<p>Worker 2</p><p>More logs</p>");
    const runningRemoved = base.slice(0, base.indexOf("\n<hr>\n<h2>Running</h2>"));
    const answerChanged = base.replace("<p>Answer v1</p>", "<p>Answer v2</p>");
    const forYouChanged = base.replace("<p>Details A</p>", "<p>Details B</p>");
    const specsChanged = base.replace("<p>Spec v1</p>", "<p>Spec v2</p>");
    const styleChanged = base.replace("color: red;", "color: blue;");

    const sBase = extractFullSnapshot(base, []);
    const sRunningChanged = extractFullSnapshot(runningChanged, []);
    const sRunningRemoved = extractFullSnapshot(runningRemoved, []);
    const sAnswerChanged = extractFullSnapshot(answerChanged, []);
    const sForYouChanged = extractFullSnapshot(forYouChanged, []);
    const sSpecsChanged = extractFullSnapshot(specsChanged, []);
    const sStyleChanged = extractFullSnapshot(styleChanged, []);

    assert.ok(sBase && sRunningChanged && sRunningRemoved);
    assert.ok(sAnswerChanged && sForYouChanged && sSpecsChanged && sStyleChanged);

    assert.equal(sRunningChanged.snapshotHash, sBase.snapshotHash);
    assert.equal(sRunningRemoved.snapshotHash, sBase.snapshotHash);

    assert.notEqual(sAnswerChanged.snapshotHash, sBase.snapshotHash);
    assert.notEqual(sForYouChanged.snapshotHash, sBase.snapshotHash);
    assert.notEqual(sSpecsChanged.snapshotHash, sBase.snapshotHash);
    assert.notEqual(sStyleChanged.snapshotHash, sBase.snapshotHash);
  });

  it("strips Running when placed between other sections", () => {
    const withoutRunning = [
      "<h2>Answer</h2>",
      "<p>Done</p>",
      "<hr>",
      "<h2>For you</h2>",
      "<h3>Topic A</h3>",
    ].join("\n");
    const withRunningMiddle = [
      "<h2>Answer</h2>",
      "<p>Done</p>",
      "<hr>",
      "<h2>Running</h2>",
      "<p>Still checking</p>",
      "<hr>",
      "<h2>For you</h2>",
      "<h3>Topic A</h3>",
    ].join("\n");

    assert.equal(stripRunningSection(withRunningMiddle), withoutRunning);
    assert.equal(
      extractFullSnapshot(withRunningMiddle, [])?.snapshotHash,
      extractFullSnapshot(withoutRunning, [])?.snapshotHash,
    );
  });

  it("hashes Running-only documents to a constant hash so progress updates do not create extra history rows", () => {
    const run1 = "<style>p { margin: 0; }</style>\n<h2>Running</h2>\n<p>Step 1</p>";
    const run2 = "<style>p { margin: 0; }</style>\n<h2>Running</h2>\n<p>Step 2</p>";
    const run3 = "<h2>Running</h2>\n<p>Step 3</p>";

    const s1 = extractFullSnapshot(run1, []);
    const s2 = extractFullSnapshot(run2, []);
    const s3 = extractFullSnapshot(run3, []);

    assert.ok(s1 && s2 && s3);
    assert.equal(s1.snapshotHash, s2.snapshotHash);
    assert.equal(s2.snapshotHash, s3.snapshotHash);
    assert.equal(s1.fullHtml, run1);
    assert.equal(s1.answerHtml, "");
    assert.equal(s1.legacyAnswerHash, null);
  });

  it("captures non-empty HTML without <h2>Answer</h2> and skips empty HTML", () => {
    const html = "<h2>For you</h2>\n<h3>Approve deploy</h3>\n<p>Ready to ship.</p>";
    const snap = extractFullSnapshot(html, ["  Old   topic  "]);
    assert.ok(snap);
    assert.equal(snap.fullHtml, html);
    assert.equal(snap.answerHtml, "");
    assert.equal(snap.legacyAnswerHash, null);
    assert.equal(snap.doneJson, JSON.stringify(["Old topic"]));

    assert.equal(extractFullSnapshot("   \n\t  ", []), null);
  });
});

describe("HISTORY_MIGRATIONS and legacy compatibility", () => {
  it("keeps HISTORY_MIGRATIONS[0..3] byte-for-byte intact and migrates existing legacy DBs cleanly", () => {
    assert.equal(
      sha256(HISTORY_MIGRATIONS[0]!),
      "c3583140b934c7c2fdcb858cfc34bef099f3c7d93200815af7ed17e041eca18f",
    );
    assert.equal(
      sha256(HISTORY_MIGRATIONS[1]!),
      "27d919d8361a5f5c9242071953f5290cf8d566c078414b3222d581b241633c71",
    );
    assert.equal(HISTORY_MIGRATIONS[2], "ALTER TABLE answer_history ADD COLUMN full_html TEXT");
    assert.equal(HISTORY_MIGRATIONS[3], "ALTER TABLE answer_history ADD COLUMN done_json TEXT");
    assert.equal(HISTORY_MIGRATIONS[4], "ALTER TABLE answer_history ADD COLUMN baseline_hash TEXT");

    const db = new Database(":memory:");
    db.exec(HISTORY_MIGRATIONS[0]!);
    db.exec(HISTORY_MIGRATIONS[1]!);

    const oldHtml = "<style>.a{color:green}</style>\n<h2>Answer</h2>\n<p>Old answer</p>";
    const latestHtml =
      "<style>.b{color:blue}</style>\n<h2>Answer</h2>\n<p>Latest answer</p>\n<hr>\n<h2>For you</h2>\n<h3>Item 1</h3>";
    const oldExtracted = extractAnswerSection(oldHtml)!;
    const latestExtracted = extractAnswerSection(latestHtml)!;

    db.prepare(
      `INSERT INTO answer_history (
        thread_id, answer_hash, answer_html, styles_css, prompt_preview, recorded_at_ms, finalized
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("thr_legacy", oldExtracted.answerHash, oldExtracted.answerHtml, oldExtracted.stylesCss, "First prompt", 1000, 1);
    db.prepare(
      `INSERT INTO answer_history (
        thread_id, answer_hash, answer_html, styles_css, prompt_preview, recorded_at_ms, finalized
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "thr_legacy",
      latestExtracted.answerHash,
      latestExtracted.answerHtml,
      latestExtracted.stylesCss,
      "Second prompt",
      2000,
      1,
    );

    for (const sql of HISTORY_MIGRATIONS.slice(2)) {
      db.exec(sql);
    }

    const store = createHistoryStore(db);

    // Before backfill, both rows render as legacy Answer-only entries.
    const before = store.list("thr_legacy", 10, null);
    assert.equal(before.entries.length, 2);
    assert.equal(before.entries[0]!.isFullSnapshot, false);
    assert.equal(before.entries[0]!.html, `<h2>Answer</h2>\n${latestExtracted.answerHtml}`);
    assert.equal(before.entries[0]!.stylesCss, latestExtracted.stylesCss);
    assert.deepEqual(before.entries[0]!.done, []);

    // Reading the current answer.html backfills the latest legacy row in place without inserting a duplicate.
    const insertedId = store.recordSnapshot("thr_legacy", latestHtml, ["Done item"], 9999);
    assert.equal(insertedId, null);

    const summary = store.getSummary("thr_legacy");
    assert.equal(summary.historyCount, 2);

    const after = store.list("thr_legacy", 10, null);
    assert.equal(after.entries.length, 2);

    const latestRow = after.entries[0]!;
    assert.equal(latestRow.isFullSnapshot, true);
    assert.equal(latestRow.html, latestHtml);
    assert.equal(latestRow.stylesCss, "");
    assert.deepEqual(latestRow.done, ["Done item"]);
    assert.equal(latestRow.recordedAtMs, 2000);
    assert.equal(latestRow.promptPreview, "Second prompt");

    const olderRow = after.entries[1]!;
    assert.equal(olderRow.isFullSnapshot, false);
    assert.equal(olderRow.html, `<h2>Answer</h2>\n${oldExtracted.answerHtml}`);
    assert.equal(olderRow.stylesCss, oldExtracted.stylesCss);
    assert.deepEqual(olderRow.done, []);
    assert.equal(olderRow.recordedAtMs, 1000);
    assert.equal(olderRow.promptPreview, "First prompt");

    // Finalized state was preserved, so a Running-only edit after backfill does not insert or overwrite.
    const runningHtml = `${latestHtml}\n<hr>\n<h2>Running</h2>\n<p>Background job</p>`;
    assert.equal(store.recordSnapshot("thr_legacy", runningHtml, ["Done item"], 10_000), null);
    assert.equal(store.getSummary("thr_legacy").historyCount, 2);

    db.close();
  });
});

describe("createHistoryStore state transitions", () => {
  it("creates a new row for every same-turn non-Running revision while updating Running-only edits in place", () => {
    const base = [
      "<style>.note { color: red; }</style>",
      "<h2>Specs</h2>",
      "<p>Spec v1</p>",
      "<hr>",
      "<h2>Answer</h2>",
      "<p>First draft</p>",
      "<hr>",
      "<h2>For you</h2>",
      "<h3>Topic A</h3>",
      "<p>Details A</p>",
      "<hr>",
      "<h2>Running</h2>",
      "<p>Step 1</p>",
    ].join("\n");

    const cases: Array<{
      name: string;
      nextHtml: string;
      nextDone: string[];
      expectNewRow: boolean;
    }> = [
      {
        name: "Running-only edit updates open row in place",
        nextHtml: base.replace("<p>Step 1</p>", "<p>Step 2</p>"),
        nextDone: ["Earlier"],
        expectNewRow: false,
      },
      {
        name: "Answer edit inserts a new row and finalizes prior row",
        nextHtml: base.replace("<p>First draft</p>", "<p>Revised answer</p>"),
        nextDone: ["Earlier"],
        expectNewRow: true,
      },
      {
        name: "For you edit inserts a new row and finalizes prior row",
        nextHtml: base.replace("<p>Details A</p>", "<p>Details B</p>"),
        nextDone: ["Earlier", "Topic A"],
        expectNewRow: true,
      },
      {
        name: "Specs edit inserts a new row and finalizes prior row",
        nextHtml: base.replace("<p>Spec v1</p>", "<p>Spec v2</p>"),
        nextDone: ["Earlier"],
        expectNewRow: true,
      },
      {
        name: "style edit inserts a new row and finalizes prior row",
        nextHtml: base.replace("color: red;", "color: blue;"),
        nextDone: ["Earlier"],
        expectNewRow: true,
      },
    ];

    for (const tc of cases) {
      const db = createMigratedDb();
      const store = createHistoryStore(db);
      const threadId = `thr_case_${tc.name}`;

      const id1 = store.recordSnapshot(threadId, base, ["Earlier"], 1000);
      assert.ok(id1 !== null, tc.name);

      const id2 = store.recordSnapshot(threadId, tc.nextHtml, tc.nextDone, 1100);
      if (tc.expectNewRow) {
        assert.ok(id2 !== null && id2 > id1, tc.name);
        assert.equal(store.getSummary(threadId).historyCount, 2, tc.name);
        const rows = db
          .prepare<[string], { id: number; finalized: number }>(
            `SELECT id, finalized FROM answer_history WHERE thread_id = ? ORDER BY id ASC`,
          )
          .all(threadId);
        assert.deepEqual(
          rows,
          [
            { id: id1, finalized: 1 },
            { id: id2, finalized: 0 },
          ],
          tc.name,
        );
        const listed = store.list(threadId, 10, null);
        assert.equal(listed.entries[0]!.html, tc.nextHtml, tc.name);
        assert.deepEqual(listed.entries[0]!.done, tc.nextDone, tc.name);
        assert.equal(listed.entries[1]!.html, base, tc.name);
      } else {
        assert.equal(id2, null, tc.name);
        assert.equal(store.getSummary(threadId).historyCount, 1, tc.name);
        assert.equal(store.list(threadId, 10, null).entries[0]!.html, tc.nextHtml, tc.name);
      }

      db.close();
    }
  });

  it("skips post-finalization Running edits, preserves same-turn reverts, and preserves unfinalized legacy rows on new revisions", () => {
    const db = createMigratedDb();
    const store = createHistoryStore(db);
    const threadId = "thr_1";

    const v1 = [
      "<h2>Answer</h2>",
      "<p>Answer v1</p>",
      "<hr>",
      "<h2>For you</h2>",
      "<h3>Topic A</h3>",
      "<hr>",
      "<h2>Running</h2>",
      "<p>Step 1</p>",
    ].join("\n");
    const v2 = v1.replace("<p>Answer v1</p>", "<p>Answer v2</p>");

    const id1 = store.recordSnapshot(threadId, v1, ["Earlier"], 1000);
    assert.ok(id1 !== null);
    store.finalize(threadId);
    const afterTurn1 = store.getSummary(threadId);

    // Post-finalization Running-only update does not insert or bump historyVersion.
    const postFinalRunning = v1.replace("<p>Step 1</p>", "<p>Step 2</p>");
    assert.equal(store.recordSnapshot(threadId, postFinalRunning, ["Earlier"], 1500), null);
    assert.deepEqual(store.getSummary(threadId), afterTurn1);

    // Editing to v2 and reverting back to v1 within an open turn preserves both v2 and the revert.
    const id2 = store.recordSnapshot(threadId, v2, ["Earlier"], 2000);
    assert.ok(id2 !== null && id2 > id1);
    const id3 = store.recordSnapshot(threadId, v1, ["Earlier"], 2100);
    assert.ok(id3 !== null && id3 > id2);
    store.finalize(threadId);

    const listed = store.list(threadId, 10, null);
    assert.equal(listed.entries.length, 3);
    assert.equal(listed.entries[0]!.html, v1);
    assert.equal(listed.entries[1]!.html, v2);
    assert.equal(listed.entries[2]!.html, v1);

    // An unfinalized legacy row (full_html IS NULL) is finalized rather than overwritten when a new revision arrives.
    const legacyHtml = "<h2>Answer</h2>\n<p>Legacy draft</p>";
    const legacyExtracted = extractAnswerSection(legacyHtml)!;
    const legacyInfo = db
      .prepare(
        `INSERT INTO answer_history (
          thread_id, answer_hash, answer_html, styles_css, prompt_preview, recorded_at_ms, finalized
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("thr_legacy_open", legacyExtracted.answerHash, legacyExtracted.answerHtml, "", "Prompt", 1000, 0);
    const legacyId = Number(legacyInfo.lastInsertRowid);
    const newId = store.recordSnapshot("thr_legacy_open", "<h2>Answer</h2>\n<p>New full answer</p>", [], 2000);
    assert.ok(newId !== null && newId > legacyId);
    const legacyRows = db
      .prepare<[string], { id: number; finalized: number }>(
        `SELECT id, finalized FROM answer_history WHERE thread_id = ? ORDER BY id ASC`,
      )
      .all("thr_legacy_open");
    assert.deepEqual(legacyRows, [
      { id: legacyId, finalized: 1 },
      { id: newId, finalized: 0 },
    ]);

    db.close();
  });

  it("keeps consecutive Running-only updates in one row before the first Answer and skips Running-only updates after Done removes the last For you topic", () => {
    const db = createMigratedDb();
    const store = createHistoryStore(db);
    const threadId = "thr_running_only";

    const run1 = "<h2>Running</h2>\n<p>Step 1</p>";
    const run2 = "<h2>Running</h2>\n<p>Step 2</p>";
    const run3 = "<style>.x{color:red}</style>\n<h2>Running</h2>\n<p>Step 3</p>";
    const ans1 = "<h2>Answer</h2>\n<p>First answer</p>\n<hr>\n<h2>Running</h2>\n<p>Step 3</p>";
    const ans2 = "<h2>Answer</h2>\n<p>Second answer</p>";

    const id1 = store.recordSnapshot(threadId, run1, [], 1000);
    assert.ok(id1 !== null);
    assert.equal(store.recordSnapshot(threadId, run2, [], 1100), null);
    assert.equal(store.recordSnapshot(threadId, run3, [], 1200), null);
    assert.equal(store.getSummary(threadId).historyCount, 1);
    assert.equal(store.list(threadId, 10, null).entries[0]!.html, run3);

    // First real Answer replaces the open Running-only placeholder row; subsequent Answer inserts a second row.
    assert.equal(store.recordSnapshot(threadId, ans1, [], 1300), null);
    assert.equal(store.getSummary(threadId).historyCount, 1);
    assert.equal(store.list(threadId, 10, null).entries[0]!.html, ans1);

    const id2 = store.recordSnapshot(threadId, ans2, [], 1400);
    assert.ok(id2 !== null && id2 > id1);
    assert.equal(store.getSummary(threadId).historyCount, 2);

    // Post-finalization Running-only updates on a Running-only turn also stay at 1 row.
    const thread2 = "thr_running_final";
    const f1 = store.recordSnapshot(thread2, run1, [], 1000);
    assert.ok(f1 !== null);
    assert.equal(store.recordSnapshot(thread2, run2, [], 1100), null);
    store.finalize(thread2);
    assert.equal(store.recordSnapshot(thread2, run3, [], 1200), null);
    assert.equal(store.getSummary(thread2).historyCount, 1);

    // Done removing the last For you topic leaving only Running does not create phantom rows on Running edits.
    const thread3 = "thr_done_leaves_running";
    const preDone = "<h2>For you</h2>\n<h3>Only topic</h3>\n<p>Body</p>\n<hr>\n<h2>Running</h2>\n<p>Worker 1</p>";
    const postDone = "<h2>Running</h2>\n<p>Worker 1</p>";
    const postDoneRunning2 = "<h2>Running</h2>\n<p>Worker 2</p>";
    assert.ok(store.recordSnapshot(thread3, preDone, [], 1000) !== null);
    store.finalize(thread3);
    store.recordDoneBaseline(thread3, preDone, [], 1000, postDone);
    assert.equal(store.recordSnapshot(thread3, postDone, ["Only topic"], 1100), null);
    assert.equal(store.recordSnapshot(thread3, postDoneRunning2, ["Only topic"], 1200), null);
    assert.equal(store.getSummary(thread3).historyCount, 1);

    db.close();
  });
});

type TestRpcHandlers = {
  read: (input: { threadId: string; knownVersion: string | null }) => Promise<Answer>;
  history: (input: {
    threadId: string;
    limit?: number;
    beforeId?: number | null;
  }) => Promise<{ entries: HistoryEntry[]; hasMore: boolean }>;
  markDone: (input: { threadId: string; heading: string }) => Promise<Record<string, never>>;
  dismissArtifact: (input: { threadId: string; key: string }) => Promise<Record<string, never>>;
};

async function createPluginHarness(options: {
  db?: Database.Database;
  files?: Map<string, { content: string; modifiedAtMs: number }>;
  threadId: string;
  storageRootPath?: string;
  localHost?: boolean;
  onBeforeRead?: (filePath: string) => Promise<void>;
  onAfterRead?: (filePath: string) => void;
  onBeforeWrite?: (filePath: string) => Promise<void>;
}) {
  const db = options.db ?? new Database(":memory:");
  const files = options.files ?? new Map<string, { content: string; modifiedAtMs: number }>();
  const storageRootPath = options.storageRootPath ?? `/virtual/storage/${options.threadId}`;
  const hostId = options.localHost ? "host_local_test" : "host_remote_test";
  const threadId = options.threadId;

  const eventHandlers = new Map<string, Array<(payload: unknown) => unknown>>();
  const publishWaiters: Array<() => void> = [];
  const registered: { handlers?: TestRpcHandlers } = {};

  const fakeBb = {
    storage: {
      database: () => db,
      migrate: (targetDb: Database.Database, statements: string[]) => {
        targetDb.exec(
          `CREATE TABLE IF NOT EXISTS _bb_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, statement_hash TEXT)`,
        );
        const existing = targetDb
          .prepare<[], { id: number; statement_hash: string }>(
            `SELECT id, statement_hash FROM _bb_migrations ORDER BY id`,
          )
          .all();
        for (const row of existing) {
          assert.equal(sha256(statements[row.id]!), row.statement_hash);
        }
        const insertMig = targetDb.prepare(
          `INSERT INTO _bb_migrations (id, applied_at, statement_hash) VALUES (?, ?, ?)`,
        );
        for (let i = existing.length; i < statements.length; i++) {
          targetDb.exec(statements[i]!);
          insertMig.run(i, Date.now(), sha256(statements[i]!));
        }
      },
    },
    realtime: {
      publish: () => {
        const resolve = publishWaiters.shift();
        resolve?.();
      },
    },
    events: {
      on: (event: string, handler: (payload: unknown) => unknown) => {
        const list = eventHandlers.get(event) ?? [];
        list.push(handler);
        eventHandlers.set(event, list);
      },
    },
    rpc: {
      register: (_contract: unknown, handlers: TestRpcHandlers) => {
        registered.handlers = handlers;
      },
    },
    sdk: {
      hosts: {
        list: async () =>
          options.localHost ? [{ id: hostId, name: os.hostname(), machineProviderId: null }] : [],
      },
      threads: {
        storageLocation: async () => ({ storageRootPath, hostId }),
        get: async () => ({ id: threadId, environment: { hostId } }),
        events: {
          list: async () => [],
        },
      },
      files: {
        read: async ({ path: filePath }: { path: string }) => {
          if (options.onBeforeRead) {
            await options.onBeforeRead(filePath);
          }
          const entry = files.get(filePath);
          if (!entry) {
            const err = new Error("Not found") as Error & { status: number };
            err.status = 404;
            throw err;
          }
          const result = {
            content: entry.content,
            contentEncoding: "utf8",
            sha256: sha256(entry.content),
            sizeBytes: Buffer.byteLength(entry.content, "utf8"),
            modifiedAtMs: entry.modifiedAtMs,
          };
          options.onAfterRead?.(filePath);
          return result;
        },
        write: async ({
          path: filePath,
          content,
          expectedSha256,
        }: {
          path: string;
          content: string;
          expectedSha256: string | null;
        }) => {
          if (options.onBeforeWrite) {
            await options.onBeforeWrite(filePath);
          }
          const current = files.get(filePath);
          const currentSha = current ? sha256(current.content) : null;
          if (currentSha !== expectedSha256) {
            return { outcome: "conflict" };
          }
          files.set(filePath, { content, modifiedAtMs: (current?.modifiedAtMs ?? 1000) + 100 });
          return { outcome: "written" };
        },
      },
    },
  } as unknown as BbPluginApi;

  await plugin(fakeBb);
  assert.ok(registered.handlers);
  const rpc = registered.handlers;

  function emitIdle(): Promise<void> {
    return new Promise((resolve) => {
      publishWaiters.push(resolve);
      for (const fn of eventHandlers.get("thread.idle") ?? []) {
        fn({ thread: { id: threadId } });
      }
    });
  }

  function nextPublish(): Promise<void> {
    return new Promise((resolve) => {
      publishWaiters.push(resolve);
    });
  }

  function emitActive(): void {
    for (const fn of eventHandlers.get("thread.active") ?? []) {
      fn({ thread: { id: threadId } });
    }
  }

  async function emitThreadEvents(): Promise<void> {
    await Promise.all(
      (eventHandlers.get("experimental_thread.events") ?? []).map((fn) =>
        Promise.resolve(fn({ thread: { id: threadId } })),
      ),
    );
  }

  function emitDeleted(): void {
    for (const fn of eventHandlers.get("thread.deleted") ?? []) {
      fn({ thread: { id: threadId } });
    }
  }

  return {
    db,
    files,
    storageRootPath,
    htmlPath: `${storageRootPath}/answer.html`,
    rpc,
    emitIdle,
    nextPublish,
    emitActive,
    emitDeleted,
    emitThreadEvents,
  };
}

describe("plugin RPC integration: markDone exclusion and baseline_hash", () => {
  it("skips history capture on markDone writes, handles Running-only updates after Done, and resumes on real agent writes", async () => {
    const threadId = "thr_done";
    const h = await createPluginHarness({ threadId });

    const htmlTurn1 = [
      "<h2>Answer</h2>",
      "<p>Turn 1 answer</p>",
      "<hr>",
      "<h2>For you</h2>",
      "<h3>Topic A</h3>",
      "<p>Body A</p>",
      "<hr>",
      "<h3>Topic B</h3>",
      "<p>Body B</p>",
      "<hr>",
      "<h2>Running</h2>",
      "<p>Worker 1</p>",
    ].join("\n");
    h.files.set(h.htmlPath, { content: htmlTurn1, modifiedAtMs: 1000 });

    const r1 = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(r1.kind, "html");
    assert.equal(r1.historyCount, 1);

    await h.emitIdle();
    const beforeMarkDone = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(beforeMarkDone.kind, "html");
    assert.equal(beforeMarkDone.historyCount, 1);

    // markDone edits answer.html and answer-done.json, but MUST NOT add a history row or bump historyVersion.
    await h.rpc.markDone({ threadId, heading: "Topic A" });
    const afterMarkDone = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(afterMarkDone.kind, "html");
    assert.ok(!afterMarkDone.content.includes("<h3>Topic A</h3>"));
    assert.deepEqual(afterMarkDone.done, ["Topic A"]);
    assert.equal(afterMarkDone.historyCount, 1);
    assert.equal(afterMarkDone.latestHistoryId, beforeMarkDone.latestHistoryId);
    assert.equal(afterMarkDone.historyVersion, beforeMarkDone.historyVersion);

    // A Running-only update after markDone MUST NOT create a phantom history row or bump historyVersion.
    const postDoneRunning = afterMarkDone.content.replace("<p>Worker 1</p>", "<p>Worker 2</p>");
    h.files.set(h.htmlPath, { content: postDoneRunning, modifiedAtMs: 2500 });
    await h.emitIdle();
    const afterRunning = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(afterRunning.kind, "html");
    assert.equal(afterRunning.historyCount, 1);
    assert.equal(afterRunning.latestHistoryId, beforeMarkDone.latestHistoryId);
    assert.equal(afterRunning.historyVersion, beforeMarkDone.historyVersion);

    // A real agent write on Turn 2 IS captured with the current done list.
    const htmlTurn2 = [
      "<h2>Answer</h2>",
      "<p>Turn 2 answer</p>",
      "<hr>",
      "<h2>For you</h2>",
      "<h3>Topic B</h3>",
      "<p>Updated body B</p>",
    ].join("\n");
    h.files.set(h.htmlPath, { content: htmlTurn2, modifiedAtMs: 5000 });
    h.emitActive();

    const r2 = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(r2.kind, "html");
    assert.equal(r2.historyCount, 2);
    assert.notEqual(r2.latestHistoryId, beforeMarkDone.latestHistoryId);

    const historyList = await h.rpc.history({ threadId, limit: 10 });
    assert.equal(historyList.entries.length, 2);
    assert.equal(historyList.entries[0]!.html, htmlTurn2);
    assert.deepEqual(historyList.entries[0]!.done, ["Topic A"]);
    assert.equal(historyList.entries[1]!.html, htmlTurn1);
    assert.deepEqual(historyList.entries[1]!.done, []);

    h.db.close();
  });

  it("does not suppress a new agent answer when markDone is a no-op because the topic was already removed", async () => {
    const threadId = "thr_done_noop";
    const h = await createPluginHarness({ threadId });

    const htmlTurn1 = [
      "<h2>Answer</h2>",
      "<p>Turn 1 answer</p>",
      "<hr>",
      "<h2>For you</h2>",
      "<h3>Topic A</h3>",
      "<p>Body A</p>",
    ].join("\n");
    h.files.set(h.htmlPath, { content: htmlTurn1, modifiedAtMs: 1000 });
    await h.rpc.read({ threadId, knownVersion: null });
    await h.emitIdle();

    // Agent writes Turn 2 during the 5s undo window without Topic A before markDone executes.
    const htmlTurn2 = ["<h2>Answer</h2>", "<p>Turn 2 answer without Topic A</p>"].join("\n");
    h.files.set(h.htmlPath, { content: htmlTurn2, modifiedAtMs: 3000 });

    // markDone finds Topic A already absent (removeTopic returns null) and only updates answer-done.json.
    await h.rpc.markDone({ threadId, heading: "Topic A" });

    // Subsequent read MUST capture Turn 2 into history rather than suppressing it.
    const r2 = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(r2.kind, "html");
    assert.equal(r2.historyCount, 2);

    const historyList = await h.rpc.history({ threadId, limit: 10 });
    assert.equal(historyList.entries.length, 2);
    assert.equal(historyList.entries[0]!.html, htmlTurn2);
    assert.equal(historyList.entries[1]!.html, htmlTurn1);

    h.db.close();
  });

  it("preserves an uncaptured agent update that still contains the topic when markDone runs", async () => {
    const threadId = "thr_done_uncaptured";
    const h = await createPluginHarness({ threadId });

    const htmlTurn1 = [
      "<h2>Answer</h2>",
      "<p>Turn 1 answer</p>",
      "<hr>",
      "<h2>For you</h2>",
      "<h3>Topic A</h3>",
      "<p>Body A</p>",
    ].join("\n");
    h.files.set(h.htmlPath, { content: htmlTurn1, modifiedAtMs: 1000 });
    await h.rpc.read({ threadId, knownVersion: null });
    await h.emitIdle();

    // Agent writes an uncaptured Turn 2 answer that STILL includes Topic A.
    const htmlTurn2 = [
      "<h2>Answer</h2>",
      "<p>Turn 2 updated answer</p>",
      "<hr>",
      "<h2>For you</h2>",
      "<h3>Topic A</h3>",
      "<p>Body A</p>",
    ].join("\n");
    h.files.set(h.htmlPath, { content: htmlTurn2, modifiedAtMs: 3000 });

    // markDone runs before any read/idle captured Turn 2.
    await h.rpc.markDone({ threadId, heading: "Topic A" });

    // Reading the post-Done file preserves Turn 2 (with Topic A intact) and does NOT add a duplicate row.
    const afterDone = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(afterDone.kind, "html");
    assert.equal(afterDone.historyCount, 2);
    assert.ok(!afterDone.content.includes("<h3>Topic A</h3>"));

    const historyList = await h.rpc.history({ threadId, limit: 10 });
    assert.equal(historyList.entries.length, 2);
    assert.equal(historyList.entries[0]!.html, htmlTurn2);
    assert.deepEqual(historyList.entries[0]!.done, []);
    assert.equal(historyList.entries[1]!.html, htmlTurn1);

    h.db.close();
  });

  it("persists markDone exclusion across plugin reloads without creating a phantom row", async () => {
    const threadId = "thr_done_reload";
    const db = new Database(":memory:");
    const files = new Map<string, { content: string; modifiedAtMs: number }>();

    const h1 = await createPluginHarness({ db, files, threadId });
    const htmlTurn1 = [
      "<h2>Answer</h2>",
      "<p>Turn 1 answer</p>",
      "<hr>",
      "<h2>For you</h2>",
      "<h3>Topic A</h3>",
      "<p>Body A</p>",
      "<hr>",
      "<h3>Topic B</h3>",
      "<p>Body B</p>",
    ].join("\n");
    files.set(h1.htmlPath, { content: htmlTurn1, modifiedAtMs: 1000 });

    await h1.rpc.read({ threadId, knownVersion: null });
    await h1.emitIdle();
    const beforeReload = await h1.rpc.read({ threadId, knownVersion: null });
    assert.equal(beforeReload.kind, "html");
    assert.equal(beforeReload.historyCount, 1);

    await h1.rpc.markDone({ threadId, heading: "Topic A" });

    // Simulate a full plugin reload: brand-new plugin instance sharing only the SQLite DB and files on disk.
    const h2 = await createPluginHarness({ db, files, threadId });
    const afterReload = await h2.rpc.read({ threadId, knownVersion: null });
    assert.equal(afterReload.kind, "html");
    assert.equal(afterReload.historyCount, 1);
    assert.equal(afterReload.latestHistoryId, beforeReload.latestHistoryId);
    assert.equal(afterReload.historyVersion, beforeReload.historyVersion);

    // Even a Running-only edit after plugin reload still produces no phantom row.
    const postReloadRunning = `${afterReload.content}\n<hr>\n<h2>Running</h2>\n<p>Post-reload job</p>`;
    files.set(h2.htmlPath, { content: postReloadRunning, modifiedAtMs: 5000 });
    await h2.emitIdle();
    const afterReloadRunning = await h2.rpc.read({ threadId, knownVersion: null });
    assert.equal(afterReloadRunning.kind, "html");
    assert.equal(afterReloadRunning.historyCount, 1);
    assert.equal(afterReloadRunning.historyVersion, beforeReload.historyVersion);

    db.close();
  });

  it("does not allow a concurrent pre-Done read queued behind markDone to erase baseline_hash", async () => {
    const threadId = "thr_done_race";
    let pauseHtmlWrite = false;
    let notifyWritePaused: (() => void) | null = null;
    const writePaused = new Promise<void>((resolve) => {
      notifyWritePaused = resolve;
    });
    let releaseWrite: (() => void) | null = null;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });

    let watchConcurrentRead = false;
    let notifyConcurrentRead: (() => void) | null = null;
    const concurrentReadDone = new Promise<void>((resolve) => {
      notifyConcurrentRead = resolve;
    });

    const h = await createPluginHarness({
      threadId,
      onBeforeWrite: async (filePath) => {
        if (pauseHtmlWrite && filePath.endsWith("/answer.html")) {
          pauseHtmlWrite = false;
          notifyWritePaused?.();
          await writeGate;
        }
      },
      onAfterRead: (filePath) => {
        if (watchConcurrentRead && filePath.endsWith("/answer.html")) {
          watchConcurrentRead = false;
          notifyConcurrentRead?.();
        }
      },
    });

    const htmlOpenTurn = [
      "<h2>Answer</h2>",
      "<p>Open turn answer</p>",
      "<hr>",
      "<h2>For you</h2>",
      "<h3>Topic A</h3>",
      "<p>Body A</p>",
      "<hr>",
      "<h3>Topic B</h3>",
      "<p>Body B</p>",
      "<hr>",
      "<h2>Running</h2>",
      "<p>Worker 1</p>",
    ].join("\n");
    h.files.set(h.htmlPath, { content: htmlOpenTurn, modifiedAtMs: 1000 });

    // Initial read captures an OPEN (finalized = 0) row.
    const initial = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(initial.kind, "html");
    assert.equal(initial.historyCount, 1);

    // Pause markDone while it holds withHistoryLock at files.write(answer.html).
    pauseHtmlWrite = true;
    const markDonePromise = h.rpc.markDone({ threadId, heading: "Topic A" });
    await writePaused;

    // Trigger a concurrent thread.idle that reads the pre-Done HTML and queues behind withHistoryLock.
    watchConcurrentRead = true;
    const firstPublish = h.emitIdle();
    const secondPublish = h.nextPublish();
    await concurrentReadDone;

    // Release markDone's write and wait for BOTH markDone and thread.idle (including its queued history work) to finish.
    releaseWrite!();
    await Promise.all([markDonePromise, firstPublish, secondPublish]);

    // Both thread.idle finalization completed AND baseline_hash MUST still be persisted (not cleared by the stale read).
    const row = h.db
      .prepare<[string], { baseline_hash: string | null; finalized: number }>(
        `SELECT baseline_hash, finalized FROM answer_history WHERE thread_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(threadId);
    assert.ok(row !== undefined);
    assert.equal(row.finalized, 1);
    assert.ok(row.baseline_hash !== null);

    // Reading the post-Done file and a subsequent Running-only edit must NOT create a phantom row.
    const afterDone = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(afterDone.kind, "html");
    assert.equal(afterDone.historyCount, 1);
    assert.equal(afterDone.latestHistoryId, initial.latestHistoryId);
    assert.equal(afterDone.historyVersion, initial.historyVersion);

    const postDoneRunning = afterDone.content.replace("<p>Worker 1</p>", "<p>Worker 2</p>");
    h.files.set(h.htmlPath, { content: postDoneRunning, modifiedAtMs: 2500 });
    await h.emitIdle();
    const afterRunning = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(afterRunning.kind, "html");
    assert.equal(afterRunning.historyCount, 1);
    assert.equal(afterRunning.historyVersion, initial.historyVersion);

    h.db.close();
  });
});

describe("mid-turn background capture via experimental_thread.events", () => {
  it("captures multiple same-turn Answer and For you revisions on local storage with no read RPC open", async () => {
    const threadId = "thr_bg_local";
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "answer-panel-bg-"));
    const htmlFile = path.join(tmpDir, "answer.html");
    const h = await createPluginHarness({ threadId, storageRootPath: tmpDir, localHost: true });

    try {
      const writeAt = async (content: string, sec: number) => {
        await writeFile(htmlFile, content, "utf8");
        await utimes(htmlFile, sec, sec);
      };

      const rev1 = [
        "<h2>Answer</h2>",
        "<p>Breakdown 1</p>",
        "<hr>",
        "<h2>For you</h2>",
        "<h3>Item A</h3>",
        "<hr>",
        "<h2>Running</h2>",
        "<p>Step 1</p>",
      ].join("\n");
      const rev2 = rev1.replace("<p>Breakdown 1</p>", "<p>Breakdown 2</p>");
      const rev2Running = rev2.replace("<p>Step 1</p>", "<p>Step 2</p>");
      const rev3 = rev2Running.replace("<h3>Item A</h3>", "<h3>Item A</h3>\n<h3>Item B</h3>");

      h.emitActive();

      // First event populates location/localStamp cache and captures rev1 without any rpc.read call.
      await writeAt(rev1, 1_700_000_001);
      await h.emitThreadEvents();

      // Subsequent same-turn writes hit the fast fs.stat path immediately with no rpc.read call.
      await writeAt(rev2, 1_700_000_002);
      await h.emitThreadEvents();

      // Running-only edit updates rev2 in place rather than adding a new entry.
      await writeAt(rev2Running, 1_700_000_003);
      await h.emitThreadEvents();

      // For you edit adds a third revision in the same turn.
      await writeAt(rev3, 1_700_000_004);
      await h.emitThreadEvents();

      await h.emitIdle();

      const historyList = await h.rpc.history({ threadId, limit: 10 });
      assert.equal(historyList.entries.length, 3);
      assert.equal(historyList.entries[0]!.html, rev3);
      assert.equal(historyList.entries[1]!.html, rev2Running);
      assert.equal(historyList.entries[2]!.html, rev1);
    } finally {
      h.db.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("captures throttled and in-flight-skipped remote revisions via trailing timer and cancels timers on eviction", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 });
    const threadId = "thr_bg_remote";
    let readCount = 0;

    const h = await createPluginHarness({
      threadId,
      onAfterRead: (filePath) => {
        if (filePath.endsWith("/answer.html")) readCount++;
      },
    });

    const rev0 = "<h2>Answer</h2>\n<p>Remote v0</p>";
    const rev1 = "<h2>Answer</h2>\n<p>Remote v1 (written during throttle window)</p>";
    const rev2 = "<h2>Answer</h2>\n<p>Remote v2 (written at 20s)</p>";

    h.emitActive();
    h.files.set(h.htmlPath, { content: rev0, modifiedAtMs: 1000 });
    await h.emitThreadEvents();
    assert.equal((await h.rpc.history({ threadId, limit: 10 })).entries.length, 1);

    // At t=1s, agent writes rev1 and an event arrives inside the 2.5s throttle window -> schedules trailing capture.
    t.mock.timers.tick(1000);
    h.files.set(h.htmlPath, { content: rev1, modifiedAtMs: 2000 });
    await h.emitThreadEvents();
    assert.equal((await h.rpc.history({ threadId, limit: 10 })).entries.length, 1);

    // Trailing timer fires at t=2.5s and captures rev1 without any further events or rpc.read calls.
    const trailingPublish = h.nextPublish();
    t.mock.timers.tick(1500);
    await trailingPublish;
    const afterTrailing = await h.rpc.history({ threadId, limit: 10 });
    assert.equal(afterTrailing.entries.length, 2);
    assert.equal(afterTrailing.entries[0]!.html, rev1);
    assert.equal(afterTrailing.entries[1]!.html, rev0);

    // At t=20s, agent writes rev2 and emits an event; all three revisions are preserved.
    t.mock.timers.tick(17_500);
    h.files.set(h.htmlPath, { content: rev2, modifiedAtMs: 21_000 });
    await h.emitThreadEvents();
    await h.emitIdle();

    const historyList = await h.rpc.history({ threadId, limit: 10 });
    assert.equal(historyList.entries.length, 3);
    assert.equal(historyList.entries[0]!.html, rev2);
    assert.equal(historyList.entries[1]!.html, rev1);
    assert.equal(historyList.entries[2]!.html, rev0);

    // Eviction cancels a pending trailing timer so no delayed read runs after thread.deleted.
    h.emitActive();
    h.files.set(h.htmlPath, { content: rev2, modifiedAtMs: 22_000 });
    t.mock.timers.tick(3000);
    await h.emitThreadEvents();
    const readsBeforeDelete = readCount;
    t.mock.timers.tick(500);
    await h.emitThreadEvents();
    h.emitDeleted();
    t.mock.timers.tick(5000);
    assert.equal(readCount, readsBeforeDelete);

    h.db.close();

    // Event skipped while an rpc.read is in flight schedules a trailing capture that runs after the read finishes.
    const inFlightThread = "thr_bg_inflight";
    let pauseRead = true;
    let notifyReadPaused: (() => void) | null = null;
    const readPaused = new Promise<void>((resolve) => {
      notifyReadPaused = resolve;
    });
    let releaseRead: (() => void) | null = null;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });

    const h2 = await createPluginHarness({
      threadId: inFlightThread,
      onBeforeRead: async (filePath) => {
        if (pauseRead && filePath.endsWith("/answer.html")) {
          pauseRead = false;
          notifyReadPaused?.();
          await readGate;
        }
      },
    });

    const inFlightV1 = "<h2>Answer</h2>\n<p>In-flight v1</p>";
    const inFlightV2 = "<h2>Answer</h2>\n<p>In-flight v2</p>";
    h2.files.set(h2.htmlPath, { content: inFlightV1, modifiedAtMs: 1000 });

    const pendingRead = h2.rpc.read({ threadId: inFlightThread, knownVersion: null });
    await readPaused;

    // While rpc.read is in flight, an active-turn event arrives -> schedules trailing retry.
    await h2.emitThreadEvents();

    // Release rpc.read (captures v1), then agent writes v2 before the 50ms trailing retry fires.
    releaseRead!();
    await pendingRead;
    h2.files.set(h2.htmlPath, { content: inFlightV2, modifiedAtMs: 2000 });

    const retryPublish = h2.nextPublish();
    t.mock.timers.tick(50);
    await retryPublish;

    const inFlightHistory = await h2.rpc.history({ threadId: inFlightThread, limit: 10 });
    assert.equal(inFlightHistory.entries.length, 2);
    assert.equal(inFlightHistory.entries[0]!.html, inFlightV2);
    assert.equal(inFlightHistory.entries[1]!.html, inFlightV1);

    h2.db.close();
  });
});

describe("history cap at 999", () => {
  it("validates rpcContract.history.input.limit up to 999 and rejects 0 or 1000", () => {
    assert.equal(MAX_HISTORY_PER_THREAD, 999);
    assert.equal(rpcContract.history.input.safeParse({ threadId: "thr_cap", limit: 1 }).success, true);
    assert.equal(rpcContract.history.input.safeParse({ threadId: "thr_cap", limit: 100 }).success, true);
    assert.equal(rpcContract.history.input.safeParse({ threadId: "thr_cap", limit: 999 }).success, true);
    assert.equal(rpcContract.history.input.safeParse({ threadId: "thr_cap", limit: 0 }).success, false);
    assert.equal(rpcContract.history.input.safeParse({ threadId: "thr_cap", limit: 1000 }).success, false);
  });

  it("retains 999 snapshots per thread, paginates all 999, and prunes the oldest on the 1000th", () => {
    const db = createMigratedDb();
    const store = createHistoryStore(db);
    const threadId = "thr_cap";
    const otherThreadId = "thr_other";

    store.recordSnapshot(otherThreadId, "<h2>Answer</h2>\n<p>Other thread</p>", [], 500);
    store.finalize(otherThreadId);

    for (let i = 1; i <= 999; i++) {
      const id = store.recordSnapshot(threadId, `<h2>Answer</h2>\n<p>Reply ${i}</p>`, [], 1000 + i);
      assert.ok(id !== null);
      store.finalize(threadId);
    }

    assert.equal(store.getSummary(threadId).historyCount, 999);

    const fullAt999 = store.list(threadId, 999, null);
    assert.equal(fullAt999.entries.length, 999);
    assert.equal(fullAt999.hasMore, false);
    assert.equal(fullAt999.entries[0]!.html, "<h2>Answer</h2>\n<p>Reply 999</p>");
    assert.equal(fullAt999.entries[998]!.html, "<h2>Answer</h2>\n<p>Reply 1</p>");

    // Paginate through all 999 entries using beforeId and verify complete, contiguous ordering.
    const paged: HistoryEntry[] = [];
    let beforeId: number | null = null;
    while (true) {
      const page = store.list(threadId, 200, beforeId);
      paged.push(...page.entries);
      if (!page.hasMore) break;
      beforeId = page.entries[page.entries.length - 1]!.id;
    }
    assert.equal(paged.length, 999);
    assert.equal(paged[0]!.html, "<h2>Answer</h2>\n<p>Reply 999</p>");
    assert.equal(paged[998]!.html, "<h2>Answer</h2>\n<p>Reply 1</p>");

    // Inserting the 1000th snapshot caps count at 999 and prunes Reply 1.
    const id1000 = store.recordSnapshot(threadId, "<h2>Answer</h2>\n<p>Reply 1000</p>", [], 2000);
    assert.ok(id1000 !== null);
    store.finalize(threadId);

    const summaryAt1000 = store.getSummary(threadId);
    assert.equal(summaryAt1000.historyCount, 999);
    assert.equal(summaryAt1000.latestHistoryId, id1000);

    const fullAt1000 = store.list(threadId, 999, null);
    assert.equal(fullAt1000.entries.length, 999);
    assert.equal(fullAt1000.hasMore, false);
    assert.equal(fullAt1000.entries[0]!.html, "<h2>Answer</h2>\n<p>Reply 1000</p>");
    assert.equal(fullAt1000.entries[998]!.html, "<h2>Answer</h2>\n<p>Reply 2</p>");

    // Pruning is scoped to the thread hitting the cap.
    assert.equal(store.getSummary(otherThreadId).historyCount, 1);

    db.close();
  });

  it("reports historyCount 999 and serves limit=999 over RPC at the 999/1000 boundary", async () => {
    const threadId = "thr_rpc_cap";
    const h = await createPluginHarness({ threadId });
    const store = createHistoryStore(h.db);

    for (let i = 1; i <= 999; i++) {
      store.recordSnapshot(threadId, `<h2>Answer</h2>\n<p>Turn ${i}</p>`, [], 1000 + i);
      store.finalize(threadId);
    }

    h.files.set(h.htmlPath, { content: "<h2>Answer</h2>\n<p>Turn 999</p>", modifiedAtMs: 1999 });
    const at999 = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(at999.kind, "html");
    assert.equal(at999.historyCount, 999);

    const listAt999 = await h.rpc.history({ threadId, limit: 999 });
    assert.equal(listAt999.entries.length, 999);
    assert.equal(listAt999.hasMore, false);
    assert.equal(listAt999.entries[0]!.html, "<h2>Answer</h2>\n<p>Turn 999</p>");
    assert.equal(listAt999.entries[998]!.html, "<h2>Answer</h2>\n<p>Turn 1</p>");

    // Write the 1000th turn through the live plugin path and verify pruning to 999.
    h.files.set(h.htmlPath, { content: "<h2>Answer</h2>\n<p>Turn 1000</p>", modifiedAtMs: 2000 });
    h.emitActive();
    const at1000 = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(at1000.kind, "html");
    assert.equal(at1000.historyCount, 999);

    const listAt1000 = await h.rpc.history({ threadId, limit: 999 });
    assert.equal(listAt1000.entries.length, 999);
    assert.equal(listAt1000.hasMore, false);
    assert.equal(listAt1000.entries[0]!.html, "<h2>Answer</h2>\n<p>Turn 1000</p>");
    assert.equal(listAt1000.entries[998]!.html, "<h2>Answer</h2>\n<p>Turn 2</p>");

    h.db.close();
  });
});

describe("removeArtifact", () => {
  it("removes matching <li> items in place, removes section+<hr> when last, and stays scoped to <h2>Artifacts</h2>", () => {
    const withThree = [
      "<h2>Answer</h2>",
      '<p>See <a href="p1-prompt-diff.html">P1 Prompt Diff</a> for details.</p>',
      "<hr>",
      "<h2>For you</h2>",
      "<h3>Review</h3>",
      '<ul><li><a href="p1-prompt-diff.html">Same link in For you</a></li></ul>',
      "<hr>",
      "<h2>Artifacts</h2>",
      "<ul>",
      '  <li><a href="./p1-prompt-diff.html">P1 Prompt Diff</a></li>',
      '  <li><a data-href="ignored.md" href="https://example.com/r?a=1&amp;b=2">Report</a></li>',
      "  <li>Plain &mdash; fallback item</li>",
      "</ul>",
      "<hr>",
      "<h2>Running</h2>",
      "<ul><li>Job 1</li></ul>",
    ].join("\n");

    // 1. Removing by normalized href removes only the <li> inside <h2>Artifacts</h2>, leaving Answer/For you untouched.
    const afterFirst = removeArtifact(withThree, "artifact:p1-prompt-diff.html");
    assert.ok(afterFirst !== null);
    assert.ok(afterFirst.includes('<p>See <a href="p1-prompt-diff.html">P1 Prompt Diff</a> for details.</p>'));
    assert.ok(afterFirst.includes('<ul><li><a href="p1-prompt-diff.html">Same link in For you</a></li></ul>'));
    assert.ok(!afterFirst.includes('href="./p1-prompt-diff.html"'));
    assert.ok(afterFirst.includes("<h2>Artifacts</h2>"));

    // 2. HTML entity decoding + ignoring data-href.
    assert.equal(removeArtifact(afterFirst, "artifact:ignored.md"), null);
    const afterSecond = removeArtifact(afterFirst, "artifact:https://example.com/r?a=1&b=2");
    assert.ok(afterSecond !== null);
    assert.ok(!afterSecond.includes("https://example.com/r"));
    assert.ok(afterSecond.includes("Plain &mdash; fallback item"));

    // 3. Removing the last remaining item (plain-text fallback) removes <h2>Artifacts</h2> and its trailing <hr>.
    const afterThird = removeArtifact(afterSecond, "artifact:Plain — fallback item");
    assert.ok(afterThird !== null);
    assert.ok(!afterThird.includes("<h2>Artifacts</h2>"));
    assert.equal(
      afterThird,
      [
        "<h2>Answer</h2>",
        '<p>See <a href="p1-prompt-diff.html">P1 Prompt Diff</a> for details.</p>',
        "<hr>",
        "<h2>For you</h2>",
        "<h3>Review</h3>",
        '<ul><li><a href="p1-prompt-diff.html">Same link in For you</a></li></ul>',
        "<hr>",
        "<h2>Running</h2>",
        "<ul><li>Job 1</li></ul>",
      ].join("\n"),
    );

    // 4. Removing the last artifact at EOF (no Running) removes the leading <hr> too.
    const atEnd = [
      "<h2>Answer</h2>",
      "<p>Done</p>",
      "<hr>",
      "<h2>Artifacts</h2>",
      '<ul><li><a href="file:///home/ryan/code/scratch/a.md">A</a></li></ul>',
    ].join("\n");
    assert.equal(
      removeArtifact(atEnd, "artifact:/home/ryan/code/scratch/a.md"),
      "<h2>Answer</h2>\n<p>Done</p>",
    );

    // 5. Handles unclosed HTML5 <li>, comments, duplicate entries, and returns null when absent.
    const quirky = [
      "<h2>Artifacts</h2>",
      "<ul>",
      '<!-- <li><a href="commented.md">Commented</a></li> -->',
      '<li><a href="dup.md">Dup 1</a>',
      '<li><a href="./dup.md">Dup 2</a>',
      '<li><a href="keep.md">Keep</a>',
      "</ul>",
    ].join("\n");
    assert.equal(removeArtifact(quirky, "artifact:commented.md"), null);
    const afterDup = removeArtifact(quirky, "artifact:dup.md");
    assert.ok(afterDup !== null);
    assert.ok(!afterDup.includes("dup.md"));
    assert.ok(afterDup.includes('href="keep.md"'));
    assert.equal(removeArtifact("<h2>Answer</h2><p>No artifacts</p>", "artifact:a.md"), null);

    // 6. Preserves internal whitespace in hrefs and keeps ./ plain-text fallbacks distinct.
    const spacedAndPrefixed = [
      "<h2>Artifacts</h2>",
      "<ul>",
      '  <li><a href="Report  A.md">Double space</a></li>',
      '  <li><a href="Report A.md">Single space</a></li>',
      "  <li>./helper.sh &mdash; fallback text</li>",
      "</ul>",
    ].join("\n");
    const afterDoubleSpace = removeArtifact(spacedAndPrefixed, "artifact:Report  A.md");
    assert.ok(afterDoubleSpace !== null);
    assert.ok(!afterDoubleSpace.includes('href="Report  A.md"'));
    assert.ok(afterDoubleSpace.includes('href="Report A.md"'));
    const afterDotSlashText = removeArtifact(afterDoubleSpace, "artifact:./helper.sh — fallback text");
    assert.ok(afterDotSlashText !== null);
    assert.ok(!afterDotSlashText.includes("helper.sh"));
    assert.ok(afterDotSlashText.includes('href="Report A.md"'));
  });
});

describe("plugin RPC integration: dismissArtifact and baseline_hash", () => {
  it("removes artifact from HTML, persists artifact:<href> in answer-done.json, skips history capture, and handles reloads", async () => {
    const threadId = "thr_artifact_done";
    const db = new Database(":memory:");
    const files = new Map<string, { content: string; modifiedAtMs: number }>();
    const h = await createPluginHarness({ db, files, threadId });

    const htmlTurn1 = [
      "<h2>Answer</h2>",
      '<p>Summary referencing <a href="diff.html">Diff</a>.</p>',
      "<hr>",
      "<h2>Artifacts</h2>",
      "<ul>",
      '  <li><a href="./diff.html">P1 Prompt Diff</a></li>',
      '  <li><a href="/home/ryan/code/scratch/scorecard.md">Scorecard</a></li>',
      "</ul>",
      "<hr>",
      "<h2>Running</h2>",
      "<p>Worker 1</p>",
    ].join("\n");
    files.set(h.htmlPath, { content: htmlTurn1, modifiedAtMs: 1000 });

    const r1 = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(r1.kind, "html");
    assert.equal(r1.historyCount, 1);
    await h.emitIdle();
    const beforeDismiss = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(beforeDismiss.kind, "html");

    // Dismissing an artifact edits answer.html + answer-done.json without adding a history row or bumping historyVersion.
    await h.rpc.dismissArtifact({ threadId, key: "artifact:diff.html" });
    const afterFirst = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(afterFirst.kind, "html");
    assert.ok(!afterFirst.content.includes('href="./diff.html"'));
    assert.ok(afterFirst.content.includes('<a href="diff.html">Diff</a>'));
    assert.ok(afterFirst.content.includes("<h2>Artifacts</h2>"));
    assert.deepEqual(afterFirst.done, ["artifact:diff.html"]);
    assert.equal(afterFirst.historyCount, 1);
    assert.equal(afterFirst.latestHistoryId, beforeDismiss.latestHistoryId);
    assert.equal(afterFirst.historyVersion, beforeDismiss.historyVersion);

    // Dismissing the last artifact removes <h2>Artifacts</h2> + divider <hr>, still with no phantom history row.
    await h.rpc.dismissArtifact({ threadId, key: "artifact:/home/ryan/code/scratch/scorecard.md" });
    const afterLast = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(afterLast.kind, "html");
    assert.ok(!afterLast.content.includes("<h2>Artifacts</h2>"));
    assert.deepEqual(afterLast.done, ["artifact:diff.html", "artifact:/home/ryan/code/scratch/scorecard.md"]);
    assert.equal(afterLast.historyCount, 1);
    assert.equal(afterLast.historyVersion, beforeDismiss.historyVersion);

    // Subsequent Running-only update after plugin reload still creates no phantom history row.
    const h2 = await createPluginHarness({ db, files, threadId });
    files.set(h2.htmlPath, {
      content: afterLast.content.replace("<p>Worker 1</p>", "<p>Worker 2</p>"),
      modifiedAtMs: 3000,
    });
    await h2.emitIdle();
    const afterReloadRunning = await h2.rpc.read({ threadId, knownVersion: null });
    assert.equal(afterReloadRunning.kind, "html");
    assert.equal(afterReloadRunning.historyCount, 1);
    assert.equal(afterReloadRunning.historyVersion, beforeDismiss.historyVersion);

    // Next real agent write IS captured with the persisted artifact done keys.
    const htmlTurn2 = "<h2>Answer</h2>\n<p>Turn 2</p>";
    files.set(h2.htmlPath, { content: htmlTurn2, modifiedAtMs: 5000 });
    h2.emitActive();
    const r2 = await h2.rpc.read({ threadId, knownVersion: null });
    assert.equal(r2.kind, "html");
    assert.equal(r2.historyCount, 2);
    const listed = await h2.rpc.history({ threadId, limit: 10 });
    assert.deepEqual(listed.entries[0]!.done, [
      "artifact:diff.html",
      "artifact:/home/ryan/code/scratch/scorecard.md",
    ]);

    db.close();
  });

  it("handles no-op dismissal when artifact was already removed and preserves uncaptured agent updates", async () => {
    const threadId = "thr_artifact_races";
    const h = await createPluginHarness({ threadId });

    const htmlTurn1 = [
      "<h2>Answer</h2>",
      "<p>Turn 1</p>",
      "<hr>",
      "<h2>Artifacts</h2>",
      '<ul><li><a href="a.html">A</a></li></ul>',
    ].join("\n");
    h.files.set(h.htmlPath, { content: htmlTurn1, modifiedAtMs: 1000 });
    await h.rpc.read({ threadId, knownVersion: null });
    await h.emitIdle();

    // Case 1: Agent writes Turn 2 without a.html before dismissArtifact runs -> Turn 2 is still captured.
    const htmlTurn2 = "<h2>Answer</h2>\n<p>Turn 2 without A</p>";
    h.files.set(h.htmlPath, { content: htmlTurn2, modifiedAtMs: 2000 });
    await h.rpc.dismissArtifact({ threadId, key: "artifact:a.html" });
    const r2 = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(r2.kind, "html");
    assert.equal(r2.historyCount, 2);
    assert.deepEqual(r2.done, ["artifact:a.html"]);

    // Case 2: Agent writes uncaptured Turn 3 that contains b.html, then dismissArtifact runs before any read.
    await h.emitIdle();
    const htmlTurn3 = [
      "<h2>Answer</h2>",
      "<p>Turn 3</p>",
      "<hr>",
      "<h2>Artifacts</h2>",
      '<ul><li><a href="b.html">B</a></li></ul>',
    ].join("\n");
    h.files.set(h.htmlPath, { content: htmlTurn3, modifiedAtMs: 3000 });
    await h.rpc.dismissArtifact({ threadId, key: "artifact:b.html" });

    const r3 = await h.rpc.read({ threadId, knownVersion: null });
    assert.equal(r3.kind, "html");
    assert.equal(r3.historyCount, 3);
    assert.ok(!r3.content.includes("<h2>Artifacts</h2>"));

    const listed = await h.rpc.history({ threadId, limit: 10 });
    assert.equal(listed.entries[0]!.html, htmlTurn3);

    h.db.close();
  });
});
