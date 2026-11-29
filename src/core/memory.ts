import crypto from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { MemoryCategory, MemoryEntry, MemoryService } from "../types/index.js";

export type { MemoryCategory, MemoryEntry };

const CATEGORIES: MemoryCategory[] = ["conventions", "commands", "preferences", "facts"];

const SECTION_TITLES: Record<MemoryCategory, string> = {
  conventions: "Conventions",
  commands: "Commands",
  preferences: "Preferences",
  facts: "Facts",
};

const TITLE_TO_CATEGORY: Record<string, MemoryCategory> = {
  conventions: "conventions",
  commands: "commands",
  preferences: "preferences",
  facts: "facts",
};

const MAX_ENTRY_CHARS = 300;
const MAX_FILE_BYTES = 8192;

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9]{16,}/,
  /\bghp_[A-Za-z0-9]{20,}/,
  /\bgho_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\bBearer\s+[A-Za-z0-9._-]{20,}/,
];

function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function validateEntryText(text: string): string {
  const cleaned = text.trim().replace(/\r?\n+/g, " ");
  if (!cleaned) {
    throw new Error("Memory entry text cannot be empty.");
  }
  if (cleaned.length > MAX_ENTRY_CHARS) {
    throw new Error(`Memory entry exceeds ${MAX_ENTRY_CHARS} characters.`);
  }
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(cleaned)) {
      throw new Error("Memory entry appears to contain a secret or credential and was rejected.");
    }
  }
  return cleaned;
}

export class MemoryStore implements MemoryService {
  private rootDir: string;
  private filePath: string;

  constructor(rootDir: string = process.cwd()) {
    this.rootDir = rootDir;
    this.filePath = path.join(this.rootDir, ".codefixer", "memory.md");
  }

  public getFilePath(): string {
    return this.filePath;
  }

  private async readRaw(): Promise<string> {
    try {
      return await readFile(this.filePath, "utf-8");
    } catch {
      return "";
    }
  }

