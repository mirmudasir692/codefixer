export type SessionRole = "user" | "assistant" | "system";

export interface SessionRecord {
  id: string;
  title: string | null;
  cwd: string;
  model: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionHistoryEntry {
  id: number;
  sessionId: string;
  messageIndex: number;
  role: SessionRole;
  content: string;
  toolRounds: number;
  createdAt: string;
}

export interface SessionSummary extends SessionRecord {
  messageCount: number;
}

export interface SessionStoreService {
  createSession(options?: {
    id?: string;
    title?: string;
    cwd?: string;
    model?: string;
  }): SessionRecord;
  getSession(sessionId: string): SessionRecord | null;
  listSessions(limit?: number): SessionSummary[];
  renameSession(sessionId: string, title: string): boolean;
  deleteSession(sessionId: string): boolean;
  appendEntry(
    sessionId: string,
    entry: {
      messageIndex: number;
      role: SessionRole;
      content: string;
      toolRounds?: number;
    },
  ): SessionHistoryEntry;
  getEntries(sessionId: string): SessionHistoryEntry[];
  getHistoryText(sessionId: string, maxChars?: number): string;
  compactEntries(
    sessionId: string,
    keepRecentMessages?: number,
  ): { compacted: boolean; removedCount: number; summaryChars: number };
  getLastMessageIndex(sessionId: string): number;
  close(): void;
}
