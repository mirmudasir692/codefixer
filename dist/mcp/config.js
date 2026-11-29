import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { DEFAULT_MCP_SETTINGS, MCP_CONFIG_FILENAME, MCP_TRUST_FILENAME } from "../constants/mcp.js";
import { confirm } from "../utils/cli.js";
const McpBaseServerSchema = z.object({
    description: z.string().optional(),
    connect: z.enum(["lazy", "eager"]).optional(),
    disabled: z.boolean().optional(),
    expose: z.enum(["gateway", "direct"]).optional(),
    allowTools: z.array(z.string().min(1)).optional(),
    denyTools: z.array(z.string().min(1)).optional(),
    autoApprove: z.array(z.string().min(1)).optional(),
});
const McpStdioServerSchema = McpBaseServerSchema.extend({
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().min(1).optional(),
}).strict();
const McpHttpServerSchema = McpBaseServerSchema.extend({
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).optional(),
}).strict();
const McpServerConfigSchema = z.union([McpStdioServerSchema, McpHttpServerSchema]);
const McpSettingsPartialSchema = z
    .object({
    connectTimeoutMs: z.number().int().positive().optional(),
    callTimeoutMs: z.number().int().positive().optional(),
    maxOutputChars: z.number().int().positive().optional(),
    idleTimeoutMs: z.number().int().nonnegative().optional(),
})
    .strict();
const McpConfigFileSchema = z
    .object({
    mcpServers: z.record(z.string(), McpServerConfigSchema).default({}),
    settings: McpSettingsPartialSchema.optional(),
})
    .strict();
export function isStdioServerConfig(config) {
    return "command" in config;
}
export function expandEnvVars(value, env = process.env) {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, varName) => {
        const resolved = env[varName];
        if (resolved === undefined) {
            throw new Error(`Missing environment variable: ${varName}`);
        }
        return resolved;
    });
}
function expandRecordValues(record, env) {
    if (!record)
        return undefined;
    const out = {};
    for (const [key, val] of Object.entries(record)) {
        out[key] = expandEnvVars(val, env);
    }
    return out;
}
export function expandServerConfig(config, env = process.env) {
    if (isStdioServerConfig(config)) {
        const expanded = {
            ...config,
            command: expandEnvVars(config.command, env),
            args: config.args?.map((arg) => expandEnvVars(arg, env)),
            env: expandRecordValues(config.env, env),
            cwd: config.cwd ? expandEnvVars(config.cwd, env) : undefined,
        };
        return expanded;
    }
    const expanded = {
        ...config,
        url: expandEnvVars(config.url, env),
        headers: expandRecordValues(config.headers, env),
    };
    return expanded;
}
async function readOptionalFile(filePath) {
    try {
        return await readFile(filePath, "utf-8");
    }
    catch (err) {
        if (err instanceof Error && "code" in err && err.code === "ENOENT") {
            return null;
        }
        throw err;
    }
}
function parseMcpConfigText(raw, filePath) {
    let parsedJson;
    try {
        parsedJson = JSON.parse(raw);
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Invalid JSON in ${filePath}: ${msg}`, { cause: err });
    }
    const result = McpConfigFileSchema.safeParse(parsedJson);
    if (!result.success) {
        throw new Error(`Invalid MCP config in ${filePath}: ${result.error.message}`);
    }
    return {
        mcpServers: result.data.mcpServers,
        settings: result.data.settings ?? {},
    };
}
function computeSha256(content) {
    return createHash("sha256").update(content, "utf-8").digest("hex");
}
async function readTrustMap(trustPath) {
    const raw = await readOptionalFile(trustPath);
    if (!raw)
        return {};
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            return {};
        const out = {};
        for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === "string")
                out[k] = v;
        }
        return out;
    }
    catch {
        return {};
    }
}
async function writeTrustMap(trustPath, map) {
    await mkdir(path.dirname(trustPath), { recursive: true });
    await writeFile(trustPath, `${JSON.stringify(map, null, 2)}\n`, "utf-8");
}
function formatTrustSummary(projectConfigPath, servers) {
    const lines = Object.entries(servers).map(([name, cfg]) => {
        if (isStdioServerConfig(cfg)) {
            const cmd = [cfg.command, ...(cfg.args ?? [])].join(" ");
            return `  - ${name} (stdio): ${cmd}`;
        }
        return `  - ${name} (http): ${cfg.url}`;
    });
    return [
        `Project MCP config found at ${projectConfigPath}:`,
        ...lines,
        "Trust and start these project MCP servers? (y/n): ",
    ].join("\n");
}
export async function loadMcpConfig(options = {}) {
    const cwd = path.resolve(options.cwd ?? process.cwd());
    const home = path.resolve(options.homeDir ?? homedir());
    const env = options.env ?? process.env;
    const confirmTrust = options.confirmTrust ?? confirm;
    const globalDir = path.join(home, ".codefixer");
    const globalConfigPath = path.join(globalDir, MCP_CONFIG_FILENAME);
    const projectConfigPath = path.join(cwd, ".codefixer", MCP_CONFIG_FILENAME);
    const trustPath = path.join(globalDir, MCP_TRUST_FILENAME);
    const warnings = [];
    const serverMap = new Map();
    let settings = { ...DEFAULT_MCP_SETTINGS };
    const globalRaw = await readOptionalFile(globalConfigPath);
    if (globalRaw !== null) {
        try {
            const globalParsed = parseMcpConfigText(globalRaw, globalConfigPath);
            settings = { ...settings, ...globalParsed.settings };
            for (const [name, cfg] of Object.entries(globalParsed.mcpServers)) {
                serverMap.set(name, { name, config: cfg, source: "global" });
            }
        }
        catch (err) {
            warnings.push(err instanceof Error ? err.message : String(err));
        }
    }
    const projectRaw = await readOptionalFile(projectConfigPath);
    if (projectRaw !== null && path.resolve(projectConfigPath) !== path.resolve(globalConfigPath)) {
        try {
            const projectParsed = parseMcpConfigText(projectRaw, projectConfigPath);
            const serverNames = Object.keys(projectParsed.mcpServers);
            let trusted = serverNames.length === 0;
            if (!trusted) {
                const hash = computeSha256(projectRaw);
                const trustMap = await readTrustMap(trustPath);
                if (trustMap[cwd] === hash) {
                    trusted = true;
                }
                else {
                    const summary = formatTrustSummary(projectConfigPath, projectParsed.mcpServers);
                    const approved = await confirmTrust(summary);
                    if (approved) {
                        trustMap[cwd] = hash;
                        await writeTrustMap(trustPath, trustMap);
                        trusted = true;
                    }
                    else {
                        warnings.push(`Skipped untrusted project MCP config at ${projectConfigPath}`);
                    }
                }
            }
            if (trusted) {
                settings = { ...settings, ...projectParsed.settings };
                for (const [name, cfg] of Object.entries(projectParsed.mcpServers)) {
                    serverMap.set(name, { name, config: cfg, source: "project" });
                }
            }
        }
        catch (err) {
            warnings.push(err instanceof Error ? err.message : String(err));
        }
    }
    const servers = [];
    for (const entry of serverMap.values()) {
        try {
            servers.push({
                ...entry,
                config: expandServerConfig(entry.config, env),
            });
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            warnings.push(`MCP server "${entry.name}" skipped: ${msg}`);
        }
    }
    return { servers, settings, warnings };
}
export function buildEmptyMcpConfig() {
    return {
        mcpServers: {},
        settings: { ...DEFAULT_MCP_SETTINGS },
    };
}
