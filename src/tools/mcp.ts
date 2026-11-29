import { llm } from "mirascope";
import { z } from "zod";
import { registry } from "../core/registry.js";
import { mcpManager, type McpManager } from "../mcp/index.js";
import type { RegisteredTool, ToolCallPayload, ToolRegistryService } from "../types/index.js";

const registeredDirectTools = new Set<string>();

function firstLine(text: string): string {
  const line = text.trim().split(/\r?\n/)[0] ?? "";
  return line.length > 140 ? `${line.slice(0, 137)}...` : line;
}

function toJsonable(value: unknown): llm.Jsonable {
  return JSON.parse(JSON.stringify(value ?? null)) as llm.Jsonable;
}

export const listMcpToolsTool = llm.defineTool({
  name: "list_mcp_tools",
  description:
    "List available tools from connected MCP servers. " +
    "Omit server/query for a compact summary, or pass server/query to inspect full parameter inputSchema definitions.",
  validator: z.object({
    server: z.string().optional().describe("Optional MCP server name to filter by"),
    query: z.string().optional().describe("Optional keyword to filter tool names/descriptions"),
  }),
  tool: async ({ server, query }) => {
    await mcpManager.whenReady();
    const tools = mcpManager.listTools({ server, query });
    const includeSchemas = Boolean(server || query);

    return toJsonable({
      ok: true,
      servers: mcpManager.getStatuses(),
      tools: tools.map((t) =>
        includeSchemas
          ? {
              server: t.server,
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
              ...(t.annotations ? { annotations: t.annotations } : {}),
            }
          : {
              server: t.server,
              name: t.name,
              description: firstLine(t.description),
            },
      ),
      error: null,
    });
  },
});

export const callMcpToolTool = llm.defineTool({
  name: "call_mcp_tool",
  description:
    "Call a tool on a connected MCP server. Use list_mcp_tools first to discover server names, tool names, and input schemas.",
  validator: z.object({
    server: z.string().min(1).describe("MCP server name"),
    tool: z.string().min(1).describe("Tool name on that MCP server"),
    args: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("JSON arguments object matching the tool's inputSchema"),
  }),
  tool: async ({ server, tool, args }) => {
    return toJsonable(await mcpManager.callTool(server, tool, args ?? {}));
  },
});

export function registerDirectMcpTools(
  toolRegistry: ToolRegistryService = registry,
  manager: McpManager = mcpManager,
): number {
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
      execute: async (payload: ToolCallPayload) => {
        let parsedArgs: Record<string, unknown> = {};
        if (payload.args) {
          const parsed: unknown = JSON.parse(payload.args);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedArgs = parsed as Record<string, unknown>;
          }
        }
        return await manager.callTool(entry.server, entry.tool.name, parsedArgs);
      },
    } as unknown as RegisteredTool;
    toolRegistry.register(entry.registeredName, directTool);
    registeredDirectTools.add(entry.registeredName);
  }

  return entries.length;
}
