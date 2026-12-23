import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { linkageIssues } from "../diagnostics.ts";
import { asString, get, isObject, type JsonObject } from "../json.ts";
import {
  emptyUsage,
  type Json,
  type NormalizedBlock,
  type NormalizedMessage,
  type ParsedSession,
} from "../model.ts";
import { preview } from "../tools.ts";
import { isoFromMillis } from "./opencode.ts";
import {
  block,
  countUnknown,
  MAX_RECORD_BYTES,
  parseSourceJson,
  RECORD_LIMIT_MESSAGE,
  type UnknownTypes,
  unknownTypeIssues,
} from "./shared.ts";

export const CURSOR_DESKTOP_DATABASE_NAME = "state.vscdb";

export interface CursorDesktopRef {
  dbPath: string;
  composerId: string;
  fingerprint: string;
  projectPath: string | null;
  projectPathPending: boolean;
}

export interface CursorDesktopSession {
  composer: JsonObject;
  problem: string | null;
  bubbles: { bubbleId: string; value: Json | undefined; problem: string | null }[];
}

type SizedRow = { key: string; value: string | null; oversized: number; bytes: number };

const sizedValue = `CASE WHEN octet_length(value) <= ${MAX_RECORD_BYTES} THEN CAST(value AS TEXT) END AS value,
  octet_length(value) > ${MAX_RECORD_BYTES} AS oversized, octet_length(value) AS bytes`;

export function cursorDesktopDatabasePath(userDir: string): string {
  return join(userDir, "globalStorage", CURSOR_DESKTOP_DATABASE_NAME);
}

export function cursorDesktopContentSignature(dbPath: string): string {
  try {
    return withSnapshot(
      dbPath,
      (db) =>
        db
          .query<{ signature: string }, []>(
            `SELECT count(*) || ':' || coalesce(sum(octet_length(value)), 0) || ':' ||
                  coalesce(max(rowid), 0) AS signature
             FROM cursorDiskKV
            WHERE (key >= 'composerData:' AND key < 'composerData;')
               OR (key >= 'bubbleId:' AND key < 'bubbleId;')`,
          )
          .get()?.signature ?? "",
    );
  } catch {
    return "-";
  }
}

export function cursorDesktopSourcePath(ref: CursorDesktopRef): string {
  return `${ref.dbPath}#${ref.composerId}`;
}

export function listCursorDesktopSessions(dbPath: string): CursorDesktopRef[] {
  return withSnapshot(dbPath, (db) => {
    const { paths: projects, complete } = projectPaths(db, dirname(dirname(dbPath)));
    const sizes = new Map(
      db
        .query<{ id: string; count: number; bytes: number }, []>(
          `SELECT substr(key, 10, instr(substr(key, 10), ':') - 1) AS id,
                  count(*) AS count, sum(octet_length(value)) AS bytes
             FROM cursorDiskKV WHERE key >= 'bubbleId:' AND key < 'bubbleId;' GROUP BY id`,
        )
        .all()
        .map((row) => [row.id, `${row.count}:${row.bytes}`]),
    );
    const refs: CursorDesktopRef[] = [];
    const rows = db.query<SizedRow, []>(
      `SELECT key, ${sizedValue} FROM cursorDiskKV
        WHERE key >= 'composerData:' AND key < 'composerData;' ORDER BY key`,
    );
    for (const { key, value, oversized, bytes } of rows.iterate()) {
      const composerId = key.slice("composerData:".length);
      const composer = oversized ? null : parseObject(value);
      if (!oversized && (composer == null || conversationHeaders(composer).length === 0)) {
        continue;
      }
      const projectPath =
        workspaceUriPath(get(composer?.workspaceIdentifier, "uri")) ??
        projects.get(composerId) ??
        null;
      const content = oversized ? `oversized:${bytes}` : Bun.hash(`${value}`).toString(16);
      refs.push({
        dbPath,
        composerId,
        projectPath,
        projectPathPending: projectPath == null && !complete,
        fingerprint: `desktop:${content}:${Bun.hash(`${projectPath}`).toString(16)}:${
          sizes.get(composerId) ?? "0:0"
        }`,
      });
    }
    return refs;
  });
}

export function loadCursorDesktopSession(ref: CursorDesktopRef): CursorDesktopSession | null {
  return withSnapshot(ref.dbPath, (db) => {
    const statement = db.query<SizedRow, [string]>(
      `SELECT key, ${sizedValue} FROM cursorDiskKV WHERE key = ?1`,
    );
    const composerRow = statement.get(`composerData:${ref.composerId}`);
    if (composerRow?.oversized) {
      return { composer: {}, problem: RECORD_LIMIT_MESSAGE, bubbles: [] };
    }
    const composer = parseObject(composerRow?.value ?? null);
    if (composer == null) {
      return null;
    }
    const bubbles = conversationHeaders(composer).flatMap(
      ({ bubbleId }): CursorDesktopSession["bubbles"] => {
        const row = statement.get(`bubbleId:${ref.composerId}:${bubbleId}`);
        if (row?.oversized) {
          return [{ bubbleId, value: undefined, problem: RECORD_LIMIT_MESSAGE }];
        }
        if (row?.value == null) {
          const inline = get(composer.conversationMap, bubbleId);
          return inline === undefined ? [] : [{ bubbleId, value: inline, problem: null }];
        }
        try {
          return [{ bubbleId, value: parseSourceJson(row.value) as Json, problem: null }];
        } catch {
          return [{ bubbleId, value: undefined, problem: "Cursor message is not valid JSON" }];
        }
      },
    );
    return { composer, problem: null, bubbles };
  });
}

