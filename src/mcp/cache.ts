import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { MCP_CACHE_FILENAME } from "../constants/mcp.js";
import type { McpCacheFile, McpCachedToolMatch, McpToolInfo } from "../types/mcp.js";

export function getMcpCachePath(homeDir = homedir()): string {
  return path.join(path.resolve(homeDir), ".codefixer", MCP_CACHE_FILENAME);
}

export async function loadMcpCache(homeDir = homedir()): Promise<McpCacheFile> {
  const cachePath = getMcpCachePath(homeDir);
  try {
    const raw = await readFile(cachePath, "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as McpCacheFile;
  } catch {
    return {};
  }
}

export async function saveMcpCache(cache: McpCacheFile, homeDir = homedir()): Promise<void> {
  const cachePath = getMcpCachePath(homeDir);
  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(cachePath, `${JSON.stringify(cache, null, 2)}\n`, "utf-8");
}

export function searchMcpCache(
  cache: McpCacheFile,
  query: string,
  allowedServers?: Set<string>,
): McpCachedToolMatch[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  if (terms.length === 0) return [];

  const matches: McpCachedToolMatch[] = [];
  for (const [serverName, entry] of Object.entries(cache)) {
    if (allowedServers && !allowedServers.has(serverName)) continue;
    if (!entry || !Array.isArray(entry.tools)) continue;

    for (const tool of entry.tools) {
      const hay = `${serverName} ${tool.name} ${tool.description ?? ""}`.toLowerCase();
      if (terms.every((term) => hay.includes(term))) {
        matches.push({
          server: serverName,
          tool: tool.name,
          description: tool.description ?? "",
        });
      }
    }
  }
  return matches;
}

export async function updateServerMcpCache(
  cache: McpCacheFile,
  serverName: string,
  tools: McpToolInfo[],
  description: string | undefined,
  homeDir = homedir(),
): Promise<McpCacheFile> {
  const next: McpCacheFile = {
    ...cache,
    [serverName]: {
      updatedAt: new Date().toISOString(),
      ...(description ? { description } : {}),
      tools,
    },
  };
  await saveMcpCache(next, homeDir);
  return next;
}
