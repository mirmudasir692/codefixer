import { AsyncLocalStorage } from "node:async_hooks";
import type {
  JsonSchemaExecutableToolDescriptors,
  ResolvedProvider,
} from "@cloudflare/codemode/browser";
import type { JSONSchema7 } from "json-schema";
import { z } from "zod";
import type { CodemodeToolHook, RegisteredTool } from "../types/index.js";
import { isCoreTool, type ToolMode } from "./toolModes.js";

const turnHookStorage = new AsyncLocalStorage<CodemodeToolHook>();

export function runWithCodemodeHook<T>(hook: CodemodeToolHook, fn: () => Promise<T>): Promise<T> {
  return turnHookStorage.run(hook, fn);
}

export function getCodemodeHook(): CodemodeToolHook | undefined {
  return turnHookStorage.getStore();
}

export function isResolvedProviderArray(
  providersOrFns: ResolvedProvider[] | Record<string, (...args: unknown[]) => Promise<unknown>>,
): providersOrFns is ResolvedProvider[] {
  return Array.isArray(providersOrFns);
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Code Mode execution timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export function isToolLike(tool: RegisteredTool): tool is RegisteredTool & Record<string, unknown> {
  return (typeof tool === "object" || typeof tool === "function") && tool !== null;
}

export function extractToolInputSchema(tool: RegisteredTool): JSONSchema7 | null {
  if (!isToolLike(tool)) return null;

  if ("parameters" in tool && tool.parameters && typeof tool.parameters === "object") {
    return tool.parameters as JSONSchema7;
  }
  if ("validator" in tool && tool.validator && typeof tool.validator === "object") {
    try {
      return z.toJSONSchema(tool.validator as z.ZodType) as JSONSchema7;
    } catch {
      return null;
    }
  }
  return null;
}

export function extractToolDescription(tool: RegisteredTool): string | undefined {
  if (isToolLike(tool) && "description" in tool) {
    return typeof tool.description === "string" ? tool.description : undefined;
  }
  return undefined;
}

export function isToolDenied(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  return (result as { denied?: unknown }).denied === true;
}

export function extractToolError(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  if (isToolDenied(result)) return null;
  const { ok, error } = result as { ok?: unknown; error?: unknown };
  if (ok !== false) return null;
  return typeof error === "string" && error.length > 0 ? error : "Tool returned ok: false";
}

/**
 * Mirascope's native tool batch returns `ToolOutput[]`. Inspect each entry so
 * a failed call is not silently recorded as a success just because the array
 * itself has no `ok: false` field.
 */
export function extractToolOutputErrors(outputs: unknown, callCount: number): Array<string | null> {
  const list = Array.isArray(outputs) ? outputs : [];
  return Array.from({ length: callCount }, (_, index) => {
    const output = list[index] as { error?: unknown; result?: unknown } | undefined;
    if (!output) return null;
    if (output.error) {
      return output.error instanceof Error ? output.error.message : String(output.error);
    }
    return extractToolError(output.result);
  });
}

export function toolCallKey(name: string, args: unknown): string {
  return `${name}:${JSON.stringify(args ?? null)}`;
}

export function formatCompactToolSignature(name: string, inputSchema: JSONSchema7): string {
  const props = inputSchema.properties;
  if (!props || typeof props !== "object") {
    return `${name}({})`;
  }
  const required = new Set(Array.isArray(inputSchema.required) ? inputSchema.required : []);
  const params = Object.keys(props).map((key) => (required.has(key) ? key : `${key}?`));
  return params.length > 0 ? `${name}({ ${params.join(", ")} })` : `${name}({})`;
}

export function buildCompactToolIndex(descriptors: JsonSchemaExecutableToolDescriptors): string {
  return Object.entries(descriptors)
    .map(([name, desc]) => formatCompactToolSignature(name, desc.inputSchema))
    .join("\n");
}

export function buildCodemodeDescription(
  descriptors: JsonSchemaExecutableToolDescriptors,
  mode: ToolMode = "build",
): string {
  const visible: JsonSchemaExecutableToolDescriptors =
    mode === "build"
      ? Object.fromEntries(
          Object.entries(descriptors).filter(
            ([name]) => isCoreTool(name) || name === "describe" || name === "searchTools",
          ),
        )
      : descriptors;
  const index = buildCompactToolIndex(visible);
  const header =
    mode === "ask"
      ? "Available read-only tools on `codemode`:"
      : "Available core tools on `codemode`:";
  const guidance =
    mode === "ask"
      ? "This is read-only (Ask) mode. Write, shell, destructive, and unclassified tools are not advertised and cannot be called."
      : "Specialized tools (git, GitHub, MCP, LSP, web, browser, memory, environment, and advanced tools) are not listed here. Use `await codemode.searchTools(query)` or `await codemode.describe(name)` to discover them, then call `codemode.<toolName>(...)` directly.";

  return [
    "Execute an async JavaScript arrow function against the `codemode` tools API.",
    "Do NOT use TypeScript syntax, and do NOT define named functions.",
    "Call `await codemode.describe(name)` or `await codemode.searchTools(query)` to inspect full parameter schemas/descriptions when needed.",
    "",
    header,
    index,
    "",
    guidance,
    'Example: async () => { const r = await codemode.read_file({ path: "package.json" }); return r; }',
  ].join("\n");
}
