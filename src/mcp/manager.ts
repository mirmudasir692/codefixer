import { DEFAULT_MCP_SETTINGS } from "../constants/mcp.js";
import type { McpServerStatus, McpSettings, McpToolInfo } from "../types/mcp.js";
import { confirm, confirmDestructive } from "../utils/cli.js";
import { formatToolArgs } from "../utils/format.js";
import { logger } from "../utils/logger.js";
import { loadMcpConfig, type LoadMcpConfigOptions } from "./config.js";
import { McpConnection } from "./connection.js";
import { normalizeMcpCallResult, type NormalizedMcpResult } from "./result.js";

export interface DirectMcpToolEntry {
  registeredName: string;
  server: string;
  tool: McpToolInfo;
}

export interface McpManagerDeps {
  confirm?: (question: string) => Promise<boolean>;
  confirmDestructive?: (question: string) => Promise<boolean>;
}

export function sanitizeMcpIdentifier(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_");
  return cleaned.length > 0 ? cleaned : "tool";
}

export class McpManager {
  private connections = new Map<string, McpConnection>();
  private settings: McpSettings = { ...DEFAULT_MCP_SETTINGS };
  private warnings: string[] = [];
  private initPromise: Promise<void> | null = null;
  private readonly confirmFn: (question: string) => Promise<boolean>;
  private readonly confirmDestructiveFn: (question: string) => Promise<boolean>;

  constructor(deps: McpManagerDeps = {}) {
    this.confirmFn = deps.confirm ?? confirm;
    this.confirmDestructiveFn = deps.confirmDestructive ?? confirmDestructive;
  }

  public async init(options: LoadMcpConfigOptions = {}): Promise<void> {
    const run = this.performInit(options);
    this.initPromise = run;
    try {
      await run;
    } finally {
      if (this.initPromise === run) {
        this.initPromise = null;
      }
    }
  }

  public startBackgroundInit(
    options: LoadMcpConfigOptions = {},
    onReady?: () => void,
  ): Promise<void> {
    const run = this.init(options).then(() => {
      onReady?.();
    });
    return run;
  }

  public async whenReady(): Promise<void> {
    if (this.initPromise) {
      await this.initPromise;
    }
  }

  public getWarnings(): string[] {
    return [...this.warnings];
  }

  public getSettings(): McpSettings {
    return { ...this.settings };
  }

  public hasConnectedServers(): boolean {
    for (const conn of this.connections.values()) {
      if (conn.getState() === "connected") return true;
    }
    return false;
  }

  public getStatuses(): McpServerStatus[] {
    return Array.from(this.connections.values()).map((conn) => conn.getStatus());
  }

  public listTools(filter: { server?: string; query?: string } = {}): McpToolInfo[] {
    const query = filter.query?.trim().toLowerCase();
    const out: McpToolInfo[] = [];

    for (const conn of this.connections.values()) {
      if (filter.server && conn.name !== filter.server) continue;
      if (conn.getState() !== "connected") continue;

      for (const tool of conn.getTools()) {
        if (query) {
          const hay = `${tool.server} ${tool.name} ${tool.description}`.toLowerCase();
          if (!hay.includes(query)) continue;
        }
        out.push(tool);
      }
    }
    return out;
  }

  public getDirectToolEntries(): DirectMcpToolEntry[] {
    const entries: DirectMcpToolEntry[] = [];
    const usedNames = new Set<string>();

    for (const conn of this.connections.values()) {
      if (conn.expose !== "direct" || conn.getState() !== "connected") continue;

      for (const tool of conn.getTools()) {
        const base = `mcp__${sanitizeMcpIdentifier(conn.name)}__${sanitizeMcpIdentifier(tool.name)}`;
        let candidate = base;
        let suffix = 2;
        while (usedNames.has(candidate)) {
          candidate = `${base}_${suffix}`;
          suffix += 1;
        }
        if (candidate !== base) {
          this.warnings.push(
            `MCP direct tool name collision for "${conn.name}.${tool.name}"; registered as "${candidate}"`,
          );
        }
        usedNames.add(candidate);
        entries.push({
          registeredName: candidate,
          server: conn.name,
          tool,
        });
      }
    }

    return entries;
  }

  public async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown> = {},
  ): Promise<NormalizedMcpResult> {
    await this.whenReady();

    const conn = this.connections.get(serverName);
    if (!conn) {
      return {
        ok: false,
        text: "",
        content: [],
        truncated: false,
        error: `Unknown MCP server "${serverName}". Call list_mcp_tools({}) to see available servers.`,
      };
    }

    const toolInfo = conn.getTools().find((t) => t.name === toolName);
    const approved = await this.checkApproval(conn, toolName, toolInfo, args);
    if (!approved) {
      return {
        ok: false,
        text: "",
        content: [],
        truncated: false,
        error: "User denied",
      };
    }

    try {
      const raw = await conn.callTool(toolName, args, this.settings.callTimeoutMs);
      return normalizeMcpCallResult(raw, this.settings.maxOutputChars);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        text: "",
        content: [],
        truncated: false,
        error: message,
      };
    }
  }

  public async reconnect(serverName: string): Promise<McpServerStatus> {
    const conn = this.connections.get(serverName);
    if (!conn) {
      throw new Error(`Unknown MCP server: ${serverName}`);
    }
    await conn.connect(this.settings.connectTimeoutMs);
    return conn.getStatus();
  }

  public async disable(serverName: string): Promise<McpServerStatus> {
    const conn = this.connections.get(serverName);
    if (!conn) {
      throw new Error(`Unknown MCP server: ${serverName}`);
    }
    await conn.disable();
    return conn.getStatus();
  }

  public async shutdownAll(): Promise<void> {
    const active = Array.from(this.connections.values());
    await Promise.allSettled(active.map((conn) => conn.close()));
    this.connections.clear();
  }

  private async performInit(options: LoadMcpConfigOptions): Promise<void> {
    await this.shutdownAll();
    const loaded = await loadMcpConfig(options);
    this.settings = loaded.settings;
    this.warnings = [...loaded.warnings];

    const conns = loaded.servers.map((srv) => new McpConnection(srv));
    for (const conn of conns) {
      this.connections.set(conn.name, conn);
    }

    await Promise.allSettled(conns.map((conn) => conn.connect(this.settings.connectTimeoutMs)));

    for (const warning of this.warnings) {
      logger.warn(`[mcp] ${warning}`);
    }
  }

  private async checkApproval(
    conn: McpConnection,
    toolName: string,
    toolInfo: McpToolInfo | undefined,
    args: Record<string, unknown>,
  ): Promise<boolean> {
    if (toolInfo?.annotations?.readOnlyHint === true) {
      return true;
    }
    if (conn.config.autoApprove?.includes(toolName)) {
      return true;
    }

    const formattedArgs = formatToolArgs(args);
    const label = `MCP ${conn.name}.${toolName}(${formattedArgs})`;

    if (toolInfo?.annotations?.destructiveHint === true) {
      return await this.confirmDestructiveFn(
        `Allow destructive ${label}? Type "yes-really" to proceed: `,
      );
    }
    return await this.confirmFn(`Allow ${label}? (y/n): `);
  }
}

export const mcpManager = new McpManager();
