import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { GitWorktreeRecord } from "../types/index.js";
import { sanitizeWorktreeName } from "../utils/git.js";

const WorktreeRecordSchema = z.object({
  name: z.string(),
  path: z.string(),
  branch: z.string(),
  baseSha: z.string().nullable(),
  createdAt: z.string(),
});

const WorktreesSchema = z.array(WorktreeRecordSchema);

export class WorktreeManager {
  private rootDir: string;
  private baseDir: string;
  private manifestPath: string;

  constructor(rootDir: string = process.cwd()) {
    this.rootDir = rootDir;
    this.baseDir = path.join(rootDir, ".codefixer");
    this.manifestPath = path.join(this.baseDir, "worktrees.json");
  }

  public worktreePath(name: string): string {
    const safeName = sanitizeWorktreeName(name);
    return path.join(this.baseDir, "worktrees", safeName);
  }

  public relativeWorktreePath(name: string): string {
    return path.relative(this.rootDir, this.worktreePath(name)).split(path.sep).join("/");
  }

  public resolveRecordPath(record: GitWorktreeRecord): string {
    return path.resolve(this.rootDir, record.path);
  }

  public async list(): Promise<GitWorktreeRecord[]> {
    try {
      const raw = await readFile(this.manifestPath, "utf-8");
      const parsed = WorktreesSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : [];
    } catch {
      return [];
    }
  }

  public async get(name: string): Promise<GitWorktreeRecord | undefined> {
    const records = await this.list();
    return records.find((record) => record.name === name);
  }

  public async add(record: GitWorktreeRecord): Promise<void> {
    const records = await this.list();
    const next = records.filter((existing) => existing.name !== record.name);
    next.push(record);
    await this.save(next);
  }

  public async remove(name: string): Promise<boolean> {
    const records = await this.list();
    const next = records.filter((record) => record.name !== name);
    if (next.length === records.length) return false;
    await this.save(next);
    return true;
  }

  private async save(records: GitWorktreeRecord[]): Promise<void> {
    await mkdir(this.baseDir, { recursive: true });
    await writeFile(this.manifestPath, JSON.stringify(records, null, 2), "utf-8");
  }
}
