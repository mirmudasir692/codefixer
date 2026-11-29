import { DEFAULT_MCP_SETTINGS } from "../constants/mcp.js";
import { confirm, confirmDestructive } from "../utils/cli.js";
import { formatToolArgs } from "../utils/format.js";
import { logger } from "../utils/logger.js";
import { loadMcpConfig } from "./config.js";
import { McpConnection } from "./connection.js";
import { normalizeMcpCallResult } from "./result.js";
export function sanitizeMcpIdentifier(raw) {
    const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_");
    return cleaned.length > 0 ? cleaned : "tool";
}
export class McpManager {
    connections = new Map();
    settings = { ...DEFAULT_MCP_SETTINGS };
    warnings = [];
    initPromise = null;
    confirmFn;
    confirmDestructiveFn;
    constructor(deps = {}) {
        this.confirmFn = deps.confirm ?? confirm;
        this.confirmDestructiveFn = deps.confirmDestructive ?? confirmDestructive;
    }
    async init(options = {}) {
        const run = this.performInit(options);
        this.initPromise = run;
        try {
            await run;
        }
        finally {
            if (this.initPromise === run) {
                this.initPromise = null;
            }
        }
    }
    startBackgroundInit(options = {}, onReady) {
        const run = this.init(options).then(() => {
            onReady?.();
        });
        return run;
    }
    async whenReady() {
        if (this.initPromise) {
            await this.initPromise;
        }
    }
    getWarnings() {
        return [...this.warnings];
    }
    getSettings() {
        return { ...this.settings };
    }
    hasConnectedServers() {
        for (const conn of this.connections.values()) {
            if (conn.getState() === "connected")
                return true;
        }
        return false;
    }
    getStatuses() {
        return Array.from(this.connections.values()).map((conn) => conn.getStatus());
    }
    listTools(filter = {}) {
        const query = filter.query?.trim().toLowerCase();
        const out = [];
        for (const conn of this.connections.values()) {
            if (filter.server && conn.name !== filter.server)
                continue;
            if (conn.getState() !== "connected")
                continue;
            for (const tool of conn.getTools()) {
                if (query) {
                    const hay = `${tool.server} ${tool.name} ${tool.description}`.toLowerCase();
                    if (!hay.includes(query))
                        continue;
                }
                out.push(tool);
            }
        }
        return out;
    }
    getDirectToolEntries() {
        const entries = [];
        const usedNames = new Set();
        for (const conn of this.connections.values()) {
            if (conn.expose !== "direct" || conn.getState() !== "connected")
                continue;
            for (const tool of conn.getTools()) {
                const base = `mcp__${sanitizeMcpIdentifier(conn.name)}__${sanitizeMcpIdentifier(tool.name)}`;
                let candidate = base;
                let suffix = 2;
                while (usedNames.has(candidate)) {
                    candidate = `${base}_${suffix}`;
                    suffix += 1;
                }
                if (candidate !== base) {
                    this.warnings.push(`MCP direct tool name collision for "${conn.name}.${tool.name}"; registered as "${candidate}"`);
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
    async callTool(serverName, toolName, args = {}) {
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
        }
        catch (err) {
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
    async reconnect(serverName) {
        const conn = this.connections.get(serverName);
        if (!conn) {
            throw new Error(`Unknown MCP server: ${serverName}`);
        }
        await conn.connect(this.settings.connectTimeoutMs);
        return conn.getStatus();
    }
    async disable(serverName) {
        const conn = this.connections.get(serverName);
        if (!conn) {
            throw new Error(`Unknown MCP server: ${serverName}`);
        }
        await conn.disable();
        return conn.getStatus();
    }
    async shutdownAll() {
        const active = Array.from(this.connections.values());
        await Promise.allSettled(active.map((conn) => conn.close()));
        this.connections.clear();
    }
    async performInit(options) {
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
    async checkApproval(conn, toolName, toolInfo, args) {
        if (toolInfo?.annotations?.readOnlyHint === true) {
            return true;
        }
        if (conn.config.autoApprove?.includes(toolName)) {
            return true;
        }
        const formattedArgs = formatToolArgs(args);
        const label = `MCP ${conn.name}.${toolName}(${formattedArgs})`;
        if (toolInfo?.annotations?.destructiveHint === true) {
            return await this.confirmDestructiveFn(`Allow destructive ${label}? Type "yes-really" to proceed: `);
        }
        return await this.confirmFn(`Allow ${label}? (y/n): `);
    }
}
export const mcpManager = new McpManager();
