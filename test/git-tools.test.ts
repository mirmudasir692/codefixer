import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { registry } from "../src/core/registry.js";
import "../src/tools/index.js";
import { configurePermissions, resetPermissions } from "../src/utils/permissions/index.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const result = (await execFileAsync("git", args, {
    cwd,
    encoding: "utf-8",
  })) as { stdout: string; stderr: string };
  return result.stdout.trim();
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function asRecord(result: unknown): Record<string, unknown> {
  assert.ok(result && typeof result === "object", "expected a tool result object");
  return result as Record<string, unknown>;
}

function asArray<T>(value: unknown): T[] {
  assert.ok(Array.isArray(value), "expected an array");
  return value as T[];
}

describe("git tools", () => {
  let repoRoot: string;
  let repoCwd: string;

  beforeEach(async () => {
    repoRoot = path.join(
      process.cwd(),
      "test",
      `.tmp-git-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    await mkdir(repoRoot, { recursive: true });
    repoCwd = path.relative(process.cwd(), repoRoot);

    await git(repoRoot, ["init", "-q", "-b", "main"]);
    await git(repoRoot, ["config", "user.email", "test@example.com"]);
    await git(repoRoot, ["config", "user.name", "Test User"]);
    await writeFile(path.join(repoRoot, "a.txt"), "one\n", "utf-8");
    await writeFile(path.join(repoRoot, "b.txt"), "two\n", "utf-8");
    await git(repoRoot, ["add", "a.txt", "b.txt"]);
    await git(repoRoot, ["commit", "-qm", "initial commit"]);

    configurePermissions({ mode: "yolo" });
  });

  afterEach(async () => {
    resetPermissions();
    await rm(repoRoot, { recursive: true, force: true });
  });

  test("git_status returns branch and grouped changes", async () => {
    await writeFile(path.join(repoRoot, "a.txt"), "ONE\n", "utf-8");
    await writeFile(path.join(repoRoot, "c.txt"), "new\n", "utf-8");

    const result = asRecord(await registry.execute("git_status", { cwd: repoCwd }));
    assert.equal(result.ok, true);
    assert.equal(result.branch, "main");

    const unstaged = asArray<{ path: string }>(result.unstaged);
    const untracked = asArray<string>(result.untracked);
    assert.ok(unstaged.some((change) => change.path === "a.txt"));
    assert.ok(untracked.includes("c.txt"));
  });

  test("git_diff returns structured per-file changes", async () => {
    await writeFile(path.join(repoRoot, "a.txt"), "ONE\n", "utf-8");

    const result = asRecord(await registry.execute("git_diff", { cwd: repoCwd }));
    assert.equal(result.ok, true);
    assert.equal(result.staged, false);

    const files = asArray<{ path: string; additions: number; deletions: number }>(result.files);
    const file = files.find((entry) => entry.path === "a.txt");
    assert.ok(file, "expected a.txt in the diff");
    assert.equal(file.additions, 1);
    assert.equal(file.deletions, 1);
  });

  test("git_log returns structured commits", async () => {
    const result = asRecord(await registry.execute("git_log", { cwd: repoCwd }));
    assert.equal(result.ok, true);

    const entries = asArray<{ subject: string; sha: string }>(result.entries);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].subject, "initial commit");
    assert.equal(entries[0].sha.length, 40);
  });

  test("git_blame returns line metadata", async () => {
    const result = asRecord(
      await registry.execute("git_blame", { cwd: repoCwd, path: "a.txt", lineCount: 1 }),
    );
    assert.equal(result.ok, true);

    const lines = asArray<{ line: number; content: string; author: string }>(result.lines);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].line, 1);
    assert.equal(lines[0].content, "one");
    assert.equal(lines[0].author, "Test User");
  });

  test("git_branch lists the current branch", async () => {
    const result = asRecord(await registry.execute("git_branch", { cwd: repoCwd, action: "list" }));
    assert.equal(result.ok, true);
    assert.equal(result.current, "main");

    const branches = asArray<{ name: string; current: boolean }>(result.branches);
    assert.ok(branches.some((branch) => branch.name === "main" && branch.current));
  });

  test("git_branch creates and switches branches", async () => {
    const created = asRecord(
      await registry.execute("git_branch", {
        cwd: repoCwd,
        action: "create",
        name: "feature",
      }),
    );
    assert.equal(created.ok, true);

    const listed = asRecord(await registry.execute("git_branch", { cwd: repoCwd, action: "list" }));
    const branches = asArray<{ name: string }>(listed.branches);
    assert.ok(branches.some((branch) => branch.name === "feature"));

    const switched = asRecord(
      await registry.execute("git_branch", {
        cwd: repoCwd,
        action: "switch",
        name: "feature",
      }),
    );
    assert.equal(switched.ok, true);
    assert.equal(switched.current, "feature");
  });

  test("git_commit commits only explicit paths", async () => {
    await writeFile(path.join(repoRoot, "a.txt"), "ONE\n", "utf-8");
    await writeFile(path.join(repoRoot, "b.txt"), "TWO\n", "utf-8");

    const result = asRecord(
      await registry.execute("git_commit", {
        cwd: repoCwd,
        message: "only a",
        paths: ["a.txt"],
      }),
    );
    assert.equal(result.ok, true);
    assert.equal(typeof result.sha, "string");

    const status = await git(repoRoot, ["status", "--porcelain"]);
    assert.match(status, /b\.txt/);
    assert.doesNotMatch(status, /a\.txt/);

    const committedFiles = await git(repoRoot, ["show", "--name-only", "--format=", "HEAD"]);
    assert.equal(committedFiles, "a.txt");
  });

  test("git_commit includeAllStaged commits the index", async () => {
    await writeFile(path.join(repoRoot, "a.txt"), "ONE\n", "utf-8");
    await writeFile(path.join(repoRoot, "b.txt"), "TWO\n", "utf-8");
    await git(repoRoot, ["add", "a.txt", "b.txt"]);

    const result = asRecord(
      await registry.execute("git_commit", {
        cwd: repoCwd,
        message: "both files",
        includeAllStaged: true,
      }),
    );
    assert.equal(result.ok, true);

    const committed = await git(repoRoot, ["show", "--name-only", "--format=", "HEAD"]);
    assert.deepEqual(committed.split("\n").sort(), ["a.txt", "b.txt"]);
  });

  test("git_commit requires explicit paths or includeAllStaged", async () => {
    const result = asRecord(
      await registry.execute("git_commit", { cwd: repoCwd, message: "nothing" }),
    );
    assert.equal(result.ok, false);
    assert.match(String(result.error), /explicit paths/i);
  });

  test("git_commit denies in read-only mode", async () => {
    configurePermissions({ mode: "read-only" });
    await writeFile(path.join(repoRoot, "a.txt"), "ONE\n", "utf-8");

    const result = asRecord(
      await registry.execute("git_commit", {
        cwd: repoCwd,
        message: "blocked",
        paths: ["a.txt"],
      }),
    );
    assert.equal(result.ok, false);
    assert.equal(result.denied, true);
    assert.match(String(result.error), /read-only/i);
  });

  test("git tools reject flag-like refs and paths", async () => {
    const diff = asRecord(await registry.execute("git_diff", { cwd: repoCwd, paths: ["--force"] }));
    assert.equal(diff.ok, false);
    assert.match(String(diff.error), /command flag/i);

    const log = asRecord(await registry.execute("git_log", { cwd: repoCwd, ref: "--oneline" }));
    assert.equal(log.ok, false);
    assert.match(String(log.error), /Invalid git ref/i);
  });

  test("git_worktree add/list/remove lifecycle and dirty guard", async () => {
    const added = asRecord(
      await registry.execute("git_worktree", {
        cwd: repoCwd,
        action: "add",
        name: "wt-test",
        base: "HEAD",
      }),
    );
    assert.equal(added.ok, true);
    assert.equal(added.branch, "codefixer/wt-test");
    assert.equal(added.path, ".codefixer/worktrees/wt-test");

    const worktreePath = path.join(repoRoot, ".codefixer", "worktrees", "wt-test");
    assert.equal(await exists(worktreePath), true);

    const listed = asRecord(
      await registry.execute("git_worktree", { cwd: repoCwd, action: "list" }),
    );
    assert.equal(listed.ok, true);
    const managed = asArray<{ name: string }>(listed.managed);
    assert.ok(managed.some((record) => record.name === "wt-test"));

    await writeFile(path.join(worktreePath, "dirty.txt"), "dirty\n", "utf-8");
    const blocked = asRecord(
      await registry.execute("git_worktree", {
        cwd: repoCwd,
        action: "remove",
        name: "wt-test",
      }),
    );
    assert.equal(blocked.ok, false);
    assert.match(String(blocked.error), /uncommitted changes/i);
    assert.deepEqual(blocked.changedFiles, ["dirty.txt"]);

    await rm(path.join(worktreePath, "dirty.txt"), { force: true });
    const removed = asRecord(
      await registry.execute("git_worktree", {
        cwd: repoCwd,
        action: "remove",
        name: "wt-test",
      }),
    );
    assert.equal(removed.ok, true);
    assert.equal(await exists(worktreePath), false);
  });

  test("git_worktree force removes a dirty worktree", async () => {
    const added = asRecord(
      await registry.execute("git_worktree", {
        cwd: repoCwd,
        action: "add",
        name: "wt-force",
        base: "HEAD",
      }),
    );
    assert.equal(added.ok, true);

    const worktreePath = path.join(repoRoot, ".codefixer", "worktrees", "wt-force");
    await writeFile(path.join(worktreePath, "dirty.txt"), "dirty\n", "utf-8");

    const removed = asRecord(
      await registry.execute("git_worktree", {
        cwd: repoCwd,
        action: "remove",
        name: "wt-force",
        force: true,
        deleteBranch: true,
      }),
    );
    assert.equal(removed.ok, true);
    assert.equal(removed.forced, true);
    assert.equal(removed.deletedBranch, true);
    assert.equal(await exists(worktreePath), false);
  });

  test("git_worktree remove refuses unmanaged worktrees", async () => {
    const result = asRecord(
      await registry.execute("git_worktree", {
        cwd: repoCwd,
        action: "remove",
        name: "does-not-exist",
      }),
    );
    assert.equal(result.ok, false);
    assert.match(String(result.error), /not managed/i);
  });
});
