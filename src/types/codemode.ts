import type { CallTools, MirascopeTool } from "./tools.js";

/**
 * Two tool surfaces:
 * - `ask`   – read-only inspection. Only explicitly read-only tools are advertised.
 * - `build` – full surface. Core tools are listed in the prompt; specialized tools are
 *             still callable and discoverable via `searchTools` / `describe`.
 */
export type ToolMode = "ask" | "build";

export interface LocalVmExecutorOptions {
  timeoutMs?: number;
  maxLogs?: number;
}

export type CodemodeToolHook = (
  toolName: string,
  args: unknown,
  stage: "before" | "after",
  result?: unknown,
) => void;

export interface CreateCodemodeBundleOptions {
  timeoutMs?: number;
  mode?: ToolMode;
}

export interface CodemodeBundle {
  codemodeTool: MirascopeTool;
  tools: CallTools;
}
