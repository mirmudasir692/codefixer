import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { resolveModeToggle } from "../src/utils/commands.js";

describe("resolveModeToggle", () => {
  test("turbo toggles and accepts on/off aliases", () => {
    assert.equal(resolveModeToggle("default", "", "turbo"), "yolo");
    assert.equal(resolveModeToggle("yolo", "", "turbo"), "default");
    assert.equal(resolveModeToggle("default", "on", "turbo"), "yolo");
    assert.equal(resolveModeToggle("yolo", "off", "turbo"), "default");
    assert.equal(resolveModeToggle("default", "yolo", "turbo"), "yolo");
    assert.equal(resolveModeToggle("yolo", "normal", "turbo"), "default");
  });

  test("review-command uses approval-oriented inverse semantics", () => {
    assert.equal(resolveModeToggle("default", "", "review"), "yolo");
    assert.equal(resolveModeToggle("yolo", "", "review"), "default");
    assert.equal(resolveModeToggle("yes", "", "review"), "default");
    assert.equal(resolveModeToggle("yolo", "on", "review"), "default");
    assert.equal(resolveModeToggle("default", "off", "review"), "yolo");
    assert.equal(resolveModeToggle("default", "yolo", "review"), "yolo");
    assert.equal(resolveModeToggle("yolo", "default", "review"), "default");
  });

  test("rejects unknown arguments", () => {
    assert.equal(resolveModeToggle("default", "maybe", "turbo"), null);
    assert.equal(resolveModeToggle("default", "maybe", "review"), null);
  });
});
