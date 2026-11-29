import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionStore } from "../src/core/sessionStore.js";

describe("SessionStore", () => {
  let tempDir: string;
  let store: SessionStore;

  beforeEach(async () => {
    tempDir = path.join(
      os.tmpdir(),
      `codefixer_session_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    );
    await mkdir(tempDir, { recursive: true });
    store = new SessionStore(tempDir);
  });

  afterEach(async () => {
    store.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  test("creates, lists, renames, and deletes sessions", () => {
    const s1 = store.createSession({ id: "ses_alpha_1", model: "qwen2.5:7b" });
    const s2 = store.createSession({ id: "ses_beta_2", title: "Custom Title" });

    assert.equal(s1.id, "ses_alpha_1");
    assert.equal(s1.title, null);
    assert.equal(s2.title, "Custom Title");

    const byPrefix = store.getSession("ses_alpha");
    assert.equal(byPrefix?.id, "ses_alpha_1");

    assert.equal(store.renameSession("ses_alpha_1", "Renamed Alpha"), true);
    assert.equal(store.getSession("ses_alpha_1")?.title, "Renamed Alpha");

    const listed = store.listSessions();
    assert.equal(listed.length, 2);

    assert.equal(store.deleteSession("ses_beta_2"), true);
    assert.equal(store.getSession("ses_beta_2"), null);
    assert.equal(store.listSessions().length, 1);
  });

  test("appends history entries, auto-titles, and formats history text", () => {
    const session = store.createSession({ id: "ses_chat_1" });

    store.appendEntry(session.id, {
      messageIndex: 1,
      role: "user",
      content: "Explain how repomap works",
    });
    store.appendEntry(session.id, {
      messageIndex: 1,
      role: "assistant",
      content: "Repomap scans TypeScript files.",
      toolRounds: 2,
    });
    store.appendEntry(session.id, {
      messageIndex: 1,
      role: "system",
      content: "(user undid the last change: src/foo.ts)",
    });

    const updated = store.getSession(session.id);
    assert.equal(updated?.title, "Explain how repomap works");
    assert.equal(store.getLastMessageIndex(session.id), 1);

    const entries = store.getEntries(session.id);
    assert.equal(entries.length, 3);
    assert.equal(entries[1].toolRounds, 2);

    const fullText = store.getHistoryText(session.id);
    assert.ok(fullText.includes("User: Explain how repomap works"));
    assert.ok(
      fullText.includes("Assistant: Repomap scans TypeScript files.\n(used 2 tool round(s))"),
    );
    assert.ok(fullText.includes("(user undid the last change: src/foo.ts)"));

    const truncated = store.getHistoryText(session.id, 30);
    assert.equal(truncated.length, 30);
  });

  test("persists sessions across SessionStore instances and cascades deletes", () => {
    const session = store.createSession({ id: "ses_persist_1" });
    store.appendEntry(session.id, {
      messageIndex: 1,
      role: "user",
      content: "First turn",
    });
    store.close();

    const reopened = new SessionStore(tempDir);
    try {
      const loaded = reopened.getSession("ses_persist_1");
      assert.ok(loaded);
      assert.equal(reopened.getEntries("ses_persist_1").length, 1);
      assert.equal(reopened.listSessions()[0].messageCount, 1);

      assert.equal(reopened.deleteSession("ses_persist_1"), true);
      assert.equal(reopened.getEntries("ses_persist_1").length, 0);
    } finally {
      reopened.close();
    }
  });
});
