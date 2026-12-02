import { llm } from "mirascope";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import {
  createGithubTools,
  GITHUB_WRITE_TOOLS,
  PRESET_TOOLS,
  type GithubTool,
  type GithubToolPreset,
  type GithubToolsContext,
} from "@github-tools/sdk";
import type { z } from "zod";
import type { MirascopeTool } from "../types/index.js";
import { errorMessage, formatToolArgs, requestApproval } from "../utils/index.js";

const execFileAsync = promisify(execFile);

const DEFAULT_PRESETS: GithubToolPreset[] = ["code-review", "pr-author"];

/**
 * Parse a GitHub `owner` and `repo` from an HTTPS or SSH git remote URL.
 */
export function parseGithubRemoteUrl(remoteUrl: string): { owner: string; repo: string } | null {
  const trimmed = remoteUrl.trim();
  const match = trimmed.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  if (!match) return null;
  const [, owner, repo] = match;
  if (!owner || !repo) return null;
  return { owner, repo };
}

/**
 * Detect `{ owner, repo }` from the local `origin` git remote when running inside a GitHub repo.
 */
export function detectGithubRepoContext(cwd = process.cwd()): GithubToolsContext | undefined {
  try {
    const remoteUrl = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    });
    const parsed = parseGithubRemoteUrl(remoteUrl);
    return parsed ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve a GitHub token lazily from `GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth token`.
 */
export async function resolveCodefixerGithubToken(): Promise<string> {
  const envToken = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  if (envToken) return envToken;

  try {
    const { stdout } = await execFileAsync("gh", ["auth", "token"], { timeout: 5000 });
    const ghToken = stdout.trim();
    if (ghToken) return ghToken;
  } catch {
    // Fall through to explicit error message below.
  }

  throw new Error(
    "GitHub authentication required: set GITHUB_TOKEN or GH_TOKEN, or run `gh auth login`.",
  );
}

/**
 * Parse `CODEFIXER_GITHUB_PRESET` (comma-separated) into valid `@github-tools/sdk` presets.
 */
export function resolveGithubPresets(
  raw = process.env.CODEFIXER_GITHUB_PRESET,
): GithubToolPreset[] {
  if (!raw?.trim()) return DEFAULT_PRESETS;
  const valid = new Set(Object.keys(PRESET_TOOLS));
  const parsed = raw
    .split(",")
    .map((p) => p.trim())
    .filter((p): p is GithubToolPreset => valid.has(p));
  return parsed.length > 0 ? parsed : DEFAULT_PRESETS;
}

export type CreateCodefixerGithubToolsOptions = {
  preset?: GithubToolPreset | GithubToolPreset[];
  context?: GithubToolsContext;
  token?: string | (() => Promise<string>);
  requireApproval?: boolean;
};

/**
 * Build Mirascope-compatible tools from `@github-tools/sdk` pre-built tool definitions.
 */
export function createCodefixerGithubTools(
  options: CreateCodefixerGithubToolsOptions = {},
): Record<string, MirascopeTool> {
  const preset = options.preset ?? resolveGithubPresets();
  const context = options.context ?? detectGithubRepoContext();
  const token = options.token ?? resolveCodefixerGithubToken;
  const requireApproval = options.requireApproval ?? true;

  const sdkTools = createGithubTools({
    token,
    preset,
    context,
    requireApproval: false, // Write approval is enforced via Codefixer's confirm() prompt.
  }) as Record<string, GithubTool>;

  const mirascopeTools: Record<string, MirascopeTool> = {};

  for (const [name, sdkTool] of Object.entries(sdkTools)) {
    if (!sdkTool?.execute || !sdkTool.inputSchema) continue;

    const isWriteTool = Object.hasOwn(GITHUB_WRITE_TOOLS, name);
    const executeSdk = sdkTool.execute;

    const description = typeof sdkTool.description === "string" ? sdkTool.description : name;

    mirascopeTools[name] = llm.defineTool({
      name,
      description,
      validator: sdkTool.inputSchema as z.ZodType,
      tool: async (args) => {
        if (requireApproval && isWriteTool) {
          const preview = formatToolArgs((args ?? {}) as Record<string, unknown>);
          const approval = await requestApproval({
            tool: `github:${name}`,
            risk: "write",
            title: `GitHub ${name}`,
            details: [preview || "(no args)"],
            deniedMessage: `User denied permission for GitHub write tool '${name}'.`,
          });

          if (!approval.allowed) {
            return { ok: false, denied: true, error: approval.reason };
          }
        }

        try {
          return await executeSdk(args, { toolCallId: name, messages: [], context: undefined });
        } catch (err: unknown) {
          return { ok: false, error: errorMessage(err) };
        }
      },
    });
  }

  return mirascopeTools;
}

export const githubTools = createCodefixerGithubTools();
