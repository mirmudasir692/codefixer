import crypto from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  SessionHistoryEntry,
  SessionRecord,
  SessionRole,
  SessionStoreService,
  SessionSummary,
} from "../types/index.js";

import { summarizeTurnsDeterministic } from "../utils/index.js";

const DEFAULT_MAX_HISTORY_CHARS = 8000;
const AUTO_TITLE_MAX_CHARS = 60;

interface SessionRow {
  id: string;
  title: string | null;
  cwd: string;
  model: string | null;
  created_at: string;
  updated_at: string;
}

interface SessionSummaryRow extends SessionRow {
  message_count: number;
}

interface HistoryRow {
  id: number;
  session_id: string;
  message_index: number;
  role: SessionRole;
  content: string;
  tool_rounds: number;
  created_at: string;
}

function mapSessionRow(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    title: row.title,
    cwd: row.cwd,
    model: row.model,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapHistoryRow(row: HistoryRow): SessionHistoryEntry {
  return {
    id: Number(row.id),
    sessionId: row.session_id,
    messageIndex: Number(row.message_index),
    role: row.role,
    content: row.content,
    toolRounds: Number(row.tool_rounds),
    createdAt: row.created_at,
  };
}

export class SessionStore implements SessionStoreService {
  private rootDir: string;
  private dbPath: string;
  private db: DatabaseSync | null = null;

  constructor(rootDir: string = process.cwd(), dbPath?: string) {
    this.rootDir = rootDir;
    this.dbPath = dbPath ?? path.join(this.rootDir, ".codefixer", "sessions.db");
  }

  private ensureDb(): DatabaseSync {
    if (this.db) return this.db;

    if (this.dbPath !== ":memory:") {
      mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    const db = new DatabaseSync(this.dbPath);
    if (this.dbPath !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL;");
    }
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        cwd TEXT NOT NULL,
        model TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        message_index INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
        content TEXT NOT NULL,
        tool_rounds INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_session_history_lookup
        ON session_history(session_id, message_index, id);
    `);

    this.db = db;
    return db;
  }

  public createSession(options?: {
    id?: string;
    title?: string;
    cwd?: string;
    model?: string;
  }): SessionRecord {
    const db = this.ensureDb();
    const id = options?.id ?? `ses_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const now = new Date().toISOString();
    const cwd = options?.cwd ?? this.rootDir;
    const title = options?.title?.trim() || null;
    const model = options?.model?.trim() || null;

    db.prepare(
      `INSERT INTO sessions (id, title, cwd, model, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, title, cwd, model, now, now);

    return { id, title, cwd, model, createdAt: now, updatedAt: now };
  }

  public getSession(sessionId: string): SessionRecord | null {
    const db = this.ensureDb();
    const exact = db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(sessionId) as
      SessionRow | undefined;
    if (exact) return mapSessionRow(exact);

    const byPrefix = db
      .prepare(`SELECT * FROM sessions WHERE id LIKE ? ORDER BY updated_at DESC LIMIT 2`)
      .all(`${sessionId}%`) as unknown as SessionRow[];
    if (byPrefix.length === 1) return mapSessionRow(byPrefix[0]);
    return null;
  }

  public listSessions(limit = 20): SessionSummary[] {
    const db = this.ensureDb();
    const rows = db
      .prepare(
        `SELECT s.*,
                COALESCE((SELECT COUNT(*) FROM session_history h WHERE h.session_id = s.id AND h.role = 'user'), 0) AS message_count
         FROM sessions s
         ORDER BY s.updated_at DESC
         LIMIT ?`,
      )
      .all(limit) as unknown as SessionSummaryRow[];

    return rows.map((row) => ({
      ...mapSessionRow(row),
      messageCount: Number(row.message_count),
    }));
  }

  public renameSession(sessionId: string, title: string): boolean {
    const db = this.ensureDb();
    const trimmed = title.trim();
    const now = new Date().toISOString();
    const result = db
      .prepare(`UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?`)
      .run(trimmed || null, now, sessionId);
    return Number(result.changes) > 0;
  }

  public deleteSession(sessionId: string): boolean {
    const db = this.ensureDb();
    const result = db.prepare(`DELETE FROM sessions WHERE id = ?`).run(sessionId);
    return Number(result.changes) > 0;
  }

  public appendEntry(
    sessionId: string,
    entry: {
      messageIndex: number;
      role: SessionRole;
      content: string;
      toolRounds?: number;
    },
  ): SessionHistoryEntry {
    const db = this.ensureDb();
    const now = new Date().toISOString();
    const toolRounds = entry.toolRounds ?? 0;

    const info = db
      .prepare(
        `INSERT INTO session_history (session_id, message_index, role, content, tool_rounds, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, entry.messageIndex, entry.role, entry.content, toolRounds, now);

    if (entry.role === "user") {
      const autoTitle =
        entry.content.trim().length > AUTO_TITLE_MAX_CHARS
          ? `${entry.content.trim().slice(0, AUTO_TITLE_MAX_CHARS - 1)}…`
          : entry.content.trim();
      db.prepare(
        `UPDATE sessions
         SET updated_at = ?, title = COALESCE(title, ?)
         WHERE id = ?`,
      ).run(now, autoTitle || null, sessionId);
    } else {
      db.prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(now, sessionId);
    }

    return {
      id: Number(info.lastInsertRowid),
      sessionId,
      messageIndex: entry.messageIndex,
      role: entry.role,
      content: entry.content,
      toolRounds,
      createdAt: now,
    };
  }

  public getEntries(sessionId: string): SessionHistoryEntry[] {
    const db = this.ensureDb();
    const rows = db
      .prepare(
        `SELECT * FROM session_history
         WHERE session_id = ?
         ORDER BY message_index ASC, id ASC`,
      )
      .all(sessionId) as unknown as HistoryRow[];
    return rows.map(mapHistoryRow);
  }

  public getHistoryText(sessionId: string, maxChars = DEFAULT_MAX_HISTORY_CHARS): string {
    const entries = this.getEntries(sessionId);
    if (entries.length === 0) return "";

    const lines = entries.map((entry) => {
      if (entry.role === "user") return `User: ${entry.content}`;
      if (entry.role === "assistant") {
        const suffix = entry.toolRounds > 0 ? `\n(used ${entry.toolRounds} tool round(s))` : "";
        return `Assistant: ${entry.content}${suffix}`;
      }
      return entry.content;
    });

    const combined = lines.join("\n");
    return maxChars > 0 ? combined.slice(-maxChars) : combined;
  }

  public compactEntries(
    sessionId: string,
    keepRecentMessages = 2,
  ): { compacted: boolean; removedCount: number; summaryChars: number } {
    const entries = this.getEntries(sessionId);
    const uniqueIndices = [...new Set(entries.map((e) => e.messageIndex))].sort((a, b) => a - b);
    if (uniqueIndices.length <= keepRecentMessages) {
      return { compacted: false, removedCount: 0, summaryChars: 0 };
    }

    const keepSet = new Set(uniqueIndices.slice(-keepRecentMessages));
    const olderEntries = entries.filter((e) => !keepSet.has(e.messageIndex));
    if (olderEntries.length === 0) {
      return { compacted: false, removedCount: 0, summaryChars: 0 };
    }

    const olderText = olderEntries
      .map((entry) => {
        if (entry.role === "user") return `User: ${entry.content}`;
        if (entry.role === "assistant") return `Assistant: ${entry.content}`;
        return entry.content;
      })
      .join("\n");

    const summary = summarizeTurnsDeterministic(olderText, 500);
    if (!summary) {
      return { compacted: false, removedCount: 0, summaryChars: 0 };
    }

    const db = this.ensureDb();
    const olderIds = olderEntries.map((e) => e.id);
    const placeholders = olderIds.map(() => "?").join(", ");
    const summaryIndex = Math.max(
      0,
      (uniqueIndices[uniqueIndices.length - keepRecentMessages] ?? 1) - 1,
    );
    const now = new Date().toISOString();

    db.exec("BEGIN");
    try {
      db.prepare(`DELETE FROM session_history WHERE id IN (${placeholders})`).run(...olderIds);
      db.prepare(
        `INSERT INTO session_history (session_id, message_index, role, content, tool_rounds, created_at)
         VALUES (?, ?, 'system', ?, 0, ?)`,
      ).run(sessionId, summaryIndex, summary, now);
      db.prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(now, sessionId);
      db.exec("COMMIT");
    } catch (err: unknown) {
      db.exec("ROLLBACK");
      throw err;
    }

    return {
      compacted: true,
      removedCount: olderIds.length,
      summaryChars: summary.length,
    };
  }

  public getLastMessageIndex(sessionId: string): number {
    const db = this.ensureDb();
    const row = db
      .prepare(
        `SELECT COALESCE(MAX(message_index), 0) AS max_idx
         FROM session_history
         WHERE session_id = ?`,
      )
      .get(sessionId) as { max_idx: number } | undefined;
    return Number(row?.max_idx ?? 0);
  }

  public close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}

export const sessionStore = new SessionStore();
