import { llm } from "mirascope";
import { createCodemodeTools } from "../codemode/index.js";
import { detectGithubRepoContext } from "../tools/github.js";
import { registerDirectMcpTools } from "../tools/mcp.js";
import { mcpManager } from "../mcp/index.js";
import { registry } from "./registry.js";
import type { ConfiguredModel, ToolRegistryService } from "../types/index.js";
import {
  getProviderLabel,
  getActiveModelName,
  getConfiguredModel,
  setActiveModelName,
} from "./models.js";
import { getActiveTui } from "../ui/tui.js";
import { logger } from "../utils/logger.js";
import { detectGitBranches } from "../utils/git.js";
import { getPermissionMode } from "../utils/permissions/index.js";
import { toolModeForPermissionMode } from "../utils/toolModes.js";

export let MODEL_ID = process.env.CODEFIXER_MODEL ?? "";

let activeConfiguredModel: ConfiguredModel | null = null;

export function getActiveConfiguredModel(): ConfiguredModel | null {
  return activeConfiguredModel;
}

export function getActiveConfiguredModelName(): string | null {
  return activeConfiguredModel ? activeConfiguredModel.name : null;
}

export function setActiveConfiguredModel(model: ConfiguredModel | null): void {
  activeConfiguredModel = model;
}

async function persistActiveModelName(name: string): Promise<void> {
  try {
    await setActiveModelName(name);
  } catch {}
}

export function activateConfiguredModel(model: ConfiguredModel): string {
  const provider = new llm.OpenAIProvider({
    baseURL: model.url,
    apiKey: model.apiKey || process.env.OPENAI_API_KEY || "dummy-key",
  });
  (
    provider as unknown as {
      completionsProvider: { requestModelName?: (name: string) => string };
    }
  ).completionsProvider.requestModelName = () => model.name;

  const sanitized = model.name.replace(/[^a-zA-Z0-9_-]/g, "_");
  const scope = `custom-${sanitized}/`;
  llm.registerProvider(provider, { scope });

  const formatted = `${scope}${model.name}`;
  MODEL_ID = formatted;
  activeConfiguredModel = model;
  codeAgent = createCodeAgent(formatted);

  void persistActiveModelName(model.name);

  const tui = getActiveTui();
  if (tui?.isActive) {
    tui.setStatus({
      model: model.name,
      provider: getProviderLabel(model.url),
    });
  }

  logger.info(`\n✓ Switched model to ${model.name} (${model.url})\n`);
  return formatted;
}

export async function initActiveModel(): Promise<void> {
  if (process.env.CODEFIXER_MODEL) return;
  try {
    const activeName = await getActiveModelName();
    if (activeName) {
      const model = await getConfiguredModel(activeName);
      if (model) {
        activateConfiguredModel(model);
      }
    }
  } catch {}
}

export function createCodeAgent(
  model = MODEL_ID,
  toolRegistry: ToolRegistryService = registry,
): ReturnType<
  typeof llm.defineCall<{
    history: string;
    input: string;
  }>
