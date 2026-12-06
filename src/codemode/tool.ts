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
import { buildCodemodeDescription, extractToolError, truncateJsonOutput } from "../utils/index.js";

const MAX_CODEMODE_RESULT_CHARS = 12_000;

const FAILURE_HINT =
  "Do not retry the same call. Check arguments with codemode.describe(name), or if this is an authentication/configuration error, stop and tell the user how to fix it";
import { buildCodemodeToolDescriptors, DIRECT_CONTROL_TOOLS } from "./adapter.js";
import { LocalVmExecutor } from "./executor.js";

export function createCodemodeTools(
  options: CreateCodemodeBundleOptions = {},
  toolRegistry: ToolRegistryService = registry,
): CodemodeBundle {
  const mode = options.mode ?? "build";
  const executor = new LocalVmExecutor({ timeoutMs: options.timeoutMs });
  // `codemode` is registered into the shared registry after this bundle is
  // built. On later rebuilds it is already present there, so exclude it here
  // to prevent it from leaking back into its own descriptor list.
  const excluded = new Set(DIRECT_CONTROL_TOOLS);
  excluded.add("codemode");
  const descriptors = buildCodemodeToolDescriptors(excluded, toolRegistry, mode);
  const description = buildCodemodeDescription(descriptors, mode);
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
        const rawNormalized = JSON.parse(JSON.stringify(output.result ?? null)) as unknown;
        const innerError = extractToolError(rawNormalized);
        const normalized = truncateJsonOutput(rawNormalized, MAX_CODEMODE_RESULT_CHARS) as
          string | number | boolean | null;
        const logs = Array.isArray(output.logs)
          ? output.logs.slice(0, 50).map((line) => String(line).slice(0, 500))
          : [];
        return {
          ok: innerError === null,
          result: normalized,
          logs,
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
