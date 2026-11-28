import path from "node:path";
export function detectOutlineLanguage(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if ([".ts", ".tsx", ".mts", ".cts"].includes(ext))
        return "typescript";
    if ([".js", ".jsx", ".mjs", ".cjs"].includes(ext))
        return "javascript";
    if (ext === ".py")
        return "python";
    if (ext === ".go")
        return "go";
    if (ext === ".rs")
        return "rust";
    if (ext === ".json")
        return "json";
    if (ext === ".md")
        return "markdown";
    return "unknown";
}
export function extractSymbols(content, language) {
    const lines = content.split(/\r?\n/);
    const symbols = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed ||
            trimmed.startsWith("//") ||
            trimmed.startsWith("/*") ||
            trimmed.startsWith("*")) {
            continue;
        }
        if (language === "typescript" || language === "javascript") {
            let m = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function(?:\s+([a-zA-Z0-9_$]+))?\s*(\([^)]*\))/);
            if (m) {
                symbols.push({
                    name: m[1] || "default (anonymous)",
                    kind: "function",
                    line: i + 1,
                    signature: trimmed.slice(0, 100),
                });
                continue;
            }
            m = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([a-zA-Z0-9_$]+)/);
            if (m) {
                symbols.push({
                    name: m[1],
                    kind: "class",
                    line: i + 1,
                    signature: trimmed.slice(0, 100),
                });
                continue;
            }
            m = trimmed.match(/^(?:export\s+)?interface\s+([a-zA-Z0-9_$]+)/);
            if (m) {
                symbols.push({
                    name: m[1],
                    kind: "interface",
                    line: i + 1,
                    signature: trimmed.slice(0, 100),
                });
                continue;
            }
            m = trimmed.match(/^(?:export\s+)?type\s+([a-zA-Z0-9_$]+)\s*=/);
            if (m) {
                symbols.push({
                    name: m[1],
                    kind: "type",
                    line: i + 1,
                    signature: trimmed.slice(0, 100),
                });
                continue;
            }
            m = trimmed.match(/^(?:export\s+)?enum\s+([a-zA-Z0-9_$]+)/);
            if (m) {
                symbols.push({
                    name: m[1],
                    kind: "enum",
                    line: i + 1,
                    signature: trimmed.slice(0, 100),
                });
                continue;
            }
            m = trimmed.match(/^(?:export\s+)?(?:const|let|var)\s+([a-zA-Z0-9_$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[a-zA-Z0-9_$]+)\s*=>/);
            if (m) {
                symbols.push({
                    name: m[1],
                    kind: "function",
                    line: i + 1,
                    signature: trimmed.slice(0, 100),
                });
                continue;
            }
            m = trimmed.match(/^export\s+(?:const|let|var)\s+([a-zA-Z0-9_$]+)/);
            if (m) {
                symbols.push({
                    name: m[1],
                    kind: "variable",
                    line: i + 1,
                    signature: trimmed.slice(0, 100),
                });
                continue;
            }
        }
        else if (language === "python") {
            let m = trimmed.match(/^(?:async\s+)?def\s+([a-zA-Z0-9_]+)\s*(\([^)]*\))/);
            if (m) {
                symbols.push({
                    name: m[1],
                    kind: "function",
                    line: i + 1,
                    signature: trimmed.slice(0, 100),
                });
                continue;
            }
            m = trimmed.match(/^class\s+([a-zA-Z0-9_]+)/);
            if (m) {
                symbols.push({
                    name: m[1],
                    kind: "class",
                    line: i + 1,
                    signature: trimmed.slice(0, 100),
                });
                continue;
            }
        }
        else if (language === "markdown") {
            const m = trimmed.match(/^(#{1,6})\s+(.+)$/);
            if (m) {
                symbols.push({
                    name: m[2],
                    kind: "heading",
                    line: i + 1,
                    signature: trimmed.slice(0, 100),
                });
                continue;
            }
        }
    }
    return symbols;
}
export function extractImports(content, language) {
    const imports = new Set();
    const lines = content.split(/\r?\n/);
    if (language === "typescript" || language === "javascript") {
        for (const line of lines) {
            const trimmed = line.trim();
            const fromMatch = trimmed.match(/^(?:import|export)\s+.*?\s+from\s+["']([^"']+)["']/);
            if (fromMatch) {
                imports.add(fromMatch[1]);
                continue;
            }
            const sideEffectMatch = trimmed.match(/^import\s+["']([^"']+)["']/);
            if (sideEffectMatch) {
                imports.add(sideEffectMatch[1]);
                continue;
            }
            const reqMatch = trimmed.match(/require\(\s*["']([^"']+)["']\s*\)/);
            if (reqMatch) {
                imports.add(reqMatch[1]);
            }
        }
    }
    else if (language === "python") {
        for (const line of lines) {
            const trimmed = line.trim();
            const fromMatch = trimmed.match(/^from\s+([a-zA-Z0-9_.]+)\s+import\s+/);
            if (fromMatch) {
                imports.add(fromMatch[1]);
                continue;
            }
            const impMatch = trimmed.match(/^import\s+([a-zA-Z0-9_.]+)/);
            if (impMatch) {
                imports.add(impMatch[1]);
            }
        }
    }
    return Array.from(imports);
}
