import type { ToolMode } from "../types/codemode.js";
import type { PermissionMode } from "../types/permissions.js";

export type { ToolMode };

/**
 * Tools that are safe to advertise in Ask / read-only mode. Anything not listed here is
 * hidden by default, including MCP, GitHub, delegation, and every mutating tool.
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  // Filesystem & repository inspection
  "list_directory",
  "read_file",
  "read_many_files",
  "tree",
  "glob",
  "grep",
  "file_outline",
  "file_info",
  "diff_files",
  "repo_map",
  // Code intelligence (read-only queries)
  "semantic_search",
  "list_definitions",
  "find_references",
  "get_diagnostics",
  "hover_info",
  "go_to_implementation",
  // Durable memory reads
  "todo_read",
  "memory_read",
  // Read-only git inspection
  "git_status",
  "git_diff",
  "git_log",
  "git_blame",
  // Environment / network reads
  "env_info",
  "list_processes",
  "web_search",
  "web_fetch",
  "browser_open",
  "browser_screenshot",
  "browser_console_logs",
  // Direct control tools (also excluded from codemode descriptors separately)
  "finish",
  "ask_user",
  "notify_user",
]);

/**
 * Tools always shown in the Build-mode prompt. Everything else stays callable but is only
 * discoverable through `searchTools` / `describe`, which keeps the prompt small.
 */
export const CORE_TOOLS: ReadonlySet<string> = new Set([
  "list_directory",
  "read_file",
  "read_many_files",
  "glob",
  "grep",
  "file_outline",
  "repo_map",
  "edit_file",
  "write_file",
  "multi_edit",
  "apply_patch",
  "run_shell",
  "run_tests",
  "get_diagnostics",
  "git_status",
  "git_diff",
  "finish",
]);

export function toolModeForPermissionMode(mode: PermissionMode): ToolMode {
  return mode === "read-only" ? "ask" : "build";
}

export function isToolAllowedInMode(name: string, mode: ToolMode): boolean {
  if (mode === "build") return true;
  return READ_ONLY_TOOLS.has(name);
}

export function isCoreTool(name: string): boolean {
  return CORE_TOOLS.has(name);
}
