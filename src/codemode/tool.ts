import { llm } from "mirascope";
import { z } from "zod";
import { createBrowserCodeTool } from "@cloudflare/codemode/browser";
import "../tools/index.js";
import { registry } from "../core/registry.js";
import type {
  CallTools,
  CodemodeBundle,
  CreateCodemodeBundleOptions,
  MirascopeTool,
  ToolRegistryService,
} from "../types/index.js";
import { buildCodemodeDescription, extractToolError } from "../utils/index.js";

const FAILURE_HINT =
  "Do not retry the same call. Check arguments with codemode.describe(name), or if this is an authentication/configuration error, stop and tell the user how to fix it";
import { buildCodemodeToolDescriptors, DIRECT_CONTROL_TOOLS } from "./adapter.js";
import { LocalVmExecutor } from "./executor.js";

export function createCodemodeTools(
  options: CreateCodemodeBundleOptions = {},
  toolRegistry: ToolRegistryService = registry,
): CodemodeBundle {
  const executor = new LocalVmExecutor({ timeoutMs: options.timeoutMs });
  const descriptors = buildCodemodeToolDescriptors(DIRECT_CONTROL_TOOLS, toolRegistry);
  const description = buildCodemodeDescription(descriptors);
  const browserCodeTool = createBrowserCodeTool({
    tools: descriptors,
    executor,
    description,
  });

  const codemodeTool = llm.defineTool({
    name: "codemode",
    description: browserCodeTool.description,
    validator: z.object({
      code: z
        .string()
        .describe(
          "An async JavaScript arrow function (e.g. `async () => { const r = await codemode.read_file({ path: 'package.json' }); return r; }`).",
        ),
    }),
    tool: async ({ code }) => {
      try {
        const output = await browserCodeTool.execute({ code });
        const normalized = JSON.parse(JSON.stringify(output.result ?? null)) as
          string | number | boolean | null;
        const innerError = extractToolError(normalized);
        return {
          ok: innerError === null,
          result: normalized,
          logs: output.logs ?? [],
          error: innerError === null ? null : `${innerError}. ${FAILURE_HINT}`,
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, result: null, logs: [], error: `${message}. ${FAILURE_HINT}` };
      }
    },
  });

  const controlTools: MirascopeTool[] = [];
  for (const name of DIRECT_CONTROL_TOOLS) {
    const tool = toolRegistry.get(name);
    if (tool) {
      controlTools.push(tool as MirascopeTool);
    }
  }

  return {
    codemodeTool: codemodeTool as unknown as MirascopeTool,
    tools: [codemodeTool as unknown as MirascopeTool, ...controlTools] as CallTools,
  };
}
