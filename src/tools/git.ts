import { mkdir } from "node:fs/promises";
import path from "node:path";
import { llm } from "mirascope";
import { z } from "zod";
import type { JsonValue, PermissionRisk } from "../types/index.js";
import { WorktreeManager } from "../core/worktree.js";
import {
  assertInsideProject,
  errorMessage,
  getGitRoot,
  parseGitBlame,
  parseGitBranches,
  parseGitDiff,
  parseGitLog,
  parseGitStatus,
  parseGitWorktrees,
  requestApproval,
  runGit,
  sanitizeBranchName,
  sanitizePathspec,
  sanitizeRef,
  sanitizeWorktreeName,
} from "../utils/index.js";

const CWD_DESCRIPTION = "Repository directory relative to the project root";

interface ApprovalInput {
  tool: string;
  risk: PermissionRisk;
  title: string;
  target: string;
  details?: string[];
}

async function requireApproval(input: ApprovalInput): Promise<string | null> {
  const approval = await requestApproval({
    tool: input.tool,
    risk: input.risk,
    title: input.title,
    target: input.target,
    ...(input.details ? { details: input.details } : {}),
    deniedMessage: `User denied ${input.tool} permission.`,
  });

  return approval.allowed ? null : approval.reason;
}

function denied(reason: string): JsonValue {
  return { ok: false, denied: true, error: reason };
}

