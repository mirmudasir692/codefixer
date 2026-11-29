import crypto from "node:crypto";
import { glob, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { parseJsonWithSchema } from "../utils/index.js";
import { detectOutlineLanguage, extractImports, extractSymbols, } from "../utils/outline.js";
const OutlineSymbolSchema = z.object({
    kind: z.enum(["function", "class", "interface", "type", "variable", "enum", "heading"]),
    name: z.string(),
    line: z.number(),
    signature: z.string(),
});
const RepoMapCacheEntrySchema = z.object({
    mtimeMs: z.number(),
    size: z.number(),
    symbols: z.array(OutlineSymbolSchema),
    imports: z.array(z.string()),
});
const RepoMapCacheSchema = z.object({
    version: z.number(),
    files: z.record(z.string(), RepoMapCacheEntrySchema),
});
const CACHE_VERSION = 1;
const MAX_FILES = 2000;
const MAX_FILE_BYTES = 200 * 1024;
const MAX_SYMBOLS_PER_FILE = 15;
const IGNORED_DIRS = new Set([
    "node_modules",
    ".git",
    "dist",
    ".gemini",
    "coverage",
    ".turbo",
    ".next",
    "build",
    ".codefixer",
]);
const SOURCE_EXTENSIONS = new Set([
    ".ts",
    ".tsx",
    ".mts",
    ".cts",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".py",
    ".go",
    ".rs",
]);
function shouldIgnore(relPath) {
    const normalized = relPath.replace(/\\/g, "/");
    const segments = normalized.split("/");
    for (const seg of segments) {
        if (IGNORED_DIRS.has(seg))
            return true;
        if (seg.startsWith(".") && seg !== "." && seg !== "..")
            return true;
    }
    return false;
}
function isBinaryBuffer(buf) {
    const len = Math.min(buf.length, 2048);
    for (let i = 0; i < len; i++) {
        if (buf[i] === 0)
            return true;
    }
    return false;
}
function kindLabel(kind) {
    if (kind === "function")
        return "fn";
    if (kind === "interface")
        return "iface";
    return kind;
}
function resolveImportTarget(fromFile, specifier, knownFiles) {
    if (specifier.startsWith(".")) {
        const baseDir = path.posix.dirname(fromFile.replace(/\\/g, "/"));
        const joined = path.posix.normalize(path.posix.join(baseDir, specifier));
        const stripped = joined.replace(/\.(js|jsx|mjs|cjs)$/, "");
        const candidates = [
            joined,
            `${stripped}.ts`,
            `${stripped}.tsx`,
            `${stripped}.mts`,
            `${stripped}.js`,
            `${stripped}.jsx`,
            `${joined}.ts`,
            `${joined}.tsx`,
            `${joined}.js`,
            `${joined}/index.ts`,
            `${joined}/index.tsx`,
            `${joined}/index.js`,
        ];
        for (const c of candidates) {
            if (knownFiles.has(c))
                return c;
        }
        return null;
    }
    const pyPath = `${specifier.replace(/\./g, "/")}.py`;
    if (knownFiles.has(pyPath))
        return pyPath;
    const pyInit = `${specifier.replace(/\./g, "/")}/__init__.py`;
    if (knownFiles.has(pyInit))
        return pyInit;
    return null;
}
export class RepoMapper {
    rootDir;
    cachePath;
    cache = null;
    parseCount = 0;
    constructor(rootDir = process.cwd()) {
        this.rootDir = rootDir;
        this.cachePath = path.join(this.rootDir, ".codefixer", "repomap.json");
    }
    getParseCount() {
        return this.parseCount;
    }
    invalidate(filePath) {
        if (!this.cache)
            return;
        if (!filePath) {
            this.cache = { version: CACHE_VERSION, files: {} };
            return;
        }
        const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(this.rootDir, filePath);
        const rel = path.relative(this.rootDir, resolved).replace(/\\/g, "/");
        delete this.cache.files[rel];
    }
    async loadCache() {
        if (this.cache)
            return this.cache;
        try {
            const raw = await readFile(this.cachePath, "utf-8");
            const parsed = parseJsonWithSchema(raw, RepoMapCacheSchema);
            if (parsed && parsed.version === CACHE_VERSION) {
                this.cache = parsed;
                return parsed;
            }
        }
        catch { }
        this.cache = { version: CACHE_VERSION, files: {} };
        return this.cache;
    }
    async saveCache(cache) {
        const dir = path.dirname(this.cachePath);
        await mkdir(dir, { recursive: true });
        const tmpPath = path.join(dir, `.repomap.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
        await writeFile(tmpPath, JSON.stringify(cache), "utf-8");
        await rename(tmpPath, this.cachePath);
    }
    async getPackageEntryPoints() {
        const entries = new Set();
        try {
            const raw = await readFile(path.join(this.rootDir, "package.json"), "utf-8");
            const pkg = JSON.parse(raw);
            const addTarget = (target) => {
                if (!target)
                    return;
                const norm = target
                    .replace(/^\.\//, "")
                    .replace(/^dist\//, "src/")
                    .replace(/\.js$/, ".ts");
                entries.add(norm);
                entries.add(target.replace(/^\.\//, ""));
            };
            addTarget(pkg.main);
            if (typeof pkg.bin === "string")
                addTarget(pkg.bin);
            else if (pkg.bin && typeof pkg.bin === "object") {
                for (const v of Object.values(pkg.bin))
                    addTarget(v);
            }
        }
        catch { }
        return entries;
    }
    async buildMap(options = {}) {
        const subPath = options.path ?? ".";
        const maxTokens = Math.min(Math.max(100, options.maxTokens ?? 1500), 4000);
        const maxChars = maxTokens * 4;
        const focusTerms = (options.focus ?? "")
            .toLowerCase()
            .split(/\s+/)
            .filter((t) => t.length > 0);
        const searchRoot = path.resolve(this.rootDir, subPath);
        const collected = [];
        try {
            const rootStat = await stat(searchRoot);
            if (rootStat.isFile()) {
                const rel = path.relative(this.rootDir, searchRoot).replace(/\\/g, "/");
                if (!shouldIgnore(rel) && SOURCE_EXTENSIONS.has(path.extname(rel).toLowerCase())) {
                    collected.push(rel);
                }
            }
            else {
                for await (const entry of glob("**/*", { cwd: searchRoot })) {
                    const full = path.resolve(searchRoot, entry);
                    const rel = path.relative(this.rootDir, full).replace(/\\/g, "/");
                    if (shouldIgnore(rel))
                        continue;
                    const ext = path.extname(rel).toLowerCase();
                    if (!SOURCE_EXTENSIONS.has(ext))
                        continue;
                    collected.push(rel);
                    if (collected.length >= MAX_FILES)
                        break;
                }
            }
        }
        catch {
            return { map: "", files: [], filesIncluded: 0, filesTotal: 0, truncated: false };
        }
        collected.sort((a, b) => a.localeCompare(b));
        const cache = await this.loadCache();
        let cacheDirty = false;
        const activeFiles = [];
        for (const rel of collected) {
            const full = path.resolve(this.rootDir, rel);
            try {
                const st = await stat(full);
                if (!st.isFile() || st.size > MAX_FILE_BYTES)
                    continue;
                const cached = cache.files[rel];
                if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
                    activeFiles.push(rel);
                    continue;
                }
                const buf = await readFile(full);
                if (isBinaryBuffer(buf))
                    continue;
                const content = buf.toString("utf-8");
                const lang = detectOutlineLanguage(rel);
                const symbols = extractSymbols(content, lang);
                const imports = extractImports(content, lang);
                cache.files[rel] = {
                    mtimeMs: st.mtimeMs,
                    size: st.size,
                    symbols,
                    imports,
                };
                this.parseCount++;
                cacheDirty = true;
                activeFiles.push(rel);
            }
            catch { }
        }
        if (subPath === ".") {
            const activeSet = new Set(activeFiles);
            for (const cachedPath of Object.keys(cache.files)) {
                if (!activeSet.has(cachedPath)) {
                    delete cache.files[cachedPath];
                    cacheDirty = true;
                }
            }
        }
        if (cacheDirty) {
            try {
                await this.saveCache(cache);
            }
            catch { }
        }
        if (activeFiles.length === 0) {
            return { map: "", files: [], filesIncluded: 0, filesTotal: 0, truncated: false };
        }
        const knownSet = new Set(activeFiles);
        const inboundCounts = new Map();
        for (const f of activeFiles) {
            const entry = cache.files[f];
            if (!entry)
                continue;
            for (const imp of entry.imports) {
                const target = resolveImportTarget(f, imp, knownSet);
                if (target && target !== f) {
                    inboundCounts.set(target, (inboundCounts.get(target) ?? 0) + 1);
                }
            }
        }
        const pkgEntries = await this.getPackageEntryPoints();
        const scored = activeFiles.map((file) => {
            const entry = cache.files[file];
            const inbound = inboundCounts.get(file) ?? 0;
            const symCount = entry?.symbols.length ?? 0;
            const base = path.posix.basename(file);
            const isEntry = /^index\.(ts|tsx|js|jsx|py)$/.test(base) ||
                /^main\.(ts|tsx|js|jsx|py)$/.test(base) ||
                pkgEntries.has(file);
            const entryBonus = isEntry ? 3 : 0;
            let focusBonus = 0;
            if (focusTerms.length > 0) {
                const lowerPath = file.toLowerCase();
                const symbolNames = (entry?.symbols ?? []).map((s) => s.name.toLowerCase()).join(" ");
                for (const term of focusTerms) {
                    if (lowerPath.includes(term) || symbolNames.includes(term)) {
                        focusBonus += 10;
                    }
                }
            }
            return {
                file,
                symbols: entry?.symbols ?? [],
                score: (symCount === 0 ? 0.1 : inbound * 2 + symCount * 0.5 + entryBonus) + focusBonus,
            };
        });
        scored.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
        const blocks = [];
        const includedFiles = [];
        let usedChars = 0;
        let filesIncluded = 0;
        const reserveTail = 80;
        const perFileLimit = maxTokens <= 500 ? 5 : MAX_SYMBOLS_PER_FILE;
        const compactMode = maxTokens <= 500;
        for (const item of scored) {
            const lines = [item.file];
            const syms = item.symbols.slice(0, perFileLimit);
            for (const s of syms) {
                lines.push(compactMode
                    ? `  ${kindLabel(s.kind)} ${s.name}`
                    : `  ${kindLabel(s.kind)} ${s.signature}`);
            }
            if (item.symbols.length > perFileLimit) {
                lines.push(`  ... +${item.symbols.length - perFileLimit} more symbols`);
            }
            const block = lines.join("\n");
            const cost = block.length + 1;
            if (usedChars + cost > maxChars - reserveTail && filesIncluded > 0) {
                break;
            }
            blocks.push(block);
            includedFiles.push(item.file);
            usedChars += cost;
            filesIncluded++;
        }
        const truncated = filesIncluded < scored.length;
        if (truncated) {
            blocks.push(`... +${scored.length - filesIncluded} more files (use repo_map with path/focus)`);
        }
        return {
            map: blocks.join("\n"),
            files: includedFiles,
            filesIncluded,
            filesTotal: scored.length,
            truncated,
        };
    }
}
export const repoMapper = new RepoMapper();