  private parse(raw: string): {
    entries: MemoryEntry[];
    extraLines: Record<MemoryCategory, string[]>;
    preamble: string[];
  } {
    const entries: MemoryEntry[] = [];
    const extraLines: Record<MemoryCategory, string[]> = {
      conventions: [],
      commands: [],
      preferences: [],
      facts: [],
    };
    const preamble: string[] = [];

    if (!raw.trim()) {
      return { entries, extraLines, preamble };
    }

    let currentCategory: MemoryCategory | null = null;
    const lines = raw.split(/\r?\n/);

    for (const line of lines) {
      const headingMatch = line.match(/^##\s+(.+?)\s*$/);
      if (headingMatch) {
        const key = headingMatch[1].toLowerCase();
        if (key in TITLE_TO_CATEGORY) {
          currentCategory = TITLE_TO_CATEGORY[key];
          continue;
        }
      }

      if (!currentCategory) {
        if (line.trim() !== "") {
          preamble.push(line);
        }
        continue;
      }

      const entryMatch = line.match(/^- \[(m_[a-zA-Z0-9]+)\]\s+(.+)$/);
      if (entryMatch) {
        entries.push({
          id: entryMatch[1],
          category: currentCategory,
          text: entryMatch[2].trim(),
        });
      } else if (line.trim() !== "") {
        extraLines[currentCategory].push(line);
      }
    }

    return { entries, extraLines, preamble };
  }

  private serialize(
    entries: MemoryEntry[],
    extraLines: Record<MemoryCategory, string[]>,
    preamble: string[],
  ): string {
    const parts: string[] = [];
    if (preamble.length > 0) {
      parts.push(...preamble, "");
    }
    for (const cat of CATEGORIES) {
      parts.push(`## ${SECTION_TITLES[cat]}`);
      for (const entry of entries) {
        if (entry.category === cat) {
          parts.push(`- [${entry.id}] ${entry.text}`);
        }
      }
      for (const extra of extraLines[cat]) {
        parts.push(extra);
      }
      parts.push("");
    }
    return parts.join("\n").trimEnd() + "\n";
  }

  private async writeSerialized(content: string): Promise<void> {
    if (Buffer.byteLength(content, "utf-8") > MAX_FILE_BYTES) {
      throw new Error(`Memory store exceeds ${MAX_FILE_BYTES} bytes limit.`);
    }
    const dir = path.dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const tmpPath = path.join(
      dir,
      `.memory.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
    );
    await writeFile(tmpPath, content, "utf-8");
    await rename(tmpPath, this.filePath);
  }

  public async list(category?: MemoryCategory): Promise<MemoryEntry[]> {
    const raw = await this.readRaw();
    const { entries } = this.parse(raw);
    return category ? entries.filter((e) => e.category === category) : entries;
  }

  public async add(category: MemoryCategory, text: string): Promise<string> {
    const cleaned = validateEntryText(text);
    const raw = await this.readRaw();
    const parsed = this.parse(raw);
    const norm = normalizeText(cleaned);

    for (const existing of parsed.entries) {
      if (normalizeText(existing.text) === norm) {
        throw new Error(`Duplicate memory entry already exists (${existing.id}).`);
      }
    }

    const id = `m_${crypto.randomBytes(2).toString("hex")}`;
    parsed.entries.push({ id, category, text: cleaned });
    const content = this.serialize(parsed.entries, parsed.extraLines, parsed.preamble);
    await this.writeSerialized(content);
    return id;
  }

  public async update(id: string, text: string): Promise<boolean> {
    const cleaned = validateEntryText(text);
    const raw = await this.readRaw();
    const parsed = this.parse(raw);
    const idx = parsed.entries.findIndex((e) => e.id === id);
    if (idx === -1) return false;

    const norm = normalizeText(cleaned);
    for (let i = 0; i < parsed.entries.length; i++) {
      if (i !== idx && normalizeText(parsed.entries[i].text) === norm) {
        throw new Error(`Duplicate memory entry already exists (${parsed.entries[i].id}).`);
      }
    }

    parsed.entries[idx] = { ...parsed.entries[idx], text: cleaned };
    const content = this.serialize(parsed.entries, parsed.extraLines, parsed.preamble);
    await this.writeSerialized(content);
    return true;
  }

  public async remove(id: string): Promise<boolean> {
    const raw = await this.readRaw();
    const parsed = this.parse(raw);
    const before = parsed.entries.length;
    parsed.entries = parsed.entries.filter((e) => e.id !== id);
    if (parsed.entries.length === before) return false;
    const content = this.serialize(parsed.entries, parsed.extraLines, parsed.preamble);
    await this.writeSerialized(content);
    return true;
  }

  public async clear(): Promise<void> {
    const content = this.serialize(
      [],
      { conventions: [], commands: [], preferences: [], facts: [] },
      [],
    );
    await this.writeSerialized(content);
  }

  public async search(query: string): Promise<MemoryEntry[]> {
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    const entries = await this.list();
    if (terms.length === 0) return entries;
    return entries.filter((e) => {
      const hay = `${e.category} ${e.text}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }

  public async render(maxChars: number): Promise<string> {
    if (maxChars <= 0) return "";
    const entries = await this.list();
    if (entries.length === 0) return "";

    const lines: string[] = [];
    let used = 0;

    for (const cat of CATEGORIES) {
      const catEntries = entries.filter((e) => e.category === cat);
      if (catEntries.length === 0) continue;

      const header = `## ${SECTION_TITLES[cat]}`;
      const blockLines: string[] = [];
      for (const entry of catEntries) {
        const line = `- ${entry.text}`;
        const needed = (blockLines.length === 0 ? header.length + 1 : 0) + line.length + 1;
        if (used + needed > maxChars) {
          break;
        }
        if (blockLines.length === 0) {
          blockLines.push(header);
          used += header.length + 1;
        }
        blockLines.push(line);
        used += line.length + 1;
      }

      if (blockLines.length > 0) {
        lines.push(...blockLines);
      }
    }

    return lines.join("\n").trim();
  }
}

export const memoryStore = new MemoryStore();
