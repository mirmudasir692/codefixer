import type { JsonSchemaExecutableToolDescriptors } from "@cloudflare/codemode/browser";
import { registry } from "../core/registry.js";
import {
  extractToolDescription,
  extractToolInputSchema,
  getCodemodeHook,
  logger,
} from "../utils/index.js";

export const DIRECT_CONTROL_TOOLS = new Set(["finish", "ask_user", "notify_user"]);

export function buildCodemodeToolDescriptors(
  exclude: Set<string> = DIRECT_CONTROL_TOOLS,
): JsonSchemaExecutableToolDescriptors {
  const descriptors: JsonSchemaExecutableToolDescriptors = {};

  for (const [name, tool] of Object.entries(registry.getMap())) {
    if (exclude.has(name)) continue;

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
        const result = await registry.execute(name, args);
        hook?.(name, args, "after", result);
        return result;
      },
    };
  }

  return descriptors;
}
