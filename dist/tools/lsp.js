import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { llm } from "mirascope";
import { z } from "zod";
import { PRETTIER_EXTENSIONS } from "../constants/index.js";
import { lspManager } from "../lsp/index.js";
import { applyTextEdits, assertInsideProject, errorMessage, formatHoverContents, normalizeLocations, toZeroBasedPosition, uriToFilePath, } from "../utils/index.js";
const execFileAsync = promisify(execFile);
export const hoverInfoTool = llm.defineTool({
    name: "hover_info",
    description: "Query the Language Server for resolved type signatures and documentation at a 1-based line and character position.",
    validator: z.object({
        path: z.string().describe("File path relative to project root"),
        line: z.number().int().positive().describe("1-based line number"),
        character: z.number().int().positive().describe("1-based column number"),
    }),
    tool: async ({ path: filePath, line, character }) => {
        try {
            const absPath = assertInsideProject(filePath);
            const client = await lspManager.getClientForFile(absPath);
            const uri = await client.ensureDocumentOpen(absPath);
            const result = (await client.request("textDocument/hover", {
                textDocument: { uri },
                position: toZeroBasedPosition(line, character),
            }));
            if (!result || !result.contents) {
                return {
                    ok: true,
                    path: filePath,
                    line,
                    character,
                    info: null,
                    error: null,
                };
            }
            return {
                ok: true,
                path: filePath,
                line,
                character,
                info: formatHoverContents(result.contents),
                error: null,
            };
        }
        catch (err) {
            return {
                ok: false,
                path: filePath,
                line,
                character,
                info: null,
                error: errorMessage(err),
            };
        }
    },
});
export const goToImplementationTool = llm.defineTool({
    name: "go_to_implementation",
    description: "Find concrete implementations (or definitions if none) of an interface, abstract method, or symbol via the Language Server.",
    validator: z.object({
        path: z.string().describe("File path relative to project root"),
        line: z.number().int().positive().describe("1-based line number"),
        character: z.number().int().positive().describe("1-based column number"),
    }),
    tool: async ({ path: filePath, line, character }) => {
        try {
            const absPath = assertInsideProject(filePath);
            const client = await lspManager.getClientForFile(absPath);
            const uri = await client.ensureDocumentOpen(absPath);
            const position = toZeroBasedPosition(line, character);
            let raw = (await client.request("textDocument/implementation", {
                textDocument: { uri },
                position,
            }));
            let locations = normalizeLocations(raw);
            if (locations.length === 0) {
                raw = (await client.request("textDocument/definition", {
                    textDocument: { uri },
                    position,
                }));
                locations = normalizeLocations(raw);
            }
            const resolved = [];
            for (const loc of locations) {
                const targetAbs = uriToFilePath(loc.uri);
                const rel = path.relative(process.cwd(), targetAbs) || targetAbs;
                let preview = "";
                try {
                    const content = await readFile(targetAbs, "utf-8");
                    const lines = content.split(/\r?\n/);
                    preview = (lines[loc.range.start.line] ?? "").trim();
                }
                catch { }
                resolved.push({
                    file: rel,
                    line: loc.range.start.line + 1,
                    character: loc.range.start.character + 1,
                    preview,
                });
            }
            return {
                ok: true,
                count: resolved.length,
                locations: resolved,
                error: null,
            };
        }
        catch (err) {
            return {
                ok: false,
                count: 0,
                locations: [],
                error: errorMessage(err),
            };
        }
    },
});
export const renameSymbolTool = llm.defineTool({
    name: "rename_symbol",
    description: "Safely rename a symbol across all project files using the Language Server (AST/type-aware instead of text search-and-replace).",
    validator: z.object({
        path: z.string().describe("File path containing the symbol"),
        line: z.number().int().positive().describe("1-based line number"),
        character: z.number().int().positive().describe("1-based column number"),
        newName: z.string().min(1).describe("New identifier name"),
        dryRun: z.boolean().default(false).describe("Preview affected files without writing changes"),
    }),
    tool: async ({ path: filePath, line, character, newName, dryRun }) => {
        try {
            const absPath = assertInsideProject(filePath);
            const client = await lspManager.getClientForFile(absPath);
            const uri = await client.ensureDocumentOpen(absPath);
            const position = toZeroBasedPosition(line, character);
            if (typeof client.capabilities.renameProvider === "object" &&
                client.capabilities.renameProvider?.prepareProvider) {
                const prep = await client.request("textDocument/prepareRename", {
                    textDocument: { uri },
                    position,
                });
                if (prep === null) {
                    return {
                        ok: false,
                        dryRun,
                        filesChanged: 0,
                        editsCount: 0,
                        changes: [],
                        error: "Symbol at this position cannot be renamed.",
                    };
                }
            }
            const workspaceEdit = (await client.request("textDocument/rename", {
                textDocument: { uri },
                position,
                newName,
            }));
            if (!workspaceEdit) {
                return {
                    ok: true,
                    dryRun,
                    filesChanged: 0,
                    editsCount: 0,
                    changes: [],
                    error: null,
                };
            }
            const applied = await lspManager.applyWorkspaceEdit(workspaceEdit, dryRun);
            return {
                ok: true,
                dryRun,
                filesChanged: applied.filesChanged,
                editsCount: applied.editsCount,
                changes: applied.changes,
                error: null,
            };
        }
        catch (err) {
            return {
                ok: false,
                dryRun,
                filesChanged: 0,
                editsCount: 0,
                changes: [],
                error: errorMessage(err),
            };
        }
    },
});
export const formatFileTool = llm.defineTool({
    name: "format_file",
    description: "Format a source file using its Language Server formatter or project Prettier configuration.",
    validator: z.object({
        path: z.string().describe("File path relative to project root"),
    }),
    tool: async ({ path: filePath }) => {
        try {
            const absPath = assertInsideProject(filePath);
            const ext = path.extname(absPath).toLowerCase();
            const before = await readFile(absPath, "utf-8");
            let formattedBy = null;
            try {
                const client = await lspManager.getClientForFile(absPath);
                if (client.capabilities.documentFormattingProvider) {
                    const uri = await client.ensureDocumentOpen(absPath);
                    const edits = (await client.request("textDocument/formatting", {
                        textDocument: { uri },
                        options: { tabSize: 2, insertSpaces: true },
                    }));
                    if (Array.isArray(edits) && edits.length > 0) {
                        const after = applyTextEdits(before, edits);
                        if (after !== before) {
                            await writeFile(absPath, after, "utf-8");
                            lspManager.syncFileIfOpen(absPath, after);
                        }
                        return {
                            ok: true,
                            path: filePath,
                            changed: after !== before,
                            formatter: "lsp",
                            error: null,
                        };
                    }
                    formattedBy = "lsp";
                }
            }
            catch { }
            if (PRETTIER_EXTENSIONS.has(ext)) {
                await execFileAsync("npx", ["prettier", "--write", absPath], {
                    cwd: process.cwd(),
                    timeout: 15_000,
                });
                const after = await readFile(absPath, "utf-8");
                if (after !== before) {
                    lspManager.syncFileIfOpen(absPath, after);
                }
                return {
                    ok: true,
                    path: filePath,
                    changed: after !== before,
                    formatter: "prettier",
                    error: null,
                };
            }
            if (formattedBy === "lsp") {
                return {
                    ok: true,
                    path: filePath,
                    changed: false,
                    formatter: "lsp",
                    error: null,
                };
            }
            return {
                ok: false,
                path: filePath,
                changed: false,
                formatter: null,
                error: `No formatter available for extension "${ext || "(none)"}".`,
            };
        }
        catch (err) {
            return {
                ok: false,
                path: filePath,
                changed: false,
                formatter: null,
                error: errorMessage(err),
            };
        }
    },
});
