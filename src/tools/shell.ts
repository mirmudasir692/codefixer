import { llm } from "mirascope";
import { z } from "zod";
import type { JsonValue } from "../types/index.js";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import {
  assertInsideProject,
  truncate,
  errorMessage,
  isDestructiveCommand,
  requestApproval,
} from "../utils/index.js";

const execAsync = promisify(exec);

export const runShellTool = llm.defineTool({
  name: "run_shell",
  description: "Run a shell command. Use to run tests, builds, or check output.",
  validator: z.object({
    command: z.string().describe("Command to run"),
    cwd: z.string().default(".").describe("Working directory"),
  }),
  tool: async ({ command, cwd }): Promise<JsonValue> => {
    let resolvedCwd: string;
    try {
      resolvedCwd = assertInsideProject(cwd);
    } catch (err: unknown) {
      return {
        ok: false,
        command,
        stdout: null,
        stderr: null,
        exitCode: null,
        error: errorMessage(err),
      };
    }

    const approval = await requestApproval({
      tool: "run_shell",
      risk: isDestructiveCommand(command) ? "destructive" : "exec",
      title: "Run shell command",
      target: cwd,
      details: [`$ ${command}`, `cwd: ${cwd}`],
      deniedMessage: "User denied shell permission.",
    });

    if (!approval.allowed) {
      return {
        ok: false,
        denied: true,
        command,
        stdout: null,
        stderr: null,
        exitCode: null,
        error: approval.reason,
      };
    }

    try {
      const { stdout, stderr } = await execAsync(command, {
        cwd: resolvedCwd,
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
      });
      return {
        ok: true,
        command,
        stdout: truncate(stdout),
        stderr: truncate(stderr),
        exitCode: 0,
        error: null,
      };
    } catch (err: unknown) {
      const execErr = err as { stdout?: string; stderr?: string; code?: number } | null;
      return {
        ok: false,
        command,
        stdout: truncate(execErr?.stdout ?? ""),
        stderr: truncate(execErr?.stderr ?? errorMessage(err)),
        exitCode: typeof execErr?.code === "number" ? execErr.code : 1,
        error: errorMessage(err),
      };
    }
  },
});
