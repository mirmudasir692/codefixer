import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONSchema7 } from "json-schema";
import { MCP_CLIENT_NAME, MCP_CLIENT_VERSION } from "../constants/mcp.js";
import type {
  McpConfigSource,
  McpConnectMode,
  McpConnectionState,
  McpExposeMode,
  McpResolvedServer,
  McpServerConfig,
  McpServerStatus,
  McpToolAnnotations,
  McpToolInfo,
  McpTransportType,
} from "../types/mcp.js";
import { withTimeout } from "../utils/codemode.js";
import { logger } from "../utils/logger.js";
import { isStdioServerConfig } from "./config.js";

const MAX_STDERR_LINES = 20;

export class McpConnection {
  public readonly name: string;
  public readonly config: McpServerConfig;
  public readonly source: McpConfigSource;
  public readonly expose: McpExposeMode;
  public readonly connectMode: McpConnectMode;

  private client: Client | null = null;
  private transport: Transport | null = null;
  private state: McpConnectionState = "idle";
  private transportType: McpTransportType;
  private tools: McpToolInfo[] = [];
  private lastError: string | null = null;
  private stderrTail: string[] = [];
  private lastUsedAt = 0;

  constructor(resolved: McpResolvedServer) {
    this.name = resolved.name;
    this.config = resolved.config;
    this.source = resolved.source;
    this.expose = resolved.config.expose ?? "gateway";
    this.connectMode = this.expose === "direct" ? "eager" : (resolved.config.connect ?? "lazy");
    this.transportType = isStdioServerConfig(resolved.config) ? "stdio" : "http";
  }

  public getState(): McpConnectionState {
    return this.state;
  }

  public getTools(): McpToolInfo[] {
    return this.tools;
  }

  public getLastError(): string | null {
    return this.lastError;
  }

  public getLastUsedAt(): number {
    return this.lastUsedAt;
  }

  public getInstructions(): string | undefined {
    return this.client?.getInstructions();
  }

  public getStatus(): McpServerStatus {
    return {
      name: this.name,
      transport: this.transportType,
      state: this.state,
      connect: this.connectMode,
      toolCount: this.tools.length,
      error: this.lastError,
      source: this.source,
      expose: this.expose,
    };
  }

  public async connect(timeoutMs: number): Promise<void> {
    if (this.config.disabled) {
      this.state = "disabled";
      this.tools = [];
      this.lastError = null;
      return;
    }

    await this.close();
    this.state = "connecting";
    this.lastError = null;
    this.stderrTail = [];
    this.tools = [];

    try {
      if (isStdioServerConfig(this.config)) {
        await this.connectStdio(timeoutMs);
      } else {
        await this.connectRemote(timeoutMs);
      }
      this.tools = await withTimeout(this.fetchFilteredTools(), timeoutMs);
      this.state = "connected";
      this.lastUsedAt = Date.now();
    } catch (err: unknown) {
      const baseMsg = err instanceof Error ? err.message : String(err);
      const stderrSuffix =
        this.stderrTail.length > 0 ? ` | stderr: ${this.stderrTail.slice(-3).join(" | ")}` : "";
      this.lastError = `${baseMsg}${stderrSuffix}`;
      this.state = "failed";
      await this.closeTransportOnly();
    }
  }

