import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { resolveConfig } from "../src/config.ts";
import { isObject, type JsonObject } from "../src/json.ts";
import {
  cursorDesktopDatabasePath,
  listCursorDesktopSessions,
  loadCursorDesktopSession,
  parseCursorDesktopSession,
} from "../src/sources/cursor-desktop.ts";
import { MAX_RECORD_BYTES } from "../src/sources/shared.ts";

type Counts = Record<string, number>;

export interface CursorDesktopParity {
  database: {
    composers: number;
    composersOversized: number;
    composersUnparsable: number;
    composersWithHeaders: number;
    composersWithoutHeaders: number;
    composersWithInlineConversationOnly: number;
    composerVersions: Counts;
    keysOfComposersWithoutHeaders: Counts;
    headerRefs: number;
    headerRefsWithBubbleRow: number;
    headerRefsInlineOnly: number;
    headerRefsMissing: number;
    bubbleRows: number;
    bubbleRowsUnlisted: number;
    bubbleTypes: Counts;
  };
  decant: {
    sessionsListed: number;
    sessionsLoaded: number;
    sessionsWithProject: number;
    sessionsWithProjectPending: number;
    sessionsWithIssues: number;
    messages: number;
    messagesByRole: Counts;
    blocksByType: Counts;
    toolCalls: number;
    mcpToolCalls: number;
    issuesByCode: Counts;
    unknownRecordTypes: Counts;
  };
  checks: { name: string; ok: boolean; database: number; decant: number }[];
}

function bump(counts: Counts, key: string, by = 1): void {
  counts[key] = (counts[key] ?? 0) + by;
}

function parseObject(text: string | null): JsonObject | null {
  if (text == null) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return isObject(value as never) ? (value as JsonObject) : null;
  } catch {
    return null;
  }
}

function headerIds(composer: JsonObject): string[] {
  const headers = composer.fullConversationHeadersOnly;
  if (!Array.isArray(headers)) return [];
  return headers.flatMap((header) =>
    isObject(header) && typeof header.bubbleId === "string" ? [header.bubbleId] : [],
  );
}

function sortedCounts(counts: Counts): Counts {
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)));
}

function readDatabase(dbPath: string): CursorDesktopParity["database"] {
  const db = new Database(dbPath, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 2000");
    db.run("BEGIN");
    const out: CursorDesktopParity["database"] = {
      composers: 0,
      composersOversized: 0,
      composersUnparsable: 0,
      composersWithHeaders: 0,
      composersWithoutHeaders: 0,
      composersWithInlineConversationOnly: 0,
      composerVersions: {},
      keysOfComposersWithoutHeaders: {},
      headerRefs: 0,
      headerRefsWithBubbleRow: 0,
      headerRefsInlineOnly: 0,
      headerRefsMissing: 0,
      bubbleRows: 0,
      bubbleRowsUnlisted: 0,
      bubbleTypes: {},
    };
    const bubbleKeys = new Set<string>();
    for (const { key } of db
      .query<{ key: string }, []>(
        "SELECT key FROM cursorDiskKV WHERE key >= 'bubbleId:' AND key < 'bubbleId;'",
      )
      .iterate()) {
      bubbleKeys.add(key);
    }
    out.bubbleRows = bubbleKeys.size;
    const listed = new Set<string>();
    const composers = db.query<{ key: string; value: string | null; bytes: number }, []>(
      `SELECT key, CASE WHEN octet_length(value) <= ${MAX_RECORD_BYTES} THEN CAST(value AS TEXT) END AS value,
              octet_length(value) AS bytes
         FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'`,
    );
    for (const { key, value, bytes } of composers.iterate()) {
      out.composers += 1;
      if (bytes > MAX_RECORD_BYTES) {
        out.composersOversized += 1;
        continue;
      }
      const composer = parseObject(value);
      if (composer == null) {
        out.composersUnparsable += 1;
        continue;
      }
      bump(out.composerVersions, typeof composer._v === "number" ? String(composer._v) : "none");
      const id = key.slice("composerData:".length);
      const ids = headerIds(composer);
      if (ids.length === 0) {
        out.composersWithoutHeaders += 1;
        for (const name of Object.keys(composer)) bump(out.keysOfComposersWithoutHeaders, name);
        const inline = composer.conversation;
        if (Array.isArray(inline) && inline.length > 0) {
          out.composersWithInlineConversationOnly += 1;
        }
        continue;
      }
      out.composersWithHeaders += 1;
      for (const bubbleId of ids) {
        out.headerRefs += 1;
        const bubbleKey = `bubbleId:${id}:${bubbleId}`;
        listed.add(bubbleKey);
        if (bubbleKeys.has(bubbleKey)) out.headerRefsWithBubbleRow += 1;
        else if (isObject(composer.conversationMap) && bubbleId in composer.conversationMap) {
          out.headerRefsInlineOnly += 1;
        } else out.headerRefsMissing += 1;
      }
    }
    out.bubbleRowsUnlisted = [...bubbleKeys].filter((key) => !listed.has(key)).length;
    for (const { type } of db
      .query<{ type: string }, []>(
        `SELECT coalesce(CAST(json_extract(CAST(value AS TEXT), '$.type') AS TEXT), 'none') AS type
           FROM cursorDiskKV
          WHERE key >= 'bubbleId:' AND key < 'bubbleId;' AND octet_length(value) <= ${MAX_RECORD_BYTES}
            AND json_valid(CAST(value AS TEXT))`,
      )
      .iterate()) {
      bump(out.bubbleTypes, type);
    }
    out.composerVersions = sortedCounts(out.composerVersions);
    out.keysOfComposersWithoutHeaders = sortedCounts(out.keysOfComposersWithoutHeaders);
    out.bubbleTypes = sortedCounts(out.bubbleTypes);
    return out;
  } finally {
    db.run("COMMIT");
    db.close(false);
  }
}

