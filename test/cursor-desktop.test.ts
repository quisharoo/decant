import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, openDb } from "../src/db.ts";
import { sync } from "../src/ingest.ts";
import type { Json } from "../src/model.ts";
import { search } from "../src/query.ts";
import { MAX_RECORD_BYTES } from "../src/sources/shared.ts";
import { cursorDesktopEvents } from "../src/watch.ts";

const rootDir = mkdtempSync(join(tmpdir(), "decant-cursor-desktop-"));
afterAll(() => rmSync(rootDir, { recursive: true, force: true }));

function stateDb(dir: string): Database {
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "state.vscdb"), { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE, value BLOB)");
  db.run("CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT UNIQUE, value BLOB)");
  return db;
}

function put(db: Database, table: "ItemTable" | "cursorDiskKV", key: string, value: Json): void {
  db.query(`INSERT OR REPLACE INTO ${table}(key, value) VALUES (?1, ?2)`).run(
    key,
    Buffer.from(JSON.stringify(value)),
  );
}

function stage(name: string) {
  const dir = join(rootDir, name);
  const userDir = join(dir, "Cursor", "User");
  const cursor = stateDb(join(userDir, "globalStorage"));
  put(cursor, "ItemTable", "cursorAuth/accessToken", "synthetic-auth-value");
  put(cursor, "ItemTable", "composer.composerHeaders", {
    allComposers: [
      {
        composerId: "c1",
        workspaceIdentifier: { id: "w1", uri: { fsPath: "/decant-fixture/app", scheme: "file" } },
      },
    ],
  });
  put(cursor, "cursorDiskKV", "composerData:c1", {
    _v: 13,
    composerId: "c1",
    name: "Fix the parser",
    createdAt: 1793527200000,
    lastUpdatedAt: 1793527260000,
    unifiedMode: "agent",
    modelConfig: { modelName: "example-model" },
    fullConversationHeadersOnly: ["z1", "b2", "a3", "gone"].map((bubbleId) => ({ bubbleId })),
  });
  put(cursor, "cursorDiskKV", "bubbleId:c1:z1", {
    type: 1,
    text: "please fix pelican",
    createdAt: "2026-11-01T10:00:00.000Z",
  });
  put(cursor, "cursorDiskKV", "bubbleId:c1:b2", {
    type: 2,
    text: "",
    thinking: { text: "look at the file" },
    createdAt: "2026-11-01T10:00:10.000Z",
    toolFormerData: {
      name: "read_file_v2",
      toolCallId: "call-1",
      status: "completed",
      params: JSON.stringify({ targetFile: "/decant-fixture/app/src/a.ts" }),
      result: JSON.stringify({ contents: "hello" }),
    },
  });
  put(cursor, "cursorDiskKV", "bubbleId:c1:a3", {
    type: 2,
    text: "Fixed.",
    createdAt: "2026-11-01T10:00:20.000Z",
  });
  put(cursor, "cursorDiskKV", "bubbleId:c1:draft", { type: 2, text: "abandoned draft" });
  put(cursor, "cursorDiskKV", "composerData:empty", { fullConversationHeadersOnly: [] });
  const config = {
    claudeDir: join(dir, "claude"),
    codexDir: join(dir, "codex"),
    cursorDesktopDir: userDir,
  };
  return { cursor, config, userDir, dbPath: join(dir, "decant.db") };
}

