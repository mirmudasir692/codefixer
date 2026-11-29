import { llm } from "mirascope";
import { z } from "zod";
import { registry } from "../core/registry.js";
import { mcpManager } from "../mcp/index.js";
const registeredDirectTools = new Set();
function toJsonable(value) {
    return JSON.parse(JSON.stringify(value ?? null));
}
export const listMcpToolsTool = llm.defineTool({
    name: "list_mcp_tools",
    description: "Discover MCP servers and tools on demand. " +
        "STEP 0: list_mcp_tools({}) returns { ok, mode: 'catalog', catalog: [{ name, description, connected, cached, toolCount, lastError }] } without starting any server. " +
        "STEP 1: list_mcp_tools({ server }) connects that server and returns { ok, mode: 'server', server, tools } with full inputSchema definitions. " +
        "STEP 2: list_mcp_tools({ query }) searches cached tools without starting any server and returns { ok, mode: 'cache', results: [{ server, tool, description }] }.",
    validator: z.object({
        server: z.string().optional().describe("MCP server name to connect and inspect (STEP 1)"),
        query: z
            .string()
            .optional()
            .describe("Keyword to search cached MCP tools without connecting (STEP 2)"),
    }),
    tool: async ({ server, query }) => {
        await mcpManager.whenReady();
        if (server) {
            const inspected = await mcpManager.inspectServer(server);
            return toJsonable({
                ok: inspected.ok,
                mode: "server",
                server: inspected.server,
                tools: inspected.tools.map((t) => ({
                    server: t.server,
                    name: t.name,
                    description: t.description,
                    inputSchema: t.inputSchema,
                    ...(t.annotations ? { annotations: t.annotations } : {}),
                })),
                error: inspected.error,
            });
        }
        if (query) {
            const results = mcpManager.searchCache(query);
            return toJsonable({
                ok: true,
                mode: "cache",
                query,
                results,
                error: null,
            });
        }
        const catalog = mcpManager.getCatalog();
        return toJsonable({
            ok: true,
            mode: "catalog",
            catalog,
            error: null,
        });
    },
});
export const callMcpToolTool = llm.defineTool({
    name: "call_mcp_tool",
    description: "Call a tool on an MCP server (connects automatically if needed). Always discover via list_mcp_tools first.",
    validator: z.object({
        server: z.string().min(1).describe("MCP server name"),
        tool: z.string().min(1).describe("Tool name on that MCP server"),
        args: z
            .record(z.string(), z.unknown())
            .optional()
            .describe("JSON arguments object matching the tool's inputSchema"),
        arguments: z
            .record(z.string(), z.unknown())
            .optional()
            .describe("Alias for args: JSON arguments object matching the tool's inputSchema"),
    }),
    tool: async ({ server, tool, args, arguments: argumentsAlias }) => {
        return toJsonable(await mcpManager.callTool(server, tool, args ?? argumentsAlias ?? {}));
    },
});
export function registerDirectMcpTools(toolRegistry = registry, manager = mcpManager) {
    for (const existing of registeredDirectTools) {
        toolRegistry.unregister?.(existing);
    }
    registeredDirectTools.clear();
    const entries = manager.getDirectToolEntries();
    for (const entry of entries) {
        const directTool = {
            name: entry.registeredName,
            description: `[MCP:${entry.server}] ${entry.tool.description}`.trim(),
            parameters: entry.tool.inputSchema,
            execute: async (payload) => {
                let parsedArgs = {};
                if (payload.args) {
                    const parsed = JSON.parse(payload.args);
                    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                        parsedArgs = parsed;
                    }
                }
                return await manager.callTool(entry.server, entry.tool.name, parsedArgs);
            },
        };
        toolRegistry.register(entry.registeredName, directTool);
        registeredDirectTools.add(entry.registeredName);
    }
    return entries.length;
}
