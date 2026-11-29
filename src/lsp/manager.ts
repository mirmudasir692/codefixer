import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  AppliedFileEdit,
  AppliedWorkspaceEdit,
  LspClientService,
  LspManagerService,
  LspWorkspaceEdit,
} from "../types/index.js";
import {
  assertInsideProject,
  extractWorkspaceChanges,
  applyTextEdits,
  getServerConfigForFile,
  uriToFilePath,
} from "../utils/index.js";
import { LspClient } from "./client.js";

export class LspManager implements LspManagerService {
  private clients = new Map<string, LspClientService>();

  constructor(private readonly rootDir: string = process.cwd()) {}

  public async getClientForFile(filePath: string): Promise<LspClientService> {
    const config = getServerConfigForFile(filePath);
    if (!config) {
      const ext = path.extname(filePath) || "(no extension)";
      throw new Error(`No language server configured for file extension "${ext}".`);
    }

    const rootDir = this.rootDir;
    const key = `${config.id}:${rootDir}`;
    let client = this.clients.get(key);

    if (!client) {
      client = new LspClient(config, rootDir);
      this.clients.set(key, client);
    }

    try {
      await client.start();
      return client;
    } catch (err: unknown) {
      this.clients.delete(key);
      throw err;
    }
  }

  public syncFileIfOpen(filePath: string, content: string): void {
    const config = getServerConfigForFile(filePath);
    if (!config) return;
    const key = `${config.id}:${this.rootDir}`;
    const client = this.clients.get(key);
    if (client) {
      client.syncIfOpen(filePath, content);
    }
  }

  public async applyWorkspaceEdit(
    workspaceEdit: LspWorkspaceEdit,
    dryRun = false,
  ): Promise<AppliedWorkspaceEdit> {
    const byUri = extractWorkspaceChanges(workspaceEdit);
    const changes: AppliedFileEdit[] = [];
    const modifiedPaths: string[] = [];
    let totalEdits = 0;

    for (const [uri, edits] of byUri) {
      if (edits.length === 0) continue;
      const absPath = uriToFilePath(uri);
      const relPath = path.relative(this.rootDir, absPath) || absPath;
      assertInsideProject(relPath, this.rootDir);

      if (!dryRun) {
        const original = await readFile(absPath, "utf-8");
        const updated = applyTextEdits(original, edits);
        if (updated !== original) {
          await writeFile(absPath, updated, "utf-8");
          this.syncFileIfOpen(absPath, updated);
        }
      }

      changes.push({ file: relPath, edits: edits.length });
      modifiedPaths.push(relPath);
      totalEdits += edits.length;
    }

    return {
      filesChanged: changes.length,
      editsCount: totalEdits,
      changes,
      modifiedPaths,
    };
  }

  public async shutdownAll(): Promise<void> {
    const active = Array.from(this.clients.values());
    this.clients.clear();
    await Promise.allSettled(active.map((c) => c.shutdown()));
  }
}

export const lspManager = new LspManager();
