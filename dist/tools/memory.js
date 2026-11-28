import { llm } from "mirascope";
import { z } from "zod";
import { memoryStore } from "../core/memory.js";
import { markProjectContextDirty } from "../core/projectContext.js";
import { errorMessage } from "../utils/index.js";
const categorySchema = z
    .enum(["conventions", "commands", "preferences", "facts"])
    .describe("Memory category");
export const memoryReadTool = llm.defineTool({
    name: "memory_read",
    description: "Read durable project memory (conventions, build/test commands, user preferences, and project facts) persisted in .codefixer/memory.md.",
    validator: z.object({
        category: categorySchema.optional().describe("Optional category filter"),
        query: z.string().optional().describe("Optional search query to filter entries"),
    }),
    tool: async ({ category, query }) => {
        try {
            const entries = query
                ? await memoryStore.search(query)
                : await memoryStore.list(category);
            const filtered = query && category ? entries.filter((e) => e.category === category) : entries;
            return {
                ok: true,
                entries: filtered,
                count: filtered.length,
                error: null,
            };
        }
        catch (err) {
            return {
                ok: false,
                entries: [],
                count: 0,
                error: errorMessage(err),
            };
        }
    },
});
export const memoryWriteTool = llm.defineTool({
    name: "memory_write",
    description: "Save, update, or remove durable project memory in .codefixer/memory.md. Use only for durable project facts (conventions, commands, preferences, facts); use scratchpad for temporary task notes.",
    validator: z.object({
        action: z.enum(["add", "update", "remove"]).describe("Operation to perform"),
        category: categorySchema
            .default("facts")
            .describe("Memory category (used for add)"),
        text: z.string().optional().describe("Entry text (required for add and update, max 300 chars)"),
        id: z.string().optional().describe("Entry ID (required for update and remove)"),
    }),
    tool: async ({ action, category, text, id }) => {
        try {
            if (action === "add") {
                if (!text) {
                    return { ok: false, action, id: null, count: 0, error: "text is required for add." };
                }
                const newId = await memoryStore.add(category, text);
                markProjectContextDirty();
                const all = await memoryStore.list();
                return { ok: true, action, id: newId, count: all.length, error: null };
            }
            if (action === "update") {
                if (!id || !text) {
                    return {
                        ok: false,
                        action,
                        id: id ?? null,
                        count: 0,
                        error: "id and text are required for update.",
                    };
                }
                const updated = await memoryStore.update(id, text);
                if (!updated) {
                    return { ok: false, action, id, count: 0, error: `Memory entry "${id}" not found.` };
                }
                markProjectContextDirty();
                const all = await memoryStore.list();
                return { ok: true, action, id, count: all.length, error: null };
            }
            if (!id) {
                return { ok: false, action, id: null, count: 0, error: "id is required for remove." };
            }
            const removed = await memoryStore.remove(id);
            if (!removed) {
                return { ok: false, action, id, count: 0, error: `Memory entry "${id}" not found.` };
            }
            markProjectContextDirty();
            const all = await memoryStore.list();
            return { ok: true, action, id, count: all.length, error: null };
        }
        catch (err) {
            return {
                ok: false,
                action,
                id: id ?? null,
                count: 0,
                error: errorMessage(err),
            };
        }
    },
});