export const gitStatusTool = llm.defineTool({
  name: "git_status",
  description:
    "Show structured git status: current branch, upstream, ahead/behind counts, and staged, unstaged, untracked, and conflicted files. Prefer this over run_shell for `git status`.",
  validator: z.object({
    cwd: z.string().default(".").describe(CWD_DESCRIPTION),
    includeUntracked: z.boolean().default(true).describe("Include untracked files"),
  }),
  tool: async ({ cwd, includeUntracked }) => {
    const reason = await requireApproval({
      tool: "git_status",
      risk: "read",
      title: "Inspect git status",
      target: cwd,
    });
    if (reason) return denied(reason);

    try {
      const output = await runGit(["status", "--porcelain=v1", "-b"], { cwd });
      const status = parseGitStatus(output);
      if (!includeUntracked) status.untracked = [];
      return { ok: true, ...status, error: null } as unknown as JsonValue;
    } catch (err: unknown) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});

export const gitDiffTool = llm.defineTool({
  name: "git_diff",
  description:
    "Show structured git diff with per-file additions, deletions, binary detection, and unified patches. Prefer this over run_shell for `git diff`. Use paths to scope the diff and staged: true for the index.",
  validator: z.object({
    cwd: z.string().default(".").describe(CWD_DESCRIPTION),
    paths: z.array(z.string()).optional().describe("Optional file paths to diff"),
    staged: z.boolean().default(false).describe("Diff staged changes instead of the working tree"),
    context: z
      .number()
      .int()
      .min(0)
      .max(10)
      .default(3)
      .describe("Lines of context in the unified patch (0-10)"),
  }),
  tool: async ({ cwd, paths, staged, context }) => {
    const reason = await requireApproval({
      tool: "git_diff",
      risk: "read",
      title: staged ? "Inspect staged git diff" : "Inspect git diff",
      target: cwd,
      ...(paths?.length ? { details: [`paths: ${paths.join(", ")}`] } : {}),
    });
    if (reason) return denied(reason);

    try {
      const args = ["diff", "--no-ext-diff", "--no-color", "--no-renames", `--unified=${context}`];
      if (staged) args.push("--cached");
      args.push("--");
      for (const filePath of paths ?? []) {
        args.push(sanitizePathspec(filePath));
      }

      const output = await runGit(args, { cwd });
      const parsed = parseGitDiff(output);
      return { ok: true, ...parsed, staged, error: null } as unknown as JsonValue;
    } catch (err: unknown) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});

export const gitLogTool = llm.defineTool({
  name: "git_log",
  description:
    "Show structured git commit history (sha, short sha, author, date, subject). Prefer this over run_shell for `git log`. Defaults to HEAD; pass an explicit ref or paths to narrow the result.",
  validator: z.object({
    cwd: z.string().default(".").describe(CWD_DESCRIPTION),
    limit: z.number().int().min(1).max(100).default(10).describe("Maximum commits to return"),
    ref: z.string().optional().describe("Explicit commit SHA or ref (defaults to HEAD)"),
    paths: z.array(z.string()).optional().describe("Optional file paths to filter history"),
  }),
  tool: async ({ cwd, limit, ref, paths }) => {
    const reason = await requireApproval({
      tool: "git_log",
      risk: "read",
      title: "Inspect git log",
      target: cwd,
    });
    if (reason) return denied(reason);

    try {
      const args = [
        "log",
        "-n",
        String(limit),
        "--no-color",
        "--date=iso-strict",
        "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1e",
      ];
      args.push(ref ? sanitizeRef(ref) : "HEAD");
      if (paths?.length) {
        args.push("--");
        for (const filePath of paths) args.push(sanitizePathspec(filePath));
      }

      const output = await runGit(args, { cwd });
      return { ok: true, entries: parseGitLog(output), error: null } as unknown as JsonValue;
    } catch (err: unknown) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});

export const gitBlameTool = llm.defineTool({
  name: "git_blame",
  description:
    "Show structured git blame for a file or line range (line number, commit, author, date, content). Prefer this over run_shell for `git blame`.",
  validator: z.object({
    cwd: z.string().default(".").describe(CWD_DESCRIPTION),
    path: z.string().describe("File path relative to the repository root"),
    startLine: z.number().int().min(1).default(1).describe("First line to blame (1-indexed)"),
    lineCount: z
      .number()
      .int()
      .min(1)
      .max(200)
      .default(50)
      .describe("Maximum lines to return (1-200)"),
  }),
  tool: async ({ cwd, path: filePath, startLine, lineCount }) => {
    const reason = await requireApproval({
      tool: "git_blame",
      risk: "read",
      title: "Inspect git blame",
      target: cwd,
      details: [`path: ${filePath}`, `lines: ${startLine}-${startLine + lineCount - 1}`],
    });
    if (reason) return denied(reason);

    try {
      const endLine = startLine + lineCount - 1;
      const output = await runGit(
        [
          "blame",
          "--line-porcelain",
          "-L",
          `${startLine},${endLine}`,
          "--",
          sanitizePathspec(filePath),
        ],
        { cwd },
      );

      return {
        ok: true,
        path: filePath,
        lines: parseGitBlame(output),
        error: null,
      } as unknown as JsonValue;
    } catch (err: unknown) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});

export const gitBranchTool = llm.defineTool({
  name: "git_branch",
  description:
    "List branches, create a branch at HEAD, or switch branches. Prefer this over run_shell for `git branch` / `git switch`. Branch deletion is intentionally not supported.",
  validator: z.object({
    cwd: z.string().default(".").describe(CWD_DESCRIPTION),
    action: z.enum(["list", "create", "switch"]).default("list").describe("Branch operation"),
    name: z.string().optional().describe("Branch name for create/switch"),
    all: z.boolean().default(false).describe("Include remote branches when listing"),
  }),
  tool: async ({ cwd, action, name, all }) => {
    if (action !== "list" && !name) {
      return { ok: false, error: `Branch name is required for action "${action}".` };
    }

    const reason = await requireApproval({
      tool: "git_branch",
      risk: action === "list" ? "read" : "write",
      title: action === "list" ? "List git branches" : `${action} git branch`,
      target: cwd,
      ...(name ? { details: [`branch: ${name}`] } : {}),
    });
    if (reason) return denied(reason);

    try {
      if (action === "list") {
        const currentRaw = (await runGit(["branch", "--show-current"], { cwd })).trim();
        const current = currentRaw.length > 0 ? currentRaw : null;
        const args = [
          "for-each-ref",
          "--format=%(refname:short)\t%(upstream:short)\t%(objectname:short)\t%(subject)",
          "refs/heads",
        ];
        if (all) args.push("refs/remotes");

        const output = await runGit(args, { cwd });
        return {
          ok: true,
          ...parseGitBranches(output, current),
          error: null,
        } as unknown as JsonValue;
      }

      const branch = sanitizeBranchName(name ?? "");
      if (action === "create") {
        await runGit(["branch", branch], { cwd });
      } else {
        await runGit(["switch", branch], { cwd });
      }

      const currentRaw = (await runGit(["branch", "--show-current"], { cwd })).trim();
      return {
        ok: true,
        action,
        name: branch,
        current: currentRaw.length > 0 ? currentRaw : null,
        error: null,
      } as unknown as JsonValue;
    } catch (err: unknown) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});

export const gitCommitTool = llm.defineTool({
  name: "git_commit",
  description:
    "Create a git commit with an explicit message. Pass paths to commit only those files (recommended), or set includeAllStaged: true to commit the existing index. Never amends history, bypasses hooks, or pushes.",
  validator: z.object({
    cwd: z.string().default(".").describe(CWD_DESCRIPTION),
    message: z.string().min(1).max(2000).describe("Commit message"),
    paths: z
      .array(z.string())
      .optional()
      .describe(
        "Files to stage and commit (recommended). If omitted, includeAllStaged must be true",
      ),
    includeAllStaged: z
      .boolean()
      .default(false)
      .describe("Commit everything already staged in the index"),
  }),
  tool: async ({ cwd, message, paths, includeAllStaged }) => {
    const files = (paths ?? []).map(sanitizePathspec);
    if (files.length === 0 && !includeAllStaged) {
      return {
        ok: false,
        error:
          "Provide explicit paths to commit, or set includeAllStaged: true to commit the index.",
      };
    }

    const reason = await requireApproval({
      tool: "git_commit",
      risk: "write",
      title: "Create git commit",
      target: cwd,
      details: [
        `message: ${message}`,
        files.length > 0 ? `paths: ${files.join(", ")}` : "all staged changes",
      ],
    });
    if (reason) return denied(reason);

    try {
      if (files.length > 0) {
        await runGit(["add", "--", ...files], { cwd });
        await runGit(["commit", "-m", message, "--", ...files], { cwd });
      } else {
        await runGit(["commit", "-m", message], { cwd });
      }

      const sha = (await runGit(["rev-parse", "HEAD"], { cwd })).trim();
      const currentRaw = (await runGit(["branch", "--show-current"], { cwd })).trim();

      return {
        ok: true,
        sha,
        shortSha: sha.slice(0, 7),
        branch: currentRaw.length > 0 ? currentRaw : null,
        message,
        files,
        error: null,
      } as unknown as JsonValue;
    } catch (err: unknown) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});

export const gitWorktreeTool = llm.defineTool({
  name: "git_worktree",
  description:
    "Manage isolated git worktrees for risky edits. `list` shows worktrees; `add` creates one under .codefixer/worktrees with a new branch; `remove` deletes it only when clean unless force is set. Removal never touches unmanaged worktrees.",
  validator: z.object({
    cwd: z.string().default(".").describe(CWD_DESCRIPTION),
    action: z.enum(["list", "add", "remove"]).default("list").describe("Worktree operation"),
    name: z
      .string()
      .optional()
      .describe("Worktree name (required for add/remove; generated for add)"),
    branch: z.string().optional().describe("Branch for add (defaults to codefixer/<name>)"),
    base: z.string().optional().describe("Base commit or ref for add (defaults to HEAD)"),
    force: z.boolean().default(false).describe("Allow removal of a dirty worktree (destructive)"),
    deleteBranch: z
      .boolean()
      .default(false)
      .describe("Delete the worktree branch after removal (destructive)"),
  }),
  tool: async ({ cwd, action, name, branch, base, force, deleteBranch }) => {
    if (action === "list") {
      const reason = await requireApproval({
        tool: "git_worktree",
        risk: "read",
        title: "List git worktrees",
        target: cwd,
      });
      if (reason) return denied(reason);

      try {
        const repoRoot = await getGitRoot(cwd);
        const manager = new WorktreeManager(repoRoot);
        const output = await runGit(["worktree", "list", "--porcelain"], { cwd });
        return {
          ok: true,
          worktrees: parseGitWorktrees(output),
          managed: await manager.list(),
          error: null,
        } as unknown as JsonValue;
      } catch (err: unknown) {
        return { ok: false, error: errorMessage(err) };
      }
    }

    const worktreeName = sanitizeWorktreeName(name ?? `wt-${Date.now().toString(36)}`);

    if (action === "add") {
      try {
        const repoRoot = await getGitRoot(cwd);
        const manager = new WorktreeManager(repoRoot);
        const branchName = sanitizeBranchName(branch ?? `codefixer/${worktreeName}`);
        const baseRef = sanitizeRef(base ?? "HEAD");
        const worktreePath = manager.worktreePath(worktreeName);
        assertInsideProject(worktreePath);

        const reason = await requireApproval({
          tool: "git_worktree",
          risk: "write",
          title: "Create git worktree",
          target: cwd,
          details: [
            `name: ${worktreeName}`,
            `path: ${manager.relativeWorktreePath(worktreeName)}`,
            `branch: ${branchName}`,
            `base: ${baseRef}`,
          ],
        });
        if (reason) return denied(reason);

        const baseSha = (await runGit(["rev-parse", baseRef], { cwd })).trim();
        await mkdir(path.dirname(worktreePath), { recursive: true });
        await runGit(["worktree", "add", "-b", branchName, worktreePath, baseRef], { cwd });

        const record = {
          name: worktreeName,
          path: manager.relativeWorktreePath(worktreeName),
          branch: branchName,
          baseSha,
          createdAt: new Date().toISOString(),
        };
        await manager.add(record);

        return { ok: true, action: "add", ...record, error: null } as unknown as JsonValue;
      } catch (err: unknown) {
        return { ok: false, error: errorMessage(err) };
      }
    }

    let repoRoot: string;
    try {
      repoRoot = await getGitRoot(cwd);
    } catch (err: unknown) {
      return { ok: false, error: errorMessage(err) };
    }

    const manager = new WorktreeManager(repoRoot);
    const record = await manager.get(worktreeName);
    if (!record) {
      return {
        ok: false,
        error: `Worktree "${worktreeName}" is not managed by Codefixer. Use action "list" to see known worktrees.`,
      };
    }

    const worktreePath = manager.resolveRecordPath(record);
    assertInsideProject(worktreePath);

    const risk: PermissionRisk = force || deleteBranch ? "destructive" : "write";
    const reason = await requireApproval({
      tool: "git_worktree",
      risk,
      title: "Remove git worktree",
      target: worktreePath,
      details: [
        `name: ${record.name}`,
        `branch: ${record.branch}`,
        ...(force ? ["force: dirty worktree will be discarded"] : []),
        ...(deleteBranch ? ["deleteBranch: branch will be deleted"] : []),
      ],
    });
    if (reason) return denied(reason);

    try {
      const listOutput = await runGit(["worktree", "list", "--porcelain"], { cwd });
      const known = parseGitWorktrees(listOutput).some(
        (worktree) => path.resolve(worktree.path) === path.resolve(worktreePath),
      );
      if (!known) {
        await manager.remove(worktreeName);
        return {
          ok: false,
          error: `Worktree "${worktreeName}" no longer exists in git; removed stale manifest entry.`,
        };
      }

      const statusOutput = (await runGit(["status", "--porcelain"], { cwd: worktreePath })).trim();
      if (statusOutput.length > 0 && !force) {
        return {
          ok: false,
          error:
            `Worktree "${worktreeName}" has uncommitted changes. Commit them, or set force: true ` +
            "to discard the worktree.",
          changedFiles: statusOutput.split("\n").map((line) => line.slice(3).trim()),
        };
      }

      const removeArgs = ["worktree", "remove"];
      if (force) removeArgs.push("--force");
      removeArgs.push(worktreePath);
      await runGit(removeArgs, { cwd });

      const branchName = sanitizeBranchName(record.branch);
      if (deleteBranch) {
        await runGit(["branch", "-D", branchName], { cwd });
      }

      await manager.remove(worktreeName);

      return {
        ok: true,
        action: "remove",
        name: record.name,
        branch: branchName,
        forced: force,
        deletedBranch: deleteBranch,
        error: null,
      } as unknown as JsonValue;
    } catch (err: unknown) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});
