import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  Tui,
  decodeKittyInput,
  decodeMouseWheel,
  isPasteLikeChunk,
  normalizePastedText,
} from "../src/ui/tui.js";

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

describe("paste handling", () => {
  test("normalizes CRLF and strips one trailing newline", () => {
    assert.equal(normalizePastedText("line one\r\nline two\r\n"), "line one\nline two");
    assert.equal(normalizePastedText("a\nb\n\n"), "a\nb\n");
  });

  test("strips ANSI escapes and control characters", () => {
    assert.equal(normalizePastedText("a\x1b[31mb\x00c"), "abc");
  });

  test("detects multiline chunks but not a plain Enter key", () => {
    assert.equal(isPasteLikeChunk("\r"), false);
    assert.equal(isPasteLikeChunk("hello\r"), false);
    assert.equal(isPasteLikeChunk("\x1b[A"), false);
    assert.equal(isPasteLikeChunk("line 1\nline 2"), true);
    assert.equal(isPasteLikeChunk("line 1\rline 2"), true);
    assert.equal(isPasteLikeChunk("line 1\nline 2\n"), true);
  });
});

describe("pending approvals", () => {
  test("cancelPendingApprovals resolves open prompts without allowing a tool", async () => {
    const tui = new Tui();
    const confirm = tui.confirm("Allow?");
    const choice = tui.confirmChoice("Allow?");

    tui.cancelPendingApprovals();

    assert.equal(await confirm, false);
    assert.equal(await choice, "no");
  });
});

describe("mouse wheel decoding", () => {
  test("maps SGR wheel events to scroll ticks", () => {
    assert.equal(decodeMouseWheel("\x1b[<64;10;5M"), 1);
    assert.equal(decodeMouseWheel("\x1b[<65;10;5M"), -1);
    assert.equal(decodeMouseWheel("\x1b[<64;10;5M\x1b[<64;10;5M"), 2);
  });

  test("ignores non-wheel mouse events", () => {
    assert.equal(decodeMouseWheel("\x1b[<0;10;5M"), 0);
    assert.equal(decodeMouseWheel("plain text"), 0);
  });
});
