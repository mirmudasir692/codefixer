import crypto from "node:crypto";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { Checkpoint, FileSnapshot, HistoryService, RevertResult } from "../types/index.js";
import { assertInsideProject, errorMessage, parseJsonWithSchema, runGit } from "../utils/index.js";

const FileSnapshotSchema = z.object({
  path: z.string(),
  state: z.enum(["modified", "created", "deleted"]),
  backupBlobPath: z.string().nullable(),
  timestamp: z.string(),
});

const CheckpointSchema = z.object({
  id: z.string(),
  timestamp: z.string(),
  description: z.string(),
  messageId: z.number().optional(),
  messageText: z.string().optional(),
  files: z.array(FileSnapshotSchema),
});

const CheckpointsSchema = z.array(CheckpointSchema);

export class HistoryManager implements HistoryService {
  private rootDir: string;
  private baseDir: string;
  private blobsDir: string;
  private manifestPath: string;
  private initialized = false;
  private currentMessageId: number | null = null;
  private currentMessageText: string | null = null;

  constructor(rootDir: string = process.cwd()) {
    this.rootDir = rootDir;
    this.baseDir = path.join(this.rootDir, ".codefixer", "history");
    this.blobsDir = path.join(this.baseDir, "blobs");
    this.manifestPath = path.join(this.baseDir, "checkpoints.json");
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    await mkdir(this.blobsDir, { recursive: true });
    try {
      await stat(this.manifestPath);
    } catch {
      await writeFile(this.manifestPath, JSON.stringify([]), "utf-8");
    }
    this.initialized = true;
  }

  public async getCheckpoints(): Promise<Checkpoint[]> {
    await this.init();
    try {
      const raw = await readFile(this.manifestPath, "utf-8");
      return parseJsonWithSchema(raw, CheckpointsSchema) ?? [];
    } catch {
      return [];
    }
  }

  private async saveCheckpoints(checkpoints: Checkpoint[]): Promise<void> {
    await this.init();
    await writeFile(this.manifestPath, JSON.stringify(checkpoints, null, 2), "utf-8");
  }

  public beginMessage(messageId: number, messageText?: string): void {
    this.currentMessageId = messageId;
    this.currentMessageText = messageText?.trim() || null;
  }