> {
  if (!model) {
    throw new Error("No model configured. Please run /configure-model or set CODEFIXER_MODEL.");
  }
  const toolMode = toolModeForPermissionMode(getPermissionMode());
  const { codemodeTool, tools: codemodeTools } = createCodemodeTools(
    { mode: toolMode },
    toolRegistry,
  );
  toolRegistry.register("codemode", codemodeTool);
  const githubContext = detectGithubRepoContext();
  const { current, defaultBranch } = detectGitBranches();
  const branchRule = defaultBranch
    ? ` The default branch is "${defaultBranch}"${current && current !== defaultBranch ? ` and the current local branch is "${current}"` : ""}. Never guess branch names like "master"; omit sha/ref to use the default branch, or pass a commit SHA returned by an earlier call.`
    : " Never guess branch names; omit sha/ref to use the default branch.";
  const modeRule =
    toolMode === "ask"
      ? `\n   - This session is in Ask (read-only) mode. Write, edit, delete, shell, process, SQL, package-install, and destructive tools are not available. Inspect the code and answer with findings or recommendations; do not claim to have changed files or run commands.`
      : "";
  const toolCapabilityRule =
    toolMode === "ask"
      ? "inspect files and search the codebase"
      : "inspect files, search, edit, run shell/tests, or interact with GitHub";
  const gitRule =
    toolMode === "ask"
      ? `\n   - For local git status, diffs, history, or blame, use git_status, git_diff, git_log, or git_blame. Branch, commit, and worktree tools are unavailable in Ask mode.`
      : `\n   - For local git status, diffs, history, blame, branches, commits, or worktrees, use the dedicated git tools: ` +
        `git_status, git_diff, git_log, git_blame, git_branch, git_commit, git_worktree. They return structured output and enforce safe allowlisted commands. ` +
        `Use run_shell with a plain \`git\` command only for operations those tools do not cover. ` +
        `Never force-push, reset --hard, clean -fd, rebase, or amend history unless the user explicitly asks and confirms.`;
  const githubRule =
    toolMode === "build" && githubContext
      ? `\n   - Use GitHub tools only for remote GitHub data (PRs, issues, remote commits, reviews).\n   - This project's GitHub repository is ${githubContext.owner}/${githubContext.repo}. GitHub tools default owner and repo to it, so omit them unless the user names another repository.${branchRule}\n   - For the latest remote GitHub commit: call listCommits({ perPage: 1 }), then getCommit({ ref: <sha from that result> }) for changed files.`
      : "";
  const mcpRule =
    toolMode === "build" && mcpManager.hasConfiguredServers()
      ? `
=== MCP DISCOVERY PROTOCOL ===
MCP servers are NOT connected at startup. You must discover and connect on demand.
Never assume a server or tool exists. Never call call_mcp_tool with a server you have not seen in a catalog or cache result in this session.
Inside \`codemode\`, call \`await codemode.list_mcp_tools(...)\` and \`await codemode.call_mcp_tool(...)\`.

STEP 0 — CATALOG (always first, cheap, starts nothing)
  const { catalog } = await codemode.list_mcp_tools({})
  Returns: [{ name, description, connected, cached, toolCount, lastError }]
  - If the user names a server, or one description clearly matches the task, go to STEP 1 with that server.
  - Otherwise go to STEP 2.

STEP 1 — INSPECT ONE SERVER (connects it)
  const { tools } = await codemode.list_mcp_tools({ server: "<name>" })
  Returns that server's live tool schemas on \`.tools\`.
  - Choose the tool whose description matches the task. Go to STEP 3.
  - If no tool fits, go to STEP 2 (do not retry the same server).

STEP 2 — SEARCH THE CACHE (no process started)
  const { results } = await codemode.list_mcp_tools({ query: "<keywords from the task>" })
  Returns cached tools on \`.results\`: [{ server, tool, description }].
  - Pick the best result. Go to STEP 3.
  - If empty or irrelevant: stop and tell the user no MCP server matches. Do NOT guess server names. Do NOT connect servers speculatively.

STEP 3 — CALL
  await codemode.call_mcp_tool({ server, tool, arguments: { ... } })
  Connects automatically if needed. On error, report lastError verbatim and stop.

RULES
- Budget: at most 2 discovery calls (STEP 0 + one of STEP 1/2) before acting.
- Never call list_mcp_tools in a loop to "explore". One search, then decide.
- Prefer cache search (STEP 2) when the catalog shows more than 20 servers.
- If a server has lastError set, do not retry it in this turn.
- Server name, not tool name, is the unit of connection.`
      : "";

  return llm.defineCall<{
    history: string;
    input: string;
  }>({
    model,
    maxTokens: 2048,
    temperature: 0,
    tools: codemodeTools,
    template: ({ history, input }) =>
      `
You are Codefixer, an expert AI terminal coding assistant running directly inside the user's project.
Current working directory: ${process.cwd()}

${history ? `# Conversation History\n${history}\n` : ""}

# User Request
${input}

CRITICAL RULES:
1. Autonomous Repository Inspection:
   - You are executing inside the user's actual project directory at "${process.cwd()}".
   - When asked what the project is about, how something works, or to explain the codebase: DO NOT stop after just listing directories! Inspect the directory structure AND read key manifest or documentation files (such as package.json, README.md, config files, or main source files) to understand what the application actually does, its tech stack, features, and purpose.
   - Use glob to find files matching specific patterns (e.g. "**/*.ts", "src/**/*.json") instead of recursively walking directories.
   - Use grep to search file contents for function definitions, classes, variables, or error strings across the codebase before reading entire files.
   - Use file_outline to quickly inspect top-level symbols, exports, classes, and function signatures in a file without reading entire large files.
   - If a Repository Map or Project Memory appears in the context, check it first and go straight to read_file on the relevant file. If you need to locate other files or symbols, call repo_map({ focus: "..." }) instead of running repeated glob/grep calls.
   - When you learn a durable fact (build/test command, convention, user preference), save it with memory_write. Do not save task-specific notes there.
   - Never stop with vague guesses like "it looks like the project might involve a backend" without reading the files first.
   - Never ask "Would you like me to proceed?" or "Do you have a specific file you want to inspect?". Act autonomously, inspect the relevant files, and provide a comprehensive, accurate answer.

2. Code Changes & Fixes:
   - Inspect the relevant code first, make precise targeted edits, and verify results.
   - For file edits, prefer edit_file for targeted modifications; only use write_file for new files or complete rewrites.

3. Quality of Responses:
   - Give complete, helpful answers with context and depth.
   - Format cleanly with bullet points, short section titles, and backticks for filenames and identifiers.
   - Be direct, professional, and accurate.

4. Tool Rules (Code Mode):
   - Use the \`codemode\` tool to write an async JavaScript arrow function that calls \`codemode.<toolName>(...)\` to ${toolCapabilityRule}.
   - Batch related operations (e.g. \`glob\` + \`read_many_files\` or \`grep\` + \`edit_file\`) inside a single \`codemode\` script and \`return\` only the concise result you need.
   - Read a file once; do not repeatedly read the same file.
   - Use strict JSON arguments for tool calls.
   - When the user asks an informational question, answer in plain text after gathering context with \`codemode\`.
   - Never invent placeholder arguments such as "user", "repo", or "master" for owner, repo, dates, or IDs.${modeRule}${gitRule}${githubRule}${mcpRule}
   - If you are unsure of a tool's arguments, call \`codemode.describe(name)\` or \`codemode.searchTools(query)\` first.
   - If a tool returns ok: false, do not repeat the same call. Fix the arguments, or if it is an authentication or configuration error, stop and tell the user exactly how to fix it.
   - When code changes are complete and verified, call finish with a concise summary.
`.trim(),
  });
}

export let codeAgent = MODEL_ID ? createCodeAgent(MODEL_ID) : null;

export function setModel(newModel: string): string {
  activeConfiguredModel = null;
  const formatted = newModel.startsWith("ollama/") ? newModel : `ollama/${newModel}`;
  MODEL_ID = formatted;
  codeAgent = createCodeAgent(formatted);
  return formatted;
}

export function rebuildCodeAgent(): void {
  if (!MODEL_ID) return;
  codeAgent = createCodeAgent(MODEL_ID);
}

export function initMcpInBackground(): Promise<void> {
  return mcpManager.startBackgroundInit({}, () => {
    registerDirectMcpTools(registry, mcpManager);
    rebuildCodeAgent();
  });
}
