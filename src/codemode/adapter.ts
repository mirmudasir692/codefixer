import type { JsonSchemaExecutableToolDescriptors } from "@cloudflare/codemode/browser";
import { registry } from "../core/registry.js";
import type { ToolRegistryService } from "../types/index.js";
import {
  extractToolDescription,
  extractToolInputSchema,
  getCodemodeHook,
  isToolAllowedInMode,
  logger,
  type ToolMode,
} from "../utils/index.js";

export const DIRECT_CONTROL_TOOLS = new Set(["finish", "ask_user", "notify_user"]);

export function buildCodemodeToolDescriptors(
  exclude: Set<string> = DIRECT_CONTROL_TOOLS,
  toolRegistry: ToolRegistryService = registry,
  mode: ToolMode = "build",
): JsonSchemaExecutableToolDescriptors {
  const descriptors: JsonSchemaExecutableToolDescriptors = {};

  for (const [name, tool] of Object.entries(toolRegistry.getMap())) {
    if (exclude.has(name)) continue;
    if (!isToolAllowedInMode(name, mode)) continue;

    const inputSchema = extractToolInputSchema(tool);
    if (!inputSchema) continue;

    descriptors[name] = {
      name,
      description: extractToolDescription(tool),
      inputSchema,
      execute: async (args: Record<string, unknown>) => {
        const hook = getCodemodeHook();
        hook?.(name, args, "before");
        logger.toolCall(name, args);
        const result = await toolRegistry.execute(name, args);
        hook?.(name, args, "after", result);
        return result;
      },
    };
  }

  descriptors.describe = {
    name: "describe",
    description: "Return full description and JSON inputSchema for a tool by name.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Tool name" },
      },
      required: ["name"],
    },
    execute: async (input: Record<string, unknown> | string) => {
      const name = typeof input === "string" ? input : String(input?.name ?? "");
      const target = descriptors[name];
      if (!target) {
        return { ok: false, error: `Unknown tool: ${name}` };
      }
      return {
        ok: true,
        name,
        description: target.description ?? "",
        inputSchema: target.inputSchema,
      };
    },
  };

  descriptors.searchTools = {
    name: "searchTools",
    description: "Search available tools by name or description keyword.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keyword" },
      },
      required: ["query"],
    },
    execute: async (input: Record<string, unknown> | string) => {
      const query = (typeof input === "string" ? input : String(input?.query ?? "")).toLowerCase();
      const matches = Object.entries(descriptors)
        .filter(([toolName]) => toolName !== "describe" && toolName !== "searchTools")
        .map(([toolName, desc]) => {
          const nameMatch = toolName.toLowerCase().includes(query);
          const descriptionMatch = (desc.description ?? "").toLowerCase().includes(query);
          return { toolName, desc, score: nameMatch ? 2 : descriptionMatch ? 1 : 0 };
        })
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 10)
        .map(({ toolName, desc }) => ({
          name: toolName,
          description: desc.description ?? "",
          inputSchema: desc.inputSchema,
        }));
      return { ok: true, matches };
    },
  };

  return descriptors;
}
