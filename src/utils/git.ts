import { execFile, execFileSync } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type {
  GitBlameLine,
  GitBranchInfo,
  GitBranchSummary,
  GitDiffFile,
  GitDiffResult,
  GitLogEntry,
  GitStatusResult,
  GitWorktreeInfo,
} from "../types/index.js";
import { assertInsideProject } from "./path.js";
import { truncate } from "./format.js";

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_DIFF_PATCH_CHARS = 12_000;
const MAX_DIFF_TOTAL_CHARS = 40_000;

const ALLOWED_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "blame",
  "branch",
  "commit",
  "worktree",
  "add",
  "switch",
  "for-each-ref",
  "rev-parse",
  "symbolic-ref",
]);

export interface RunGitOptions {
  cwd?: string;
  rootDir?: string;
  timeoutMs?: number;
  maxBuffer?: number;
}

export class GitCommandError extends Error {
  public readonly exitCode: number | null;
  public readonly stderr: string;

  constructor(message: string, exitCode: number | null = null, stderr = "") {
    super(message);
    this.name = "GitCommandError";
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

function runGitSync(args: string[], cwd: string): string | null {
  try {
    const out = execFileSync("git", args, {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

export function detectGitBranches(cwd = process.cwd()): GitBranchInfo {
  const current = runGitSync(["branch", "--show-current"], cwd);
  const remoteHead = runGitSync(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd);
  const defaultBranch = remoteHead ? remoteHead.replace(/^origin\//, "") : current;
  return { current, defaultBranch };
}

/**
 * Run an allowlisted git command with argv arrays (never a shell string).
 * All paths are resolved inside the project root unless an explicit rootDir is given.
 */
export async function runGit(args: string[], options: RunGitOptions = {}): Promise<string> {
  if (args.length === 0) {
    throw new GitCommandError("No git arguments were provided.");
  }

  const subcommand = args[0];
  if (!ALLOWED_SUBCOMMANDS.has(subcommand)) {
    throw new GitCommandError(`Git subcommand "${subcommand}" is not allowed.`);
  }

  const cwd = assertInsideProject(options.cwd ?? ".", options.rootDir ?? process.cwd());

  try {
    const result = (await execFileAsync("git", args, {
      cwd,
      encoding: "utf-8",
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
      windowsHide: true,
    })) as { stdout: string; stderr: string };

    return result.stdout;
  } catch (err: unknown) {
    const execErr = err as { code?: number | string; stderr?: string; message?: string } | null;
    const stderr = (execErr?.stderr ?? "").toString().trim();
    const exitCode = typeof execErr?.code === "number" ? execErr.code : null;
    const detail = stderr || execErr?.message || "git command failed";
    throw new GitCommandError(`git ${args[0]} failed: ${detail}`, exitCode, stderr);
  }
}

export async function getGitRoot(cwd = ".", rootDir: string = process.cwd()): Promise<string> {
  const output = await runGit(["rev-parse", "--show-toplevel"], { cwd, rootDir });
  const root = output.trim();
  if (!root) {
    throw new Error(`Not inside a git repository: ${cwd}`);
  }
  assertInsideProject(root, rootDir);
  return root;
}

export function sanitizePathspec(input: string): string {
  const cleaned = input.replace(/\\/g, "/").trim();
  if (!cleaned) {
    throw new Error("Path must not be empty.");
  }
  if (cleaned.startsWith("-")) {
    throw new Error(`Path "${input}" looks like a command flag.`);
  }
  if (path.posix.isAbsolute(cleaned)) {
    throw new Error(`Absolute paths are not allowed: ${input}`);
  }
  if (cleaned.includes("\0")) {
    throw new Error("NUL bytes are not allowed in paths.");
  }
  if (cleaned.split("/").some((segment) => segment === "..")) {
    throw new Error(`Parent traversal is not allowed: ${input}`);
  }
  return cleaned;
}

const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export function sanitizeRef(input: string): string {
  const ref = input.trim();
  if (!REF_PATTERN.test(ref) || ref.includes("..") || ref.endsWith("/")) {
    throw new Error(`Invalid git ref: "${input}".`);
  }
  if (ref.endsWith(".lock") || ref.endsWith(".")) {
    throw new Error(`Invalid git ref: "${input}".`);
  }
  return ref;
}

export function sanitizeBranchName(input: string): string {
  const branch = input.trim();
  if (
    !REF_PATTERN.test(branch) ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock")
  ) {
    throw new Error(`Invalid branch name: "${input}".`);
  }
  return branch;
}

const WORKTREE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function sanitizeWorktreeName(input: string): string {
  const name = input.trim();
  if (!WORKTREE_NAME_PATTERN.test(name) || name.includes("..")) {
    throw new Error(
      `Invalid worktree name "${input}". Use letters, numbers, dots, underscores, or dashes (max 64 chars).`,
    );
  }
  return name;
}

export function parseGitStatus(output: string): GitStatusResult {
  const result: GitStatusResult = {
    branch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
  };

  for (const line of output.split("\n")) {
    if (!line) continue;

    if (line.startsWith("## ")) {
      const header = line.slice(3);
      const noCommits = header.match(/^No commits yet on (.+)$/);
      if (noCommits) {
        result.branch = noCommits[1];
        continue;
      }

      const match = header.match(/^(.*?)(?:\.\.\.(.+?))?(?: \[(.+?)\])?$/);
      if (!match) continue;

      result.branch = match[1] === "HEAD (no branch)" ? null : match[1];
      result.upstream = match[2] ?? null;

      if (match[3]) {
        const ahead = match[3].match(/ahead (\d+)/);
        const behind = match[3].match(/behind (\d+)/);
        if (ahead) result.ahead = Number(ahead[1]);
        if (behind) result.behind = Number(behind[1]);
      }
      continue;
    }

    if (line.startsWith("?? ")) {
      result.untracked.push(line.slice(3).trim());
      continue;
    }

    if (line.length < 3) continue;

    const index = line[0] ?? " ";
    const worktree = line[1] ?? " ";
    let remaining = line.slice(3);
    let originalPath: string | undefined;

    const renameMarker = remaining.indexOf(" -> ");
    if (renameMarker !== -1) {
      originalPath = remaining.slice(0, renameMarker).trim();
      remaining = remaining.slice(renameMarker + 4).trim();
    }

    const change = {
      path: remaining,
      status: `${index}${worktree}`,
      index,
      worktree,
      ...(originalPath ? { originalPath } : {}),
    };

    const conflicted =
      index === "U" ||
      worktree === "U" ||
      (index === "A" && worktree === "A") ||
      (index === "D" && worktree === "D");

    if (conflicted) {
      result.conflicted.push(remaining);
      continue;
    }

    if (index !== " " && index !== "?") result.staged.push(change);
    if (worktree !== " ") result.unstaged.push(change);
  }

  return result;
}

function splitDiffChunks(output: string): string[] {
  const chunks: string[] = [];
  let current: string[] = [];

  for (const line of output.split("\n")) {
    if (line.startsWith("diff --git ")) {
      if (current.length > 0) chunks.push(current.join("\n"));
      current = [line];
    } else if (current.length > 0) {
      current.push(line);
    }
  }

  if (current.length > 0) chunks.push(current.join("\n"));
  return chunks;
}

function parseDiffFilePath(chunk: string): { path: string; oldPath: string | null } {
  const lines = chunk.split("\n");
  const header = lines[0] ?? "";
  const headerMatch = header.match(/^diff --git (?:"a\/(.*?)"|a\/(.*?)) (?:"b\/(.*?)"|b\/(.*?))$/);

  let oldPath: string | null = (headerMatch?.[1] ?? headerMatch?.[2] ?? "").trim() || null;
  let nextPath: string | null = (headerMatch?.[3] ?? headerMatch?.[4] ?? "").trim() || null;

  for (const line of lines) {
    if (line.startsWith("--- ")) {
      const value = line.slice(4).trim();
      oldPath = value === "/dev/null" ? null : value.replace(/^a\//, "").replace(/^"|"$/g, "");
    } else if (line.startsWith("+++ ")) {
      const value = line.slice(4).trim();
      nextPath = value === "/dev/null" ? null : value.replace(/^b\//, "").replace(/^"|"$/g, "");
    }
  }

  return { path: nextPath ?? oldPath ?? "", oldPath };
}

export function parseGitDiff(output: string): GitDiffResult {
  const files: GitDiffFile[] = [];

  for (const chunk of splitDiffChunks(output)) {
    const { path: filePath, oldPath } = parseDiffFilePath(chunk);
    const lines = chunk.split("\n");
    let additions = 0;
    let deletions = 0;

    for (const line of lines) {
      if (line.startsWith("+++") || line.startsWith("---")) continue;
      if (line.startsWith("+")) additions++;
      else if (line.startsWith("-")) deletions++;
    }

    const binary = /^(Binary files .* differ|GIT binary patch)$/m.test(chunk);
    const truncated = chunk.length > MAX_DIFF_PATCH_CHARS;

    files.push({
      path: filePath,
      oldPath,
      additions,
      deletions,
      binary,
      patch: truncate(chunk, MAX_DIFF_PATCH_CHARS),
      truncated,
    });
  }

  const patch = truncate(output, MAX_DIFF_TOTAL_CHARS);
  return {
    files,
    staged: false,
    patch,
    truncated: patch.length < output.length || files.some((file) => file.truncated),
  };
}

export function parseGitLog(output: string): GitLogEntry[] {
  return output
    .split("\x1e")
    .map((record) => record.trim())
    .filter(Boolean)
    .flatMap((record) => {
      const fields = record.split("\x1f");
      if (fields.length < 6) return [];
      const [sha, shortSha, author, authorEmail, date, subject] = fields;
      return [
        {
          sha: sha.trim(),
          shortSha: shortSha.trim(),
          author: author.trim(),
          authorEmail: authorEmail.trim(),
          date: date.trim(),
          subject: subject.trim(),
        },
      ];
    });
}

export function parseGitBlame(output: string): GitBlameLine[] {
  const result: GitBlameLine[] = [];
  let sha = "";
  let lineNumber = 0;
  let author = "";
  let date = "";

  for (const line of output.split("\n")) {
    const header = line.match(/^([0-9a-f]{40}) \d+ (\d+)(?: \d+)?$/);
    if (header) {
      sha = header[1];
      lineNumber = Number(header[2]);
      author = "";
      date = "";
      continue;
    }

    if (line.startsWith("author ")) {
      author = line.slice(7);
      continue;
    }

    if (line.startsWith("author-time ")) {
      const seconds = Number(line.slice(12));
      if (Number.isFinite(seconds)) {
        date = new Date(seconds * 1000).toISOString();
      }
      continue;
    }

    if (line.startsWith("\t")) {
      result.push({
        line: lineNumber,
        sha,
        shortSha: sha.slice(0, 7),
        author,
        date,
        content: line.slice(1),
      });
    }
  }

  return result;
}

export function parseGitBranches(output: string, current: string | null): GitBranchSummary {
  const branches = output
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const [name = "", upstream = "", sha = "", ...subjectParts] = line.split("\t");
      const branchName = name.trim();
      return {
        name: branchName,
        current: branchName === current,
        upstream: upstream.trim() || null,
        sha: sha.trim(),
        subject: subjectParts.join("\t").trim(),
      };
    });

  return { current, branches };
}

export function parseGitWorktrees(output: string): GitWorktreeInfo[] {
  const result: GitWorktreeInfo[] = [];
  let current: GitWorktreeInfo | null = null;

  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) result.push(current);
      current = {
        path: line.slice(9).trim(),
        head: null,
        branch: null,
        bare: false,
        detached: false,
        locked: false,
        prunable: false,
      };
      continue;
    }

    if (!current) continue;

    if (line.startsWith("HEAD ")) current.head = line.slice(5).trim();
    else if (line.startsWith("branch ")) {
      current.branch = line
        .slice(7)
        .trim()
        .replace(/^refs\/heads\//, "");
    } else if (line === "bare") current.bare = true;
    else if (line === "detached") current.detached = true;
    else if (line.startsWith("locked")) current.locked = true;
    else if (line.startsWith("prunable")) current.prunable = true;
  }

  if (current) result.push(current);
  return result;
}
