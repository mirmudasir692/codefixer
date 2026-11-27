import type { CallTools, MirascopeTool } from "./tools.js";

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
}

export interface CodemodeBundle {
  codemodeTool: MirascopeTool;
  tools: CallTools;
}
