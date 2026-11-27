import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { detectGitBranches } from "../src/utils/index.js";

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