describe("Cursor desktop ingest", () => {
  test("archives a conversation in header order with its project, tools and file refs", () => {
    const { cursor, config, dbPath } = stage("happy");
    const db = openDb(dbPath);
    try {
      expect(sync(db, config)).toMatchObject({
        ingested: 1,
        failed: 0,
        issues: 0,
      });
      expect(
        db.query("SELECT tool, title, cwd, model, started_at, ended_at FROM session").all(),
      ).toEqual([
        {
          tool: "cursor",
          title: "Fix the parser",
          cwd: "/decant-fixture/app",
          model: "example-model",
          started_at: "2026-11-01T10:00:00.000Z",
          ended_at: "2026-11-01T10:01:00.000Z",
        },
      ]);
      expect(
        db
          .query(
            "SELECT b.type AS t, b.text FROM block b JOIN message m ON m.id = b.message_id ORDER BY m.seq, b.ordinal",
          )
          .all(),
      ).toEqual([
        { t: "text", text: "please fix pelican" },
        { t: "thinking", text: "look at the file" },
        { t: "tool_use", text: null },
        { t: "tool_result", text: null },
        { t: "text", text: "Fixed." },
      ]);
      expect(db.query("SELECT rel_path, operation FROM file_ref").all()).toEqual([
        { rel_path: "src/a.ts", operation: "read" },
      ]);
      expect(search(db, "pelican", 10)).toHaveLength(1);
      expect(search(db, "abandoned", 10)).toHaveLength(0);
    } finally {
      closeDb(db);
      cursor.close();
    }
  });

  test("a token in a chat, its title or a tool result never reaches the archive", () => {
    const { cursor, config, dbPath } = stage("redacted");
    const token = ["ghp", "_", "Q7".repeat(18)].join("");
    put(cursor, "cursorDiskKV", "composerData:c1", {
      composerId: "c1",
      name: `rotate ${token}`,
      createdAt: 1793527200000,
      lastUpdatedAt: 1793527260000,
      fullConversationHeadersOnly: ["z1", "b2"].map((bubbleId) => ({ bubbleId })),
    });
    put(cursor, "cursorDiskKV", "bubbleId:c1:z1", {
      type: 1,
      text: `my token is ${token}`,
      createdAt: "2026-11-01T10:00:00.000Z",
    });
    put(cursor, "cursorDiskKV", "bubbleId:c1:b2", {
      type: 2,
      text: "",
      createdAt: "2026-11-01T10:00:10.000Z",
      toolFormerData: {
        name: "run_terminal_command_v2",
        toolCallId: "call-1",
        status: "completed",
        params: JSON.stringify({ command: `gh auth login --with-token ${token}` }),
        result: JSON.stringify({ output: token }),
      },
    });
    const db = openDb(dbPath);
    try {
      expect(sync(db, config)).toMatchObject({ ingested: 1, failed: 0 });
      expect(db.query("SELECT title FROM session").get()).toEqual({
        title: "rotate [REDACTED:github_token]",
      });
      const tables = db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%fts%'")
        .all() as { name: string }[];
      for (const { name } of tables) {
        for (const row of db.query(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[]) {
          expect(JSON.stringify(row)).not.toContain(token);
        }
      }
      expect(search(db, token, 10)).toHaveLength(0);
    } finally {
      closeDb(db);
      cursor.close();
    }
  });

  test("skips an unchanged chat and picks up a new message while Cursor holds the database", () => {
    const { cursor, config, dbPath } = stage("append");
    const db = openDb(dbPath);
    try {
      sync(db, config);
      expect(sync(db, config)).toMatchObject({ ingested: 0, skipped: 1 });
      put(cursor, "cursorDiskKV", "bubbleId:c1:gone", { type: 2, text: "late flamingo" });
      expect(sync(db, config).ingested).toBe(1);
      expect(search(db, "flamingo", 10)).toHaveLength(1);
      expect(db.query("SELECT count(*) AS n FROM session").get()).toEqual({ n: 1 });
    } finally {
      closeDb(db);
      cursor.close();
    }
  });

  test("reads the pre-3.0 layout: inline messages and a per-workspace chat list", () => {
    const { cursor, config, userDir, dbPath } = stage("legacy");
    cursor.run("DELETE FROM ItemTable");
    cursor.run("DELETE FROM cursorDiskKV");
    put(cursor, "cursorDiskKV", "composerData:old", {
      fullConversationHeadersOnly: [{ bubbleId: "u1", type: 1 }],
      conversationMap: { u1: { type: 1, text: "inline heron" } },
    });
    const workspaceDir = join(userDir, "workspaceStorage", "w1");
    const workspace = stateDb(workspaceDir);
    writeFileSync(
      join(workspaceDir, "workspace.json"),
      JSON.stringify({ folder: "file:///decant-fixture/old%20app" }),
    );
    put(workspace, "ItemTable", "composer.composerData", { allComposers: [{ composerId: "old" }] });
    const db = openDb(dbPath);
    try {
      expect(sync(db, config)).toMatchObject({ ingested: 1, issues: 0 });
      expect(db.query("SELECT title, cwd FROM session").all()).toEqual([
        { title: "inline heron", cwd: "/decant-fixture/old app" },
      ]);
    } finally {
      closeDb(db);
      cursor.close();
      workspace.close();
    }
  });

  test("a damaged database is skipped without failing the sync", () => {
    const { cursor, config, userDir, dbPath } = stage("damaged");
    cursor.close();
    rmSync(join(userDir, "globalStorage"), { recursive: true });
    mkdirSync(join(userDir, "globalStorage"));
    writeFileSync(join(userDir, "globalStorage", "state.vscdb"), "not a database");
    const db = openDb(dbPath);
    try {
      expect(sync(db, config)).toMatchObject({ scanned: 0, failed: 0 });
    } finally {
      closeDb(db);
    }
  });

  test("a chat too large to read is reported, not dropped in silence", () => {
    const { cursor, config, dbPath } = stage("oversized");
    cursor
      .query("INSERT INTO cursorDiskKV(key, value) VALUES ('composerData:big', ?1)")
      .run(Buffer.alloc(MAX_RECORD_BYTES + 1, 0x20));
    const db = openDb(dbPath);
    try {
      expect(sync(db, config)).toMatchObject({
        ingested: 2,
        issuesByCode: { unparsed_line: 1 },
      });
    } finally {
      closeDb(db);
      cursor.close();
    }
  });

  test("a chat whose workspace cannot be read keeps its project until the next sync", () => {
    const { cursor, config, userDir, dbPath } = stage("locked");
    cursor.run("DELETE FROM ItemTable");
    const workspaceDir = join(userDir, "workspaceStorage", "w1");
    const workspace = stateDb(workspaceDir);
    writeFileSync(
      join(workspaceDir, "workspace.json"),
      JSON.stringify({ folder: "file:///decant-fixture/app" }),
    );
    put(workspace, "ItemTable", "composer.composerData", { allComposers: [{ composerId: "c1" }] });
    workspace.close();
    const workspaceDbPath = join(workspaceDir, "state.vscdb");
    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(1);
      rmSync(workspaceDbPath);
      writeFileSync(workspaceDbPath, "not a database");
      put(cursor, "cursorDiskKV", "bubbleId:c1:gone", { type: 2, text: "late flamingo" });
      expect(sync(db, config)).toMatchObject({ ingested: 0, skipped: 1 });
      expect(db.query("SELECT cwd FROM session").get()).toEqual({ cwd: "/decant-fixture/app" });

      rmSync(workspaceDbPath);
      const restored = stateDb(workspaceDir);
      put(restored, "ItemTable", "composer.composerData", { allComposers: [{ composerId: "c1" }] });
      restored.close();
      expect(sync(db, config).ingested).toBe(1);
      expect(db.query("SELECT cwd FROM session").get()).toEqual({ cwd: "/decant-fixture/app" });
      expect(search(db, "flamingo", 10)).toHaveLength(1);
    } finally {
      closeDb(db);
      cursor.close();
    }
  });
});

