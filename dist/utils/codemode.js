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