export function parseCursorDesktopSession(
  composerId: string,
  projectPath: string | null,
  { composer, problem, bubbles }: CursorDesktopSession,
): ParsedSession {
  const issues: ParsedSession["issues"] =
    problem == null ? [] : [{ code: "unparsed_line", lineNo: null, error: problem, rawLine: null }];
  const messages: NormalizedMessage[] = [];
  const unknownTypes: UnknownTypes = new Map();
  let model: string | null = null;

  for (const [index, { bubbleId, value, problem }] of bubbles.entries()) {
    const lineNo = index + 1;
    if (!isObject(value)) {
      issues.push({
        code: "unparsed_line",
        lineNo,
        error: problem ?? "Cursor message is not a JSON object",
        rawLine: null,
      });
      continue;
    }
    if (value.type !== 1 && value.type !== 2) {
      countUnknown(
        unknownTypes,
        typeof value.type === "number" ? `bubble type ${value.type}` : "<non-number>",
        lineNo,
      );
      continue;
    }
    const role = value.type === 1 ? "user" : "assistant";
    const messageModel = modelName(get(value.modelInfo, "modelName"));
    model = messageModel ?? model;
    messages.push({
      seq: messages.length,
      sourceUuid: bubbleId,
      parentSourceUuid: null,
      role,
      model: role === "assistant" ? messageModel : null,
      stopReason: null,
      timestamp: bubbleTimestamp(value),
      usage: null,
      raw: value,
      blocks: bubbleBlocks(value, bubbleId),
    });
  }
  issues.push(...unknownTypeIssues(unknownTypes, "ignored"));

  const timestamps = messages.flatMap(({ timestamp }) => (timestamp == null ? [] : [timestamp]));
  const firstPrompt = messages
    .find(({ role }) => role === "user")
    ?.blocks.find(({ text }) => text != null && text.trim() !== "")?.text;
  const subagent = composer.subagentInfo;
  const parentId = asString(get(subagent, "parentComposerId"));
  const spawnToolUseId =
    asString(get(subagent, "toolCallId")) ??
    (composerId.startsWith("task-") ? composerId.slice("task-".length) : null);
  const session = {
    tool: "cursor" as const,
    sourceSessionId: composerId,
    projectPath,
    title:
      nonEmpty(asString(composer.name)) ??
      (firstPrompt == null ? null : preview(firstPrompt.trim(), 120)),
    cwd: projectPath,
    gitBranch: null,
    model: model ?? modelName(get(composer.modelConfig, "modelName")),
    reasoningEffort: null,
    reasoningEffortLevels: [],
    cliVersion: null,
    startedAt: timestampFrom(composer.createdAt) ?? timestamps[0] ?? null,
    endedAt: timestampFrom(composer.lastUpdatedAt) ?? timestamps.at(-1) ?? null,
    isArchived: composer.isArchived === true,
    isSubagent: parentId != null || spawnToolUseId != null,
    rootSourceSessionId: parentId,
    spawnToolUseId,
    agentId: null,
    agentType: asString(get(subagent, "subagentTypeName")),
    spawnDepth: null,
    rawMeta: {
      composerId,
      storageVersion: composer._v ?? null,
      unifiedMode: composer.unifiedMode ?? null,
      status: composer.status ?? null,
    },
    totals: emptyUsage(),
    estReasoningTokens: 0,
    reasoningSource: "none" as const,
    messages,
  };
  issues.push(...linkageIssues(session));
  return { session, issues };
}

function bubbleBlocks(bubble: JsonObject, bubbleId: string): NormalizedBlock[] {
  const blocks: NormalizedBlock[] = [];
  const thinking = asString(get(bubble.thinking, "text"));
  if (thinking != null && thinking !== "") {
    blocks.push(block(blocks.length, "thinking", { text: thinking }));
  }
  const text = asString(bubble.text);
  if (text != null && text !== "") {
    blocks.push(block(blocks.length, "text", { text }));
  }
  const call = bubble.toolFormerData;
  const name = asString(get(call, "name"));
  if (!isObject(call) || name == null || name === "") {
    return blocks;
  }
  const params = embeddedJson(call.params);
  const rawArgs = embeddedJson(call.rawArgs);
  const mcp = get(params, "tools");
  const mcpTool = Array.isArray(mcp) ? mcp[0] : undefined;
  const server = asString(get(mcpTool, "serverName"));
  const mcpName = asString(get(mcpTool, "name"));
  const toolName = server != null && mcpName != null ? `mcp__${server}__${mcpName}` : name;
  const toolUseId = nonEmpty(asString(call.toolCallId)) ?? bubbleId;
  blocks.push(
    block(blocks.length, "tool_use", {
      toolName,
      toolUseId,
      toolInput: isEmptyValue(rawArgs) ? params : rawArgs,
    }),
  );
  const status = asString(get(call.additionalData, "status")) ?? asString(call.status);
  const result = call.result;
  if (result != null || status === "error") {
    blocks.push(
      block(blocks.length, "tool_result", {
        toolName,
        toolUseId,
        toolResult:
          result == null ? null : typeof result === "string" ? result : JSON.stringify(result),
        isError: status == null ? null : status === "error",
      }),
    );
  }
  return blocks;
}

