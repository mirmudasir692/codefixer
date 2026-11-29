import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { LSP_INITIALIZE_TIMEOUT_MS, LSP_REQUEST_TIMEOUT_MS, LSP_SHUTDOWN_TIMEOUT_MS, } from "../constants/index.js";
import { encodeLspMessage, filePathToUri, getLanguageId, parseLspFrames } from "../utils/index.js";
export class LspClient {
    config;
    rootDir;
    proc = null;
    nextId = 1;
    buffer = Buffer.alloc(0);
    pending = new Map();
    openDocs = new Map();
    initPromise = null;
    serverCapabilities = {};
    closed = false;
    constructor(config, rootDir) {
        this.config = config;
        this.rootDir = rootDir;
    }
    get capabilities() {
        return this.serverCapabilities;
    }
    get isAlive() {
        return !this.closed && this.proc !== null && this.proc.exitCode === null;
    }
    async start() {
        if (!this.initPromise) {
            this.initPromise = this.runInitialize();
        }
        return this.initPromise;
    }
    async runInitialize() {
        try {
            await this.initialize();
        }
        catch (err) {
            this.initPromise = null;
            throw err;
        }
    }
    async initialize() {
        this.closed = false;
        const proc = spawn(this.config.command, this.config.args, {
            cwd: this.rootDir,
            stdio: ["pipe", "pipe", "pipe"],
        });
        this.proc = proc;
        await new Promise((resolve, reject) => {
            const onError = (err) => {
                proc.off("spawn", onSpawn);
                if (err.code === "ENOENT") {
                    reject(new Error(`Language server "${this.config.command}" not found. Install it with: ${this.config.installHint}`));
                }
                else {
                    reject(err);
                }
            };
            const onSpawn = () => {
                proc.off("error", onError);
                resolve();
            };
            proc.once("error", onError);
            proc.once("spawn", onSpawn);
        });
        proc.stdout.on("data", (chunk) => this.handleData(chunk));
        proc.on("exit", (code) => this.handleExit(code));
        proc.on("error", (err) => this.rejectAll(err));
        const rootUri = filePathToUri(this.rootDir);
        const result = (await this.request("initialize", {
            processId: process.pid,
            rootUri,
            workspaceFolders: [{ uri: rootUri, name: this.rootDir }],
            capabilities: {
                textDocument: {
                    hover: { contentFormat: ["markdown", "plaintext"] },
                    implementation: { linkSupport: true },
                    definition: { linkSupport: true },
                    rename: { prepareSupport: true },
                    formatting: { dynamicRegistration: false },
                },
                workspace: {
                    workspaceEdit: { documentChanges: true },
                },
            },
        }, LSP_INITIALIZE_TIMEOUT_MS));
        this.serverCapabilities = result?.capabilities ?? {};
        this.notify("initialized", {});
    }
    handleData(chunk) {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        const { messages, remaining } = parseLspFrames(this.buffer);
        this.buffer = remaining;
        for (const raw of messages) {
            const msg = raw;
            if (typeof msg.id === "number" && !msg.method) {
                const entry = this.pending.get(msg.id);
                if (!entry)
                    continue;
                this.pending.delete(msg.id);
                clearTimeout(entry.timer);
                if (msg.error) {
                    entry.reject(new Error(`${msg.error.message} (code ${msg.error.code})`));
                }
                else {
                    entry.resolve(msg.result);
                }
            }
            else if (typeof msg.id === "number" && msg.method) {
                this.sendRaw({ jsonrpc: "2.0", id: msg.id, result: null });
            }
        }
    }
    handleExit(code) {
        this.closed = true;
        this.proc = null;
        this.openDocs.clear();
        this.initPromise = null;
        this.rejectAll(new Error(`Language server "${this.config.command}" exited (code ${code})`));
    }
    rejectAll(err) {
        for (const [id, entry] of this.pending) {
            clearTimeout(entry.timer);
            entry.reject(err);
            this.pending.delete(id);
        }
    }
    sendRaw(payload) {
        if (!this.proc || !this.proc.stdin.writable) {
            throw new Error(`Language server "${this.config.command}" is not running`);
        }
        this.proc.stdin.write(encodeLspMessage(payload));
    }
    request(method, params, timeoutMs = LSP_REQUEST_TIMEOUT_MS) {
        const id = this.nextId++;
        const payload = { jsonrpc: "2.0", id, method, params };
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`LSP request "${method}" timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            try {
                this.sendRaw(payload);
            }
            catch (err) {
                clearTimeout(timer);
                this.pending.delete(id);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }
    notify(method, params) {
        const payload = { jsonrpc: "2.0", method, params };
        this.sendRaw(payload);
    }
    async ensureDocumentOpen(filePath) {
        await this.start();
        const uri = filePathToUri(filePath);
        const content = await readFile(filePath, "utf-8");
        const existing = this.openDocs.get(uri);
        if (!existing) {
            const version = 1;
            this.openDocs.set(uri, { version, content });
            this.notify("textDocument/didOpen", {
                textDocument: {
                    uri,
                    languageId: getLanguageId(filePath),
                    version,
                    text: content,
                },
            });
        }
        else if (existing.content !== content) {
            const version = existing.version + 1;
            this.openDocs.set(uri, { version, content });
            this.notify("textDocument/didChange", {
                textDocument: { uri, version },
                contentChanges: [{ text: content }],
            });
        }
        return uri;
    }
    syncIfOpen(filePath, content) {
        if (!this.isAlive)
            return;
        const uri = filePathToUri(filePath);
        const existing = this.openDocs.get(uri);
        if (!existing || existing.content === content)
            return;
        const version = existing.version + 1;
        this.openDocs.set(uri, { version, content });
        this.notify("textDocument/didChange", {
            textDocument: { uri, version },
            contentChanges: [{ text: content }],
        });
    }
    async shutdown() {
        if (!this.proc || this.closed)
            return;
        this.closed = true;
        const proc = this.proc;
        try {
            await Promise.race([
                this.request("shutdown", null, LSP_SHUTDOWN_TIMEOUT_MS),
                new Promise((resolve) => setTimeout(resolve, LSP_SHUTDOWN_TIMEOUT_MS)),
            ]);
            this.notify("exit", null);
        }
        catch { }
        if (proc.exitCode === null) {
            proc.kill("SIGTERM");
        }
        this.proc = null;
        this.openDocs.clear();
        this.initPromise = null;
        this.rejectAll(new Error("Language server shut down"));
    }
}
