export interface GitBranchInfo {
  current: string | null;
  defaultBranch: string | null;
}

export interface GitFileChange {
  path: string;
  status: string;
  index: string;
  worktree: string;
  originalPath?: string;
}

export interface GitStatusResult {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: GitFileChange[];
  unstaged: GitFileChange[];
  untracked: string[];
  conflicted: string[];
}

export interface GitDiffFile {
  path: string;
  oldPath: string | null;
  additions: number;
  deletions: number;
  binary: boolean;
  patch: string;
  truncated: boolean;
}

export interface GitDiffResult {
  files: GitDiffFile[];
  staged: boolean;
  patch: string;
  truncated: boolean;
}

export interface GitLogEntry {
  sha: string;
  shortSha: string;
  author: string;
  authorEmail: string;
  date: string;
  subject: string;
}

export interface GitBlameLine {
  line: number;
  sha: string;
  shortSha: string;
  author: string;
  date: string;
  content: string;
}

export interface GitBranchEntry {
  name: string;
  current: boolean;
  upstream: string | null;
  sha: string;
  subject: string;
}

export interface GitBranchSummary {
  current: string | null;
  branches: GitBranchEntry[];
}

export interface GitWorktreeInfo {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
}

export interface GitWorktreeRecord {
  name: string;
  path: string;
  branch: string;
  baseSha: string | null;
  createdAt: string;
}
