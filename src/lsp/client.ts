import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import {
  LSP_INITIALIZE_TIMEOUT_MS,
  LSP_REQUEST_TIMEOUT_MS,
  LSP_SHUTDOWN_TIMEOUT_MS,
} from "../constants/index.js";
import type {
  LspClientService,
  LspJsonRpcNotification,
  LspJsonRpcRequest,
  LspJsonRpcResponse,
  LspServerCapabilities,
  LspServerConfig,
} from "../types/index.js";
import { encodeLspMessage, filePathToUri, getLanguageId, parseLspFrames } from "../utils/index.js";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export class LspClient implements LspClientService {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private buffer: Buffer = Buffer.alloc(0);
  private pending = new Map<number, PendingRequest>();
  private openDocs = new Map<string, { version: number; content: string }>();
  private initPromise: Promise<void> | null = null;
  private serverCapabilities: LspServerCapabilities = {};
  private closed = false;

  constructor(
    private readonly config: LspServerConfig,
    private readonly rootDir: string,
  ) {}

  public get capabilities(): LspServerCapabilities {
    return this.serverCapabilities;
  }

  public get isAlive(): boolean {
    return !this.closed && this.proc !== null && this.proc.exitCode === null;
  }

  public async start(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.runInitialize();
    }
    return this.initPromise;
  }

  private async runInitialize(): Promise<void> {
    try {
      await this.initialize();
    } catch (err: unknown) {
      this.initPromise = null;
      throw err;
    }
  }

  private async initialize(): Promise<void> {
    this.closed = false;
    const proc = spawn(this.config.command, this.config.args, {
      cwd: this.rootDir,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        proc.off("spawn", onSpawn);
        if (err.code === "ENOENT") {
          reject(
            new Error(
              `Language server "${this.config.command}" not found. Install it with: ${this.config.installHint}`,
            ),
          );
        } else {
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

    proc.stdout.on("data", (chunk: Buffer) => this.handleData(chunk));
    proc.on("exit", (code) => this.handleExit(code));
    proc.on("error", (err) => this.rejectAll(err));

    const rootUri = filePathToUri(this.rootDir);
    const result = (await this.request(
      "initialize",
      {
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
      },
      LSP_INITIALIZE_TIMEOUT_MS,
    )) as { capabilities?: LspServerCapabilities } | null;

    this.serverCapabilities = result?.capabilities ?? {};
    this.notify("initialized", {});
  }

  private handleData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const { messages, remaining } = parseLspFrames(this.buffer);
    this.buffer = remaining;

    for (const raw of messages) {
      const msg = raw as LspJsonRpcResponse;
      if (typeof msg.id === "number" && !msg.method) {
        const entry = this.pending.get(msg.id);
        if (!entry) continue;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`${msg.error.message} (code ${msg.error.code})`));
        } else {
          entry.resolve(msg.result);
        }
      } else if (typeof msg.id === "number" && msg.method) {
        this.sendRaw({ jsonrpc: "2.0", id: msg.id, result: null });
      }
    }
  }

  private handleExit(code: number | null): void {
    this.closed = true;
    this.proc = null;
    this.openDocs.clear();
    this.initPromise = null;
    this.rejectAll(new Error(`Language server "${this.config.command}" exited (code ${code})`));
  }

  private rejectAll(err: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  private sendRaw(payload: unknown): void {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error(`Language server "${this.config.command}" is not running`);
    }
    this.proc.stdin.write(encodeLspMessage(payload));
  }

  public request(
    method: string,
    params: unknown,
    timeoutMs = LSP_REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    const id = this.nextId++;
    const payload: LspJsonRpcRequest = { jsonrpc: "2.0", id, method, params };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.sendRaw(payload);
      } catch (err: unknown) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public notify(method: string, params: unknown): void {
    const payload: LspJsonRpcNotification = { jsonrpc: "2.0", method, params };
    this.sendRaw(payload);
  }

  public async ensureDocumentOpen(filePath: string): Promise<string> {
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
    } else if (existing.content !== content) {
      const version = existing.version + 1;
      this.openDocs.set(uri, { version, content });
      this.notify("textDocument/didChange", {
        textDocument: { uri, version },
        contentChanges: [{ text: content }],
      });
    }

    return uri;
  }

  public syncIfOpen(filePath: string, content: string): void {
    if (!this.isAlive) return;
    const uri = filePathToUri(filePath);
    const existing = this.openDocs.get(uri);
    if (!existing || existing.content === content) return;
    const version = existing.version + 1;
    this.openDocs.set(uri, { version, content });
    this.notify("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: [{ text: content }],
    });
  }

  public async shutdown(): Promise<void> {
    if (!this.proc || this.closed) return;
    this.closed = true;
    const proc = this.proc;
    try {
      await Promise.race([
        this.request("shutdown", null, LSP_SHUTDOWN_TIMEOUT_MS),
        new Promise((resolve) => setTimeout(resolve, LSP_SHUTDOWN_TIMEOUT_MS)),
      ]);
      this.notify("exit", null);
    } catch {}
    if (proc.exitCode === null) {
      proc.kill("SIGTERM");
    }
    this.proc = null;
    this.openDocs.clear();
    this.initPromise = null;
    this.rejectAll(new Error("Language server shut down"));
  }
}