function readDecant(dbPath: string): CursorDesktopParity["decant"] {
  const out: CursorDesktopParity["decant"] = {
    sessionsListed: 0,
    sessionsLoaded: 0,
    sessionsWithProject: 0,
    sessionsWithProjectPending: 0,
    sessionsWithIssues: 0,
    messages: 0,
    messagesByRole: {},
    blocksByType: {},
    toolCalls: 0,
    mcpToolCalls: 0,
    issuesByCode: {},
    unknownRecordTypes: {},
  };
  const refs = listCursorDesktopSessions(dbPath);
  out.sessionsListed = refs.length;
  for (const ref of refs) {
    if (ref.projectPath != null) out.sessionsWithProject += 1;
    if (ref.projectPathPending) out.sessionsWithProjectPending += 1;
    const loaded = loadCursorDesktopSession(ref);
    if (loaded == null) continue;
    out.sessionsLoaded += 1;
    const { session, issues } = parseCursorDesktopSession(ref.composerId, ref.projectPath, loaded);
    if (issues.length > 0) out.sessionsWithIssues += 1;
    for (const issue of issues) {
      bump(out.issuesByCode, issue.code);
      if (issue.code === "unknown_record_type") {
        const type = /bubble type \d+|<non-number>/.exec(issue.error)?.[0] ?? "other";
        bump(out.unknownRecordTypes, type);
      }
    }
    for (const message of session.messages) {
      out.messages += 1;
      bump(out.messagesByRole, message.role);
      for (const block of message.blocks) {
        bump(out.blocksByType, block.blockType);
        if (block.blockType === "tool_use") {
          out.toolCalls += 1;
          if (block.toolName?.startsWith("mcp__") === true) out.mcpToolCalls += 1;
        }
      }
    }
  }
  out.messagesByRole = sortedCounts(out.messagesByRole);
  out.blocksByType = sortedCounts(out.blocksByType);
  out.issuesByCode = sortedCounts(out.issuesByCode);
  out.unknownRecordTypes = sortedCounts(out.unknownRecordTypes);
  return out;
}

export function cursorDesktopParity(userDir: string): CursorDesktopParity {
  const dbPath = cursorDesktopDatabasePath(userDir);
  const database = readDatabase(dbPath);
  const decant = readDecant(dbPath);
  const listedCheck = database.composersWithHeaders + database.composersOversized;
  const readable = database.headerRefsWithBubbleRow + database.headerRefsInlineOnly;
  const unknown = decant.issuesByCode.unknown_record_type ?? 0;
  return {
    database,
    decant,
    checks: [
      {
        name: "chats listed",
        ok: decant.sessionsListed === listedCheck,
        database: listedCheck,
        decant: decant.sessionsListed,
      },
      {
        name: "chats loaded",
        ok: decant.sessionsLoaded === decant.sessionsListed,
        database: decant.sessionsListed,
        decant: decant.sessionsLoaded,
      },
      {
        name: "readable messages kept (unknown types aside)",
        ok:
          decant.messages <= readable &&
          (decant.messages === readable ||
            unknown > 0 ||
            (decant.issuesByCode.unparsed_line ?? 0) > 0),
        database: readable,
        decant: decant.messages,
      },
      {
        name: "older chats without a headers list",
        ok: database.composersWithInlineConversationOnly === 0,
        database: database.composersWithInlineConversationOnly,
        decant: 0,
      },
    ],
  };
}

if (import.meta.main) {
  const userDir = process.argv[2] ?? resolveConfig().cursorDesktopDir;
  if (userDir == null || !existsSync(cursorDesktopDatabasePath(userDir))) {
    console.error("No Cursor editor database found. Pass Cursor's User directory as the argument.");
    process.exit(2);
  }
  const report = cursorDesktopParity(userDir);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.checks.every((check) => check.ok) ? 0 : 1);
}
