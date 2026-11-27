import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
const turnHookStorage = new AsyncLocalStorage();
export function runWithCodemodeHook(hook, fn) {
    return turnHookStorage.run(hook, fn);
}
export function getCodemodeHook() {
    return turnHookStorage.getStore();
}
export function isResolvedProviderArray(providersOrFns) {
    return Array.isArray(providersOrFns);
}
export function withTimeout(promise, timeoutMs) {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(`Code Mode execution timed out after ${timeoutMs}ms`));
        }, timeoutMs);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
        if (timer !== undefined)
            clearTimeout(timer);
    });
}
export function isToolLike(tool) {
    return (typeof tool === "object" || typeof tool === "function") && tool !== null;
}
export function extractToolInputSchema(tool) {
    if (!isToolLike(tool))
        return null;
    if ("parameters" in tool && tool.parameters && typeof tool.parameters === "object") {
        return tool.parameters;
    }
    if ("validator" in tool && tool.validator && typeof tool.validator === "object") {
        try {
            return z.toJSONSchema(tool.validator);
        }
        catch {
            return null;
        }
    }
    return null;
}
export function extractToolDescription(tool) {
    if (isToolLike(tool) && "description" in tool) {
        return typeof tool.description === "string" ? tool.description : undefined;
    }
    return undefined;
}
export function extractToolError(result) {
    if (!result || typeof result !== "object")
        return null;
    const { ok, error } = result;
    if (ok !== false)
        return null;
    return typeof error === "string" && error.length > 0 ? error : "Tool returned ok: false";
}
export function toolCallKey(name, args) {
    return `${name}:${JSON.stringify(args ?? null)}`;
}
export function formatCompactToolSignature(name, inputSchema) {
    const props = inputSchema.properties;
    if (!props || typeof props !== "object") {
        return `${name}({})`;
    }
    const required = new Set(Array.isArray(inputSchema.required) ? inputSchema.required : []);
    const params = Object.keys(props).map((key) => (required.has(key) ? key : `${key}?`));
    return params.length > 0 ? `${name}({ ${params.join(", ")} })` : `${name}({})`;
}
export function buildCompactToolIndex(descriptors) {
    return Object.entries(descriptors)
        .map(([name, desc]) => formatCompactToolSignature(name, desc.inputSchema))
        .join("\n");
}
export function buildCodemodeDescription(descriptors) {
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
