import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { getDefaultEnvironment, StdioClientTransport, } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MCP_CLIENT_NAME, MCP_CLIENT_VERSION } from "../constants/mcp.js";
import { withTimeout } from "../utils/codemode.js";
import { logger } from "../utils/logger.js";
import { isStdioServerConfig } from "./config.js";
const MAX_STDERR_LINES = 20;
export class McpConnection {
    name;
    config;
    source;
    expose;
    connectMode;
    client = null;
    transport = null;
    state = "idle";
    transportType;
    tools = [];
    lastError = null;
    stderrTail = [];
    lastUsedAt = 0;
    constructor(resolved) {
        this.name = resolved.name;
        this.config = resolved.config;
        this.source = resolved.source;
        this.expose = resolved.config.expose ?? "gateway";
        this.connectMode = this.expose === "direct" ? "eager" : (resolved.config.connect ?? "lazy");
        this.transportType = isStdioServerConfig(resolved.config) ? "stdio" : "http";
    }
    getState() {
        return this.state;
    }
    getTools() {
        return this.tools;
    }
    getLastError() {
        return this.lastError;
    }
    getLastUsedAt() {
        return this.lastUsedAt;
    }
    getInstructions() {
        return this.client?.getInstructions();
    }
    getStatus() {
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
    async connect(timeoutMs) {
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
            }
            else {
                await this.connectRemote(timeoutMs);
            }
            this.tools = await withTimeout(this.fetchFilteredTools(), timeoutMs);
            this.state = "connected";
            this.lastUsedAt = Date.now();
        }
        catch (err) {
            const baseMsg = err instanceof Error ? err.message : String(err);
            const stderrSuffix = this.stderrTail.length > 0 ? ` | stderr: ${this.stderrTail.slice(-3).join(" | ")}` : "";
            this.lastError = `${baseMsg}${stderrSuffix}`;
            this.state = "failed";
            await this.closeTransportOnly();
        }
    }
    async callTool(toolName, args, timeoutMs) {
        if (!this.client || this.state !== "connected") {
            throw new Error(`MCP server "${this.name}" is not connected (state: ${this.state}${this.lastError ? `, error: ${this.lastError}` : ""}). Try /mcp reconnect ${this.name}.`);
        }
        this.lastUsedAt = Date.now();
        const result = await withTimeout(this.client.callTool({
            name: toolName,
            arguments: args,
        }), timeoutMs);
        this.lastUsedAt = Date.now();
        return result;
    }
    async disable() {
        await this.close();
        this.state = "disabled";
        this.tools = [];
        this.lastError = null;
    }
    async close() {
        await this.closeTransportOnly();
        if (this.state === "connected" || this.state === "connecting") {
            this.state = "idle";
        }
    }
    async closeTransportOnly() {
        const client = this.client;
        const transport = this.transport;
        this.client = null;
        this.transport = null;
        if (client) {
            try {
                await client.close();
            }
            catch { }
        }
        if (transport) {
            try {
                await transport.close();
            }
            catch { }
        }
    }
    createClient() {
        return new Client({
            name: MCP_CLIENT_NAME,
            version: MCP_CLIENT_VERSION,
        });
    }
    async connectStdio(timeoutMs) {
        if (!isStdioServerConfig(this.config))
            return;
        this.transportType = "stdio";
        const transport = new StdioClientTransport({
            command: this.config.command,
            args: this.config.args,
            env: this.config.env ? { ...getDefaultEnvironment(), ...this.config.env } : undefined,
            cwd: this.config.cwd,
            stderr: "pipe",
        });
        if (transport.stderr) {
            transport.stderr.on("data", (chunk) => {
                const text = chunk.toString().trim();
                if (!text)
                    return;
                for (const line of text.split(/\r?\n/)) {
                    if (!line)
                        continue;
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
    async connectRemote(timeoutMs) {
        if (isStdioServerConfig(this.config))
            return;
        const url = new URL(this.config.url);
        const headers = this.config.headers;
        const requestInit = headers ? { headers } : undefined;
        // Try Streamable HTTP first; fall back to legacy SSE if rejected.
        const streamable = new StreamableHTTPClientTransport(url, { requestInit });
        const client = this.createClient();
        try {
            this.transportType = "http";
            this.client = client;
            this.transport = streamable;
            await withTimeout(client.connect(streamable), timeoutMs);
            return;
        }
        catch (httpErr) {
            await this.closeTransportOnly();
            const sse = new SSEClientTransport(url, { requestInit });
            const sseClient = this.createClient();
            try {
                this.transportType = "sse";
                this.client = sseClient;
                this.transport = sse;
                await withTimeout(sseClient.connect(sse), timeoutMs);
            }
            catch (sseErr) {
                await this.closeTransportOnly();
                const httpMsg = httpErr instanceof Error ? httpErr.message : String(httpErr);
                const sseMsg = sseErr instanceof Error ? sseErr.message : String(sseErr);
                throw new Error(`HTTP transport failed (${httpMsg}); SSE fallback failed (${sseMsg})`, {
                    cause: sseErr,
                });
            }
        }
    }
    async fetchFilteredTools() {
        if (!this.client)
            return [];
        const collected = [];
        let cursor;
        do {
            const page = await this.client.listTools(cursor ? { cursor } : undefined);
            for (const tool of page.tools ?? []) {
                if (!this.isToolAllowed(tool.name))
                    continue;
                const schema = tool.inputSchema && typeof tool.inputSchema === "object"
                    ? tool.inputSchema
                    : { type: "object", properties: {} };
                const annotations = tool.annotations ? tool.annotations : undefined;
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
    isToolAllowed(toolName) {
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
