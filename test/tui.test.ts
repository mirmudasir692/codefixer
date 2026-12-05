import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { decodeKittyInput } from "../src/ui/tui.js";

describe("Kitty keyboard protocol decoding", () => {
  test("leaves legacy input untouched", () => {
    assert.equal(decodeKittyInput("hello\r"), "hello\r");
    assert.equal(decodeKittyInput("\x1b[A"), "\x1b[A");
    assert.equal(decodeKittyInput("\x1b[1;5A"), "\x1b[1;5A");
  });

  test("distinguishes Enter from Shift+Enter", () => {
    assert.equal(decodeKittyInput("\x1b[13u"), "\r");
    assert.equal(decodeKittyInput("\x1b[13;2u"), "\n");
    assert.equal(decodeKittyInput("\x1b[13;2:1u"), "\n");
  });

  test("decodes common control keys", () => {
    assert.equal(decodeKittyInput("\x1b[9u"), "\t");
    assert.equal(decodeKittyInput("\x1b[127u"), "\x7f");
    assert.equal(decodeKittyInput("\x1b[27u"), "\x1b");
    assert.equal(decodeKittyInput("\x1b[99;5u"), "\x03");
    assert.equal(decodeKittyInput("\x1b[117;5u"), "\x15");
    assert.equal(decodeKittyInput("\x1b[65;5u"), "\x01");
  });

  test("decodes mixed sequences in a single chunk", () => {
    assert.equal(decodeKittyInput("\x1b[97u\x1b[13;2u\x1b[98u"), "a\nb");
  });
});
