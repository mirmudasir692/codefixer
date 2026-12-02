import test from "node:test";
import assert from "node:assert/strict";
import { greet } from "../src/greet.mjs";

test("greet formats name", () => {
  assert.equal(greet("Alice"), "Hello, Alice!");
});

test("greet defaults when empty", () => {
  assert.equal(greet(""), "Hello, world!");
});
