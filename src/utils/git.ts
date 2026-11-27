import { execFileSync } from "node:child_process";
import type { GitBranchInfo } from "../types/index.js";

function runGit(args: string[], cwd: string): string | null {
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
  const current = runGit(["branch", "--show-current"], cwd);
  const remoteHead = runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd);
  const defaultBranch = remoteHead ? remoteHead.replace(/^origin\//, "") : current;
  return { current, defaultBranch };
}