describe("Cursor editor format drift", () => {
  test("an unknown message type is reported once and the rest is kept", () => {
    const { cursor, config, dbPath } = stage("drift");
    put(cursor, "cursorDiskKV", "composerData:c1", {
      fullConversationHeadersOnly: ["z1", "n1", "n2"].map((bubbleId) => ({ bubbleId })),
    });
    put(cursor, "cursorDiskKV", "bubbleId:c1:n1", { type: 7, text: "new kind" });
    put(cursor, "cursorDiskKV", "bubbleId:c1:n2", { type: 7, text: "another" });
    const db = openDb(dbPath);
    try {
      expect(sync(db, config)).toMatchObject({
        ingested: 1,
        issuesByCode: { unknown_record_type: 1 },
      });
      expect(search(db, "pelican", 10)).toHaveLength(1);
    } finally {
      closeDb(db);
      cursor.close();
    }
  });
});

describe("watching the Cursor editor database", () => {
  test("only a change to chat rows asks for a sync", () => {
    const { cursor, userDir } = stage("watch");
    const accepts = cursorDesktopEvents(join(userDir, "globalStorage"));
    put(cursor, "ItemTable", "workbench.panel.state", { open: true });
    expect(accepts(null)).toBe(false);
    expect(accepts("state.vscdb-wal")).toBe(false);
    put(cursor, "cursorDiskKV", "bubbleId:c1:gone", { type: 2, text: "late flamingo" });
    expect(accepts("state.vscdb-wal")).toBe(true);
    expect(accepts(null)).toBe(false);
    cursor.close();
  });
});