  public async callTool(
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<{
    content?: unknown[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  }> {
    if (!this.client || this.state !== "connected") {
      throw new Error(
        `MCP server "${this.name}" is not connected (state: ${this.state}${this.lastError ? `, error: ${this.lastError}` : ""}). Try /mcp reconnect ${this.name}.`,
      );
    }

    this.lastUsedAt = Date.now();
    const result = await withTimeout(
      this.client.callTool({
        name: toolName,
        arguments: args,
      }),
      timeoutMs,
    );
    this.lastUsedAt = Date.now();

    return result as {
      content?: unknown[];
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
  }

  public async disable(): Promise<void> {
    await this.close();
    this.state = "disabled";
    this.tools = [];
    this.lastError = null;
  }

  public async close(): Promise<void> {
    await this.closeTransportOnly();
    if (this.state === "connected" || this.state === "connecting") {
      this.state = "idle";
    }
  }

  private async closeTransportOnly(): Promise<void> {
    const client = this.client;
    const transport = this.transport;
    this.client = null;
    this.transport = null;

    if (client) {
      try {
        await client.close();
      } catch {}
    }
    if (transport) {
      try {
        await transport.close();
      } catch {}
    }
  }

  private createClient(): Client {
    return new Client({
      name: MCP_CLIENT_NAME,
      version: MCP_CLIENT_VERSION,
    });
  }

  private async connectStdio(timeoutMs: number): Promise<void> {
    if (!isStdioServerConfig(this.config)) return;
    this.transportType = "stdio";

    const transport = new StdioClientTransport({
      command: this.config.command,
      args: this.config.args,
      env: this.config.env ? { ...getDefaultEnvironment(), ...this.config.env } : undefined,
      cwd: this.config.cwd,
      stderr: "pipe",
    });

    if (transport.stderr) {
      transport.stderr.on("data", (chunk: Buffer | string) => {
        const text = chunk.toString().trim();
        if (!text) return;
        for (const line of text.split(/\r?\n/)) {
          if (!line) continue;
          this.stderrTail.push(line);
          if (this.stderrTail.length > MAX_STDERR_LINES) {
            this.stderrTail.shift();
          }
          if (process.env.CODEFIXER_MCP_DEBUG === "1") {
            logger.info(`[mcp:${this.name}] ${line}`);
          }
        }
      });
    }

    transport.onclose = () => {
      if (this.state === "connected") {
        this.state = "failed";
        this.lastError = "MCP server process closed unexpectedly";
      }
    };

    const client = this.createClient();
    this.client = client;
    this.transport = transport;
    await withTimeout(client.connect(transport), timeoutMs);
  }

  private async connectRemote(timeoutMs: number): Promise<void> {
    if (isStdioServerConfig(this.config)) return;
    const url = new URL(this.config.url);
    const headers = this.config.headers;
    const requestInit: RequestInit | undefined = headers ? { headers } : undefined;

    // Try Streamable HTTP first; fall back to legacy SSE if rejected.
    const streamable = new StreamableHTTPClientTransport(url, { requestInit });
    const client = this.createClient();
    try {
      this.transportType = "http";
      this.client = client;
      this.transport = streamable;
      await withTimeout(client.connect(streamable), timeoutMs);
      return;
    } catch (httpErr: unknown) {
      await this.closeTransportOnly();

      const sse = new SSEClientTransport(url, { requestInit });
      const sseClient = this.createClient();
      try {
        this.transportType = "sse";
        this.client = sseClient;
        this.transport = sse;
        await withTimeout(sseClient.connect(sse), timeoutMs);
      } catch (sseErr: unknown) {
        await this.closeTransportOnly();
        const httpMsg = httpErr instanceof Error ? httpErr.message : String(httpErr);
        const sseMsg = sseErr instanceof Error ? sseErr.message : String(sseErr);
        throw new Error(`HTTP transport failed (${httpMsg}); SSE fallback failed (${sseMsg})`, {
          cause: sseErr,
        });
      }
    }
  }

  private async fetchFilteredTools(): Promise<McpToolInfo[]> {
    if (!this.client) return [];

    const collected: McpToolInfo[] = [];
    let cursor: string | undefined;

    do {
      const page = await this.client.listTools(cursor ? { cursor } : undefined);
      for (const tool of page.tools ?? []) {
        if (!this.isToolAllowed(tool.name)) continue;

        const schema: JSONSchema7 =
          tool.inputSchema && typeof tool.inputSchema === "object"
            ? (tool.inputSchema as JSONSchema7)
            : { type: "object", properties: {} };

        const annotations = tool.annotations ? (tool.annotations as McpToolAnnotations) : undefined;

        collected.push({
          server: this.name,
          name: tool.name,
          description: tool.description ?? "",
          inputSchema: schema,
          ...(annotations ? { annotations } : {}),
        });
      }
      cursor = page.nextCursor;
    } while (cursor);

    return collected;
  }

  private isToolAllowed(toolName: string): boolean {
    const allow = this.config.allowTools;
    const deny = this.config.denyTools;
    if (allow && allow.length > 0 && !allow.includes(toolName)) {
      return false;
    }
    if (deny && deny.includes(toolName)) {
      return false;
    }
    return true;
  }
}
