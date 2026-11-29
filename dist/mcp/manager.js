import { homedir } from "node:os";
import { DEFAULT_MCP_SETTINGS } from "../constants/mcp.js";
import { confirm, confirmDestructive } from "../utils/cli.js";
import { formatToolArgs } from "../utils/format.js";
import { logger } from "../utils/logger.js";
import { loadMcpCache, searchMcpCache, updateServerMcpCache } from "./cache.js";
import { loadMcpConfig } from "./config.js";
import { McpConnection } from "./connection.js";
import { normalizeMcpCallResult } from "./result.js";
export function sanitizeMcpIdentifier(raw) {
    const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_");
    return cleaned.length > 0 ? cleaned : "tool";
}
export class McpManager {
    connections = new Map();
    inFlightConnects = new Map();
    settings = { ...DEFAULT_MCP_SETTINGS };
    cache = {};
    homeDir = homedir();
    warnings = [];
    initPromise = null;
    idleTimer = null;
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
        return this.init(options).then(() => {
            onReady?.();
        });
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
    hasConfiguredServers() {
        for (const conn of this.connections.values()) {
            if (!conn.config.disabled)
                return true;
        }
        return false;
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
    getCatalog() {
        const entries = [];
        for (const conn of this.connections.values()) {
            if (conn.config.disabled)
                continue;
            const cachedEntry = this.cache[conn.name];
            const connected = conn.getState() === "connected";
            const toolCount = connected ? conn.getTools().length : (cachedEntry?.tools.length ?? 0);
            const description = conn.config.description ?? cachedEntry?.description ?? "";
            entries.push({
                name: conn.name,
                description,
                connected,
                cached: Boolean(cachedEntry),
                toolCount,
                lastError: conn.getLastError(),
            });
        }
        return entries;
    }
    searchCache(query) {
        const allowed = new Set();
        const effectiveCache = { ...this.cache };
        for (const conn of this.connections.values()) {
            if (conn.config.disabled)
                continue;
            allowed.add(conn.name);
            if (conn.getState() === "connected") {
                effectiveCache[conn.name] = {
                    updatedAt: new Date().toISOString(),
                    description: conn.config.description ?? conn.getInstructions(),
                    tools: conn.getTools(),
                };
            }
        }
        return searchMcpCache(effectiveCache, query, allowed);
    }
    async inspectServer(serverName) {
        await this.whenReady();
        const conn = this.connections.get(serverName);
        if (!conn) {
            return {
                ok: false,
                server: serverName,
                tools: [],
                error: `Unknown MCP server "${serverName}". Call list_mcp_tools({}) to see configured servers.`,
            };
        }
        if (conn.config.disabled) {
            return {
                ok: false,
                server: serverName,
                tools: [],
                error: `MCP server "${serverName}" is disabled.`,
            };
        }
        await this.ensureConnected(conn);
        if (conn.getState() !== "connected") {
            return {
                ok: false,
                server: serverName,
                tools: [],
                error: conn.getLastError() ?? `Failed to connect to MCP server "${serverName}".`,
            };
        }
        return {
            ok: true,
            server: serverName,
            tools: conn.getTools(),
            error: null,
        };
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
                error: `Unknown MCP server "${serverName}". Call list_mcp_tools({}) to see configured servers.`,
            };
        }
        if (conn.config.disabled) {
            return {
                ok: false,
                text: "",
                content: [],
                truncated: false,
                error: `MCP server "${serverName}" is disabled.`,
            };
        }
        await this.ensureConnected(conn);
        if (conn.getState() !== "connected") {
            return {
                ok: false,
                text: "",
                content: [],
                truncated: false,
                error: conn.getLastError() ?? `MCP server "${serverName}" failed to connect.`,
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
        await this.connectAndCache(conn);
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
    async reapIdleConnections(now = Date.now()) {
        const timeout = this.settings.idleTimeoutMs;
        if (timeout <= 0)
            return [];
        const reaped = [];
        for (const conn of this.connections.values()) {
            if (conn.connectMode === "eager")
                continue;
            if (conn.getState() !== "connected")
                continue;
            if (now - conn.getLastUsedAt() >= timeout) {
                await conn.close();
                reaped.push(conn.name);
            }
        }
        return reaped;
    }
    async shutdownAll() {
        if (this.idleTimer) {
            clearInterval(this.idleTimer);
            this.idleTimer = null;
        }
        this.inFlightConnects.clear();
        const active = Array.from(this.connections.values());
        await Promise.allSettled(active.map((conn) => conn.close()));
        this.connections.clear();
    }
    async performInit(options) {
        await this.shutdownAll();
        this.homeDir = options.homeDir ?? homedir();
        const [loaded, cache] = await Promise.all([loadMcpConfig(options), loadMcpCache(this.homeDir)]);
        this.settings = loaded.settings;
        this.cache = cache;
        this.warnings = [...loaded.warnings];
        const eagerConns = [];
        for (const srv of loaded.servers) {
            const conn = new McpConnection(srv);
            this.connections.set(conn.name, conn);
            if (conn.config.disabled) {
                await conn.disable();
            }
            else if (conn.connectMode === "eager") {
                eagerConns.push(conn);
            }
        }
        if (eagerConns.length > 0) {
            await Promise.allSettled(eagerConns.map((conn) => this.connectAndCache(conn)));
        }
        if (this.settings.idleTimeoutMs > 0) {
            const checkInterval = Math.min(Math.max(this.settings.idleTimeoutMs / 2, 5_000), 60_000);
            this.idleTimer = setInterval(() => {
                void this.reapIdleConnections();
            }, checkInterval);
            this.idleTimer.unref?.();
        }
        for (const warning of this.warnings) {
            logger.warn(`[mcp] ${warning}`);
        }
    }
    async ensureConnected(conn) {
        if (conn.getState() === "connected")
            return;
        const existing = this.inFlightConnects.get(conn.name);
        if (existing) {
            await existing;
            return;
        }
        const promise = this.connectAndCache(conn).finally(() => {
            if (this.inFlightConnects.get(conn.name) === promise) {
                this.inFlightConnects.delete(conn.name);
            }
        });
        this.inFlightConnects.set(conn.name, promise);
        await promise;
    }
    async connectAndCache(conn) {
        await conn.connect(this.settings.connectTimeoutMs);
        if (conn.getState() === "connected") {
            try {
                const desc = conn.config.description ?? conn.getInstructions();
                this.cache = await updateServerMcpCache(this.cache, conn.name, conn.getTools(), desc, this.homeDir);
            }
            catch { }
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
