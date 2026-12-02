import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { buildDiff } from "../src/utils/diff.js";

describe("buildDiff", () => {
  test("returns an empty diff for identical content", () => {
    const diff = buildDiff("a.txt", "one\ntwo\n", "one\ntwo\n");
    assert.equal(diff.unified, "");
    assert.equal(diff.added, 0);
    assert.equal(diff.removed, 0);
    assert.equal(diff.truncated, false);
  });

  test("reports added and removed lines", () => {
    const diff = buildDiff("a.txt", "one\ntwo\n", "one\nTWO\n");
    assert.equal(diff.removed, 1);
    assert.equal(diff.added, 1);
    assert.match(diff.unified, /^-two$/m);
    assert.match(diff.unified, /^\+TWO$/m);
    assert.match(diff.unified, /^@@ /m);
    assert.match(diff.unified, /^--- a\/a\.txt$/m);
    assert.match(diff.unified, /^\+\+\+ b\/a\.txt$/m);
  });

  test("treats an empty before as a new file", () => {
    const diff = buildDiff("new.txt", "", "a\nb\n");
    assert.equal(diff.added, 2);
    assert.equal(diff.removed, 0);
    assert.match(diff.unified, /^\+a$/m);
    assert.match(diff.unified, /^\+b$/m);
  });

  test("treats an empty after as a deleted file", () => {
    const diff = buildDiff("old.txt", "a\nb\n", "");
    assert.equal(diff.added, 0);
    assert.equal(diff.removed, 2);
    assert.match(diff.unified, /^-a$/m);
    assert.match(diff.unified, /^-b$/m);
  });

  test("truncates large diffs", () => {
    const before = Array.from({ length: 50 }, (_, index) => `line ${index}`).join("\n");
    const after = Array.from({ length: 50 }, (_, index) => `changed ${index}`).join("\n");
    const diff = buildDiff("a.txt", before, after, { maxLines: 10 });
    assert.equal(diff.truncated, true);
    assert.ok(diff.added > 0);
    assert.ok(diff.removed > 0);
    assert.match(diff.unified, /diff truncated/);
  });

  test("keeps only nearby context lines", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n");
    const after = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "CHANGED"].join("\n");
    const diff = buildDiff("a.txt", before, after, { context: 1 });
    assert.match(diff.unified, /^-j$/m);
    assert.match(diff.unified, /^\+CHANGED$/m);
    assert.doesNotMatch(diff.unified, /^ a$/m);
  });
});