  public async snapshot(filePath: string, description: string): Promise<string> {
    await this.init();
    const resolved = assertInsideProject(filePath, this.rootDir);
    const relPath = path.relative(this.rootDir, resolved);

    let exists = false;
    let content = "";
    try {
      content = await readFile(resolved, "utf-8");
      exists = true;
    } catch {}

    let blobName: string | null = null;
    if (exists) {
      const hash = crypto.createHash("sha256").update(content).digest("hex");
      blobName = hash;
      const blobPath = path.join(this.blobsDir, blobName);
      try {
        await stat(blobPath);
      } catch {
        await writeFile(blobPath, content, "utf-8");
      }
    }

    const snapshot: FileSnapshot = {
      path: relPath,
      state: exists ? "modified" : "created",
      backupBlobPath: blobName,
      timestamp: new Date().toISOString(),
    };

    const checkpoints = await this.getCheckpoints();
    const checkpointId = `cp_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const newCheckpoint: Checkpoint = {
      id: checkpointId,
      timestamp: new Date().toISOString(),
      description,
      ...(this.currentMessageId !== null ? { messageId: this.currentMessageId } : {}),
      ...(this.currentMessageText !== null ? { messageText: this.currentMessageText } : {}),
      files: [snapshot],
    };

    checkpoints.push(newCheckpoint);
    await this.saveCheckpoints(checkpoints);
    return checkpointId;
  }

  public async revertLast(): Promise<RevertResult> {
    const checkpoints = await this.getCheckpoints();
    if (checkpoints.length === 0) {
      return { ok: false, filesReverted: [], error: "No checkpoints available to revert." };
    }

    const last = checkpoints[checkpoints.length - 1];
    const filesReverted: string[] = [];

    try {
      for (const snap of last.files) {
        await this.restoreSnapshot(snap);
        filesReverted.push(snap.path);
      }
    } catch (err: unknown) {
      return { ok: false, filesReverted: [], error: errorMessage(err) };
    }

    checkpoints.pop();
    await this.saveCheckpoints(checkpoints);
    return { ok: true, checkpointId: last.id, filesReverted };
  }

  public async revertToCheckpoint(checkpointId: string): Promise<RevertResult> {
    const checkpoints = await this.getCheckpoints();
    const targetIdx = checkpoints.findIndex(
      (c) => c.id === checkpointId || c.id.startsWith(checkpointId),
    );

    if (targetIdx === -1) {
      return { ok: false, filesReverted: [], error: `Checkpoint "${checkpointId}" not found.` };
    }

    const toRevert = checkpoints.slice(targetIdx).reverse();
    const filesRevertedSet = new Set<string>();

    try {
      for (const cp of toRevert) {
        for (const snap of cp.files) {
          await this.restoreSnapshot(snap);
          filesRevertedSet.add(snap.path);
        }
      }
    } catch (err: unknown) {
      return { ok: false, filesReverted: [], error: errorMessage(err) };
    }

    const remaining = checkpoints.slice(0, targetIdx);
    await this.saveCheckpoints(remaining);
    return { ok: true, checkpointId, filesReverted: Array.from(filesRevertedSet) };
  }

  public async revertToMessage(messageId: number): Promise<RevertResult> {
    const checkpoints = await this.getCheckpoints();
    const targetIdx = checkpoints.findIndex(
      (c) => c.messageId !== undefined && c.messageId >= messageId,
    );

    if (targetIdx === -1) {
      return {
        ok: false,
        messageId,
        filesReverted: [],
        error: `No changes recorded for message ${messageId} or later.`,
      };
    }

    const toRevert = checkpoints.slice(targetIdx).reverse();
    const filesRevertedSet = new Set<string>();

    try {
      for (const cp of toRevert) {
        for (const snap of cp.files) {
          await this.restoreSnapshot(snap);
          filesRevertedSet.add(snap.path);
        }
      }
    } catch (err: unknown) {
      return { ok: false, filesReverted: [], error: errorMessage(err) };
    }

    await this.saveCheckpoints(checkpoints.slice(0, targetIdx));
    return {
      ok: true,
      checkpointId: checkpoints[targetIdx].id,
      messageId,
      filesReverted: Array.from(filesRevertedSet),
    };
  }

  public async revertFile(filePath: string): Promise<RevertResult> {
    const resolved = assertInsideProject(filePath, this.rootDir);
    const relPath = path.relative(this.rootDir, resolved);
    const checkpoints = await this.getCheckpoints();

    for (let i = checkpoints.length - 1; i >= 0; i--) {
      const checkpoint = checkpoints[i];
      const snapIdx = checkpoint.files.findIndex((f) => f.path === relPath);
      if (snapIdx !== -1) {
        try {
          await this.restoreSnapshot(checkpoint.files[snapIdx]);
        } catch (err: unknown) {
          return { ok: false, filesReverted: [], error: errorMessage(err) };
        }
        // Consume the restored snapshot so a second /revert file walks back
        // to the previous version instead of reporting success with no change.
        checkpoint.files.splice(snapIdx, 1);
        if (checkpoint.files.length === 0) checkpoints.splice(i, 1);
        await this.saveCheckpoints(checkpoints);
        return { ok: true, checkpointId: checkpoint.id, filesReverted: [relPath] };
      }
    }

    return { ok: false, filesReverted: [], error: `No previous version recorded for ${relPath}.` };
  }

  private async restoreSnapshot(snap: FileSnapshot): Promise<void> {
    // The manifest is user-editable, so never trust a stored path or blob name.
    const resolved = assertInsideProject(snap.path, this.rootDir);

    if (snap.state === "created") {
      try {
        await unlink(resolved);
      } catch {}
    } else if (snap.backupBlobPath) {
      if (!/^[a-f0-9]{64}$/.test(snap.backupBlobPath)) {
        throw new Error(`Invalid checkpoint blob name: ${snap.backupBlobPath}`);
      }
      const blobPath = path.join(this.blobsDir, snap.backupBlobPath);
      const original = await readFile(blobPath, "utf-8");
      await mkdir(path.dirname(resolved), { recursive: true });
      await writeFile(resolved, original, "utf-8");
    }
  }

  public async listCheckpoints(limit = 10): Promise<Checkpoint[]> {
    const checkpoints = await this.getCheckpoints();
    return checkpoints.slice(-limit).reverse();
  }

  public async isGitRepo(): Promise<boolean> {
    try {
      const stdout = await runGit(["rev-parse", "--is-inside-work-tree"], {
        cwd: this.rootDir,
        rootDir: this.rootDir,
      });
      return stdout.trim() === "true";
    } catch {
      return false;
    }
  }

  public async gitCommitCheckpoint(message: string, paths: string[] = []): Promise<string | null> {
    if (paths.length === 0) return null;
    if (!(await this.isGitRepo())) return null;
    try {
      await runGit(["add", "--", ...paths], { cwd: this.rootDir, rootDir: this.rootDir });
      await runGit(["commit", "-m", `codefixer checkpoint: ${message}`, "--", ...paths], {
        cwd: this.rootDir,
        rootDir: this.rootDir,
      });
      const stdout = await runGit(["rev-parse", "HEAD"], {
        cwd: this.rootDir,
        rootDir: this.rootDir,
      });
      return stdout.trim();
    } catch {
      return null;
    }
  }
}

export const historyManager = new HistoryManager();
