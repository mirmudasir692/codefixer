import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertInsideProject, extractWorkspaceChanges, applyTextEdits, getServerConfigForFile, uriToFilePath, } from "../utils/index.js";
import { LspClient } from "./client.js";
export class LspManager {
    rootDir;
    clients = new Map();
    constructor(rootDir = process.cwd()) {
        this.rootDir = rootDir;
    }
    async getClientForFile(filePath) {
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
        }
        catch (err) {
            this.clients.delete(key);
            throw err;
        }
    }
    syncFileIfOpen(filePath, content) {
        const config = getServerConfigForFile(filePath);
        if (!config)
            return;
        const key = `${config.id}:${this.rootDir}`;
        const client = this.clients.get(key);
        if (client) {
            client.syncIfOpen(filePath, content);
        }
    }
    async applyWorkspaceEdit(workspaceEdit, dryRun = false) {
        const byUri = extractWorkspaceChanges(workspaceEdit);
        const changes = [];
        const modifiedPaths = [];
        let totalEdits = 0;
        for (const [uri, edits] of byUri) {
            if (edits.length === 0)
                continue;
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
    async shutdownAll() {
        const active = Array.from(this.clients.values());
        this.clients.clear();
        await Promise.allSettled(active.map((c) => c.shutdown()));
    }
}
export const lspManager = new LspManager();