function conversationHeaders(composer: JsonObject): { bubbleId: string }[] {
  const headers = composer.fullConversationHeadersOnly;
  return Array.isArray(headers)
    ? headers.flatMap((header) => {
        const bubbleId = asString(get(header, "bubbleId"));
        return bubbleId == null ? [] : [{ bubbleId }];
      })
    : [];
}

function projectPaths(
  db: Database,
  userDir: string,
): { paths: Map<string, string>; complete: boolean } {
  const paths = new Map<string, string>();
  let complete = true;
  const workspaces = join(userDir, "workspaceStorage");
  for (const name of listDirectory(workspaces)) {
    try {
      const workspace = JSON.parse(
        readFileSync(join(workspaces, name, "workspace.json"), "utf8"),
      ) as Json;
      const path = workspaceUriPath(get(workspace, "folder"));
      if (path != null) {
        withDatabase(join(workspaces, name, CURSOR_DESKTOP_DATABASE_NAME), (workspaceDb) => {
          for (const composer of itemComposers(workspaceDb, "composer.composerData")) {
            const id = asString(get(composer, "composerId"));
            if (id != null) paths.set(id, path);
          }
        });
      }
    } catch {
      complete = false;
    }
  }
  for (const composer of itemComposers(db, "composer.composerHeaders")) {
    const id = asString(get(composer, "composerId"));
    const path = workspaceUriPath(get(get(composer, "workspaceIdentifier"), "uri"));
    if (id != null && path != null) paths.set(id, path);
  }
  return { paths, complete };
}

function itemComposers(db: Database, key: string): Json[] {
  const row = db
    .query<{ value: string | null }, [string]>(
      "SELECT CAST(value AS TEXT) AS value FROM ItemTable WHERE key = ?1",
    )
    .get(key);
  const composers = parseObject(row?.value ?? null)?.allComposers;
  return Array.isArray(composers) ? composers : [];
}

function workspaceUriPath(uri: Json | undefined): string | null {
  if (isObject(uri)) {
    return (
      nonEmpty(asString(uri.fsPath)) ??
      nonEmpty(asString(uri.path)) ??
      workspaceUriPath(uri.external)
    );
  }
  if (typeof uri !== "string") return null;
  try {
    const url = new URL(uri);
    return url.protocol === "file:" ? fileURLToPath(url) : decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
}

function withDatabase<T>(path: string, read: (db: Database) => T): T {
  const db = new Database(path, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 2000");
    return read(db);
  } finally {
    db.close(false);
  }
}

function withSnapshot<T>(path: string, read: (db: Database) => T): T {
  return withDatabase(path, (db) => {
    db.run("BEGIN");
    try {
      return read(db);
    } finally {
      db.run("COMMIT");
    }
  });
}

function listDirectory(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function parseObject(value: string | null): JsonObject | null {
  if (value == null) return null;
  try {
    const parsed = parseSourceJson(value) as Json;
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function embeddedJson(value: Json | undefined): Json | undefined {
  if (typeof value !== "string" || value === "") return value;
  try {
    return parseSourceJson(value) as Json;
  } catch {
    return value;
  }
}

function isEmptyValue(value: Json | undefined): boolean {
  return value == null || value === "" || (isObject(value) && Object.keys(value).length === 0);
}

function modelName(value: Json | undefined): string | null {
  const name = nonEmpty(asString(value));
  return name === "default" ? null : name;
}

const MIN_UNIX_MS = 1_000_000_000_000;

function bubbleTimestamp(bubble: JsonObject): string | null {
  return (
    timestampFrom(bubble.createdAt) ??
    timestampFrom(get(bubble.timingInfo, "clientRpcSendTime")) ??
    timestampFrom(get(bubble.timingInfo, "clientSettleTime")) ??
    timestampFrom(get(bubble.timingInfo, "clientEndTime"))
  );
}

function timestampFrom(value: Json | undefined): string | null {
  if (typeof value === "number") return value > MIN_UNIX_MS ? isoFromMillis(value) : null;
  if (typeof value !== "string") return null;
  const millis = Date.parse(value);
  return Number.isNaN(millis) ? null : isoFromMillis(millis);
}

function nonEmpty(value: string | null): string | null {
  return value == null || value.trim() === "" ? null : value;
}
