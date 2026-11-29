import crypto from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
const DEFAULT_MAX_HISTORY_CHARS = 8000;
const AUTO_TITLE_MAX_CHARS = 60;
function mapSessionRow(row) {
    return {
        id: row.id,
        title: row.title,
        cwd: row.cwd,
        model: row.model,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}
function mapHistoryRow(row) {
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
export class SessionStore {
    rootDir;
    dbPath;
    db = null;
    constructor(rootDir = process.cwd(), dbPath) {
        this.rootDir = rootDir;
        this.dbPath = dbPath ?? path.join(this.rootDir, ".codefixer", "sessions.db");
    }
    ensureDb() {
        if (this.db)
            return this.db;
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
    createSession(options) {
        const db = this.ensureDb();
        const id = options?.id ?? `ses_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
        const now = new Date().toISOString();
        const cwd = options?.cwd ?? this.rootDir;
        const title = options?.title?.trim() || null;
        const model = options?.model?.trim() || null;
        db.prepare(`INSERT INTO sessions (id, title, cwd, model, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`).run(id, title, cwd, model, now, now);
        return { id, title, cwd, model, createdAt: now, updatedAt: now };
    }
    getSession(sessionId) {
        const db = this.ensureDb();
        const exact = db
            .prepare(`SELECT * FROM sessions WHERE id = ?`)
            .get(sessionId);
        if (exact)
            return mapSessionRow(exact);
        const byPrefix = db
            .prepare(`SELECT * FROM sessions WHERE id LIKE ? ORDER BY updated_at DESC LIMIT 2`)
            .all(`${sessionId}%`);
        if (byPrefix.length === 1)
            return mapSessionRow(byPrefix[0]);
        return null;
    }
    listSessions(limit = 20) {
        const db = this.ensureDb();
        const rows = db
            .prepare(`SELECT s.*,
                COALESCE((SELECT COUNT(*) FROM session_history h WHERE h.session_id = s.id AND h.role = 'user'), 0) AS message_count
         FROM sessions s
         ORDER BY s.updated_at DESC
         LIMIT ?`)
            .all(limit);
        return rows.map((row) => ({
            ...mapSessionRow(row),
            messageCount: Number(row.message_count),
        }));
    }
    renameSession(sessionId, title) {
        const db = this.ensureDb();
        const trimmed = title.trim();
        const now = new Date().toISOString();
        const result = db
            .prepare(`UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?`)
            .run(trimmed || null, now, sessionId);
        return Number(result.changes) > 0;
    }
    deleteSession(sessionId) {
        const db = this.ensureDb();
        const result = db.prepare(`DELETE FROM sessions WHERE id = ?`).run(sessionId);
        return Number(result.changes) > 0;
    }
    appendEntry(sessionId, entry) {
        const db = this.ensureDb();
        const now = new Date().toISOString();
        const toolRounds = entry.toolRounds ?? 0;
        const info = db
            .prepare(`INSERT INTO session_history (session_id, message_index, role, content, tool_rounds, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`)
            .run(sessionId, entry.messageIndex, entry.role, entry.content, toolRounds, now);
        if (entry.role === "user") {
            const autoTitle = entry.content.trim().length > AUTO_TITLE_MAX_CHARS
                ? `${entry.content.trim().slice(0, AUTO_TITLE_MAX_CHARS - 1)}…`
                : entry.content.trim();
            db.prepare(`UPDATE sessions
         SET updated_at = ?, title = COALESCE(title, ?)
         WHERE id = ?`).run(now, autoTitle || null, sessionId);
        }
        else {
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
    getEntries(sessionId) {
        const db = this.ensureDb();
        const rows = db
            .prepare(`SELECT * FROM session_history
         WHERE session_id = ?
         ORDER BY message_index ASC, id ASC`)
            .all(sessionId);
        return rows.map(mapHistoryRow);
    }
    getHistoryText(sessionId, maxChars = DEFAULT_MAX_HISTORY_CHARS) {
        const entries = this.getEntries(sessionId);
        if (entries.length === 0)
            return "";
        const lines = entries.map((entry) => {
            if (entry.role === "user")
                return `User: ${entry.content}`;
            if (entry.role === "assistant") {
                const suffix = entry.toolRounds > 0 ? `\n(used ${entry.toolRounds} tool round(s))` : "";
                return `Assistant: ${entry.content}${suffix}`;
            }
            return entry.content;
        });
        const combined = lines.join("\n");
        return maxChars > 0 ? combined.slice(-maxChars) : combined;
    }
    getLastMessageIndex(sessionId) {
        const db = this.ensureDb();
        const row = db
            .prepare(`SELECT COALESCE(MAX(message_index), 0) AS max_idx
         FROM session_history
         WHERE session_id = ?`)
            .get(sessionId);
        return Number(row?.max_idx ?? 0);
    }
    close() {
        if (this.db) {
            this.db.close();
            this.db = null;
        }
    }
}
export const sessionStore = new SessionStore();
