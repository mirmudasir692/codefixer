import { AsyncLocalStorage } from "node:async_hooks";
import type {
  JsonSchemaExecutableToolDescriptors,
  ResolvedProvider,
} from "@cloudflare/codemode/browser";
import type { JSONSchema7 } from "json-schema";
import { z } from "zod";
import type { CodemodeToolHook, RegisteredTool } from "../types/index.js";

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

export function buildCodemodeDescription(descriptors: JsonSchemaExecutableToolDescriptors): string {
  const index = buildCompactToolIndex(descriptors);
  return [
    "Execute an async JavaScript arrow function against the `codemode` tools API.",
    "Do NOT use TypeScript syntax, and do NOT define named functions.",
    "Call `await codemode.describe(name)` or `await codemode.searchTools(query)` to inspect full parameter schemas/descriptions when needed.",
    "",
    "Available tools on `codemode`:",
    index,
    "",
    'Example: async () => { const r = await codemode.read_file({ path: "package.json" }); return r; }',
  ].join("\n");
}
