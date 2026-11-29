import type { McpSettings } from "../types/mcp.js";

export const MCP_CONFIG_FILENAME = "mcp.json";
export const MCP_TRUST_FILENAME = "mcp-trust.json";
export const MCP_CACHE_FILENAME = "mcp-cache.json";
export const MCP_CLIENT_NAME = "codefixer";
export const MCP_CLIENT_VERSION = "0.1.0";

export const DEFAULT_MCP_SETTINGS: McpSettings = {
  connectTimeoutMs: 15_000,
  callTimeoutMs: 60_000,
  maxOutputChars: 20_000,
  idleTimeoutMs: 600_000,
};
