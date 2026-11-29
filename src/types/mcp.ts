import type { JSONSchema7 } from "json-schema";

export type McpTransportType = "stdio" | "http" | "sse";

export type McpExposeMode = "gateway" | "direct";

export type McpConnectionState = "idle" | "connecting" | "connected" | "failed" | "disabled";

export type McpConfigSource = "global" | "project";

export interface McpServerBaseConfig {
  disabled?: boolean;
  expose?: McpExposeMode;
  allowTools?: string[];
  denyTools?: string[];
  autoApprove?: string[];
}

export interface McpStdioServerConfig extends McpServerBaseConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpHttpServerConfig extends McpServerBaseConfig {
  url: string;
  headers?: Record<string, string>;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export interface McpSettings {
  connectTimeoutMs: number;
  callTimeoutMs: number;
  maxOutputChars: number;
}

export interface McpConfigFile {
  mcpServers: Record<string, McpServerConfig>;
  settings: McpSettings;
}

export interface McpResolvedServer {
  name: string;
  config: McpServerConfig;
  source: McpConfigSource;
}

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolInfo {
  server: string;
  name: string;
  description: string;
  inputSchema: JSONSchema7;
  annotations?: McpToolAnnotations;
}

export interface McpServerStatus {
  name: string;
  transport: McpTransportType;
  state: McpConnectionState;
  toolCount: number;
  error: string | null;
  source: McpConfigSource;
  expose: McpExposeMode;
}
