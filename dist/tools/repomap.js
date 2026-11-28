import { llm } from "mirascope";
import { z } from "zod";
import { repoMapper } from "../core/repomap.js";
import { assertInsideProject, errorMessage } from "../utils/index.js";
export const repoMapTool = llm.defineTool({
    name: "repo_map",
    description: "Generate a compact AST/symbol map of key files and exported symbols ranked by import importance. Returns { ok, map (string), files (string[]), filesIncluded, filesTotal, truncated, error }. Read res.map directly or iterate res.files (do not use Object.keys on the result).",
    validator: z.object({
        path: z
            .string()
            .optional()
            .describe("Optional directory or file path relative to project root (default: '.')"),
        focus: z.string().optional().describe("Optional keywords to boost matching files and symbols"),
        maxTokens: z
            .number()
            .int()
            .min(100)
            .max(4000)
            .optional()
            .describe("Token budget for the map (default: 1500, max: 4000)"),
    }),
    tool: async ({ path: targetPath, focus, maxTokens }) => {
        try {
            if (targetPath) {
                assertInsideProject(targetPath);
            }
            const res = await repoMapper.buildMap({
                path: targetPath,
                focus,
                maxTokens,
            });
            return {
                ok: true,
                ...res,
                error: null,
            };
        }
        catch (err) {
            return {
                ok: false,
                map: "",
                files: [],
                filesIncluded: 0,
                filesTotal: 0,
                truncated: false,
                error: errorMessage(err),
            };
        }
    },
});
