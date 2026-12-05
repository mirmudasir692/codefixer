import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  detectGitBranches,
  parseGitDiff,
  parseGitLog,
  parseGitStatus,
  sanitizeBranchName,
  sanitizePathspec,
  sanitizeRef,
} from "../src/utils/index.js";

describe("detectGitBranches", () => {
  test("detects current and default branch in this repository", () => {
    const { current, defaultBranch } = detectGitBranches();
    assert.equal(typeof current, "string");
    assert.equal(typeof defaultBranch, "string");
    assert.notEqual(defaultBranch, "");
  });

  test("returns nulls outside a git repository", () => {
    assert.deepEqual(detectGitBranches("/"), { current: null, defaultBranch: null });
  });
});

describe("git argument validation", () => {
  test("rejects flag-like and escaping pathspecs", () => {
    assert.throws(() => sanitizePathspec("--force"), /command flag/i);
    assert.throws(() => sanitizePathspec("../secret"), /Parent traversal/i);
    assert.throws(() => sanitizePathspec("/etc/passwd"), /Absolute paths/i);
    assert.throws(() => sanitizePathspec("src\0/file.ts"), /NUL bytes/i);
    assert.equal(sanitizePathspec("src\\core\\file.ts"), "src/core/file.ts");
  });

  test("rejects unsafe refs and branch names", () => {
    assert.throws(() => sanitizeRef("--oneline"), /Invalid git ref/i);
    assert.throws(() => sanitizeRef("HEAD~1"), /Invalid git ref/i);
    assert.throws(() => sanitizeRef("main..dev"), /Invalid git ref/i);
    assert.throws(() => sanitizeBranchName("bad branch"), /Invalid branch name/i);
    assert.equal(sanitizeRef("main"), "main");
    assert.equal(sanitizeBranchName("codefixer/feature-1"), "codefixer/feature-1");
  });
});

describe("git output parsers", () => {
  test("parses porcelain status with tracking info", () => {
    const status = parseGitStatus(
      ["## main...origin/main [ahead 2, behind 1]", " M a.txt", "M  b.txt", "?? c.txt"].join("\n"),
    );

    assert.equal(status.branch, "main");
    assert.equal(status.upstream, "origin/main");
    assert.equal(status.ahead, 2);
    assert.equal(status.behind, 1);
    assert.deepEqual(
      status.staged.map((change) => change.path),
      ["b.txt"],
    );
    assert.deepEqual(
      status.unstaged.map((change) => change.path),
      ["a.txt"],
    );
    assert.deepEqual(status.untracked, ["c.txt"]);
  });

  test("parses multi-file diffs", () => {
    const diff = parseGitDiff(
      [
        "diff --git a/a.txt b/a.txt",
        "--- a/a.txt",
        "+++ b/a.txt",
        "@@ -1 +1,2 @@",
        "-old",
        "+new",
        "+added",
        "diff --git a/b.bin b/b.bin",
        "Binary files a/b.bin and b/b.bin differ",
      ].join("\n"),
    );

    assert.equal(diff.files.length, 2);
    assert.equal(diff.files[0].path, "a.txt");
    assert.equal(diff.files[0].additions, 2);
    assert.equal(diff.files[0].deletions, 1);
    assert.equal(diff.files[1].path, "b.bin");
    assert.equal(diff.files[1].binary, true);
  });

  test("parses delimiter-based git log output", () => {
    const record = [
      "a".repeat(40),
      "aaaaaaa",
      "Test User",
      "test@example.com",
      "2026-01-01T00:00:00+00:00",
      "initial commit",
    ].join("\x1f");

    const entries = parseGitLog(`${record}\x1e`);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].subject, "initial commit");
    assert.equal(entries[0].author, "Test User");
    assert.equal(entries[0].sha.length, 40);
  });
});
