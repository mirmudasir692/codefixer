import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { writeFile, readFile, rm, mkdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { MemoryStore } from "../src/core/memory.js";

describe("MemoryStore", () => {
  let tempDir: string;
  let store: MemoryStore;

  beforeEach(async () => {
    tempDir = path.join(
      os.tmpdir(),
      `codefixer_mem_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    );
    await mkdir(tempDir, { recursive: true });
    store = new MemoryStore(tempDir);
  });

  afterEach(async () => {
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {}
  });

  test("add, list, update, search, and remove round-trip", async () => {
    const id1 = await store.add("commands", "npm test runs node test runner");
    const id2 = await store.add("conventions", "Use zod for tool schemas");

    const all = await store.list();
    assert.equal(all.length, 2);

    const cmds = await store.list("commands");
    assert.equal(cmds.length, 1);
    assert.equal(cmds[0].id, id1);

    const updated = await store.update(id2, "Use zod v4 for tool schemas");
    assert.equal(updated, true);

    const hits = await store.search("zod v4");
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, id2);

    const removed = await store.remove(id1);
    assert.equal(removed, true);
    assert.equal((await store.list()).length, 1);
  });

  test("preserves unrecognized hand-edited lines", async () => {
    await store.add("facts", "Project uses TypeScript");
    const filePath = store.getFilePath();
    const current = await readFile(filePath, "utf-8");
    await writeFile(filePath, `${current}\nCustom note: keep me\n`, "utf-8");

    await store.add("commands", "npm run build");
    const after = await readFile(filePath, "utf-8");
    assert.ok(after.includes("Custom note: keep me"));
  });

  test("rejects duplicate entries and secret-like strings", async () => {
    await store.add("conventions", "Use strict TypeScript");
    await assert.rejects(() => store.add("conventions", "  use   strict typescript "));
    await assert.rejects(() => store.add("facts", "token is sk-1234567890abcdef123456"));
    await assert.rejects(() => store.add("facts", "ghp_1234567890abcdef1234567890abcdef"));
  });

  test("render respects maxChars at entry boundaries", async () => {
    await store.add("commands", "npm test");
    await store.add("conventions", "Prefer small single-purpose functions across all modules");
    await store.add("facts", "Entry point is src/index.ts and CLI uses readline");

    const rendered = await store.render(60);
    assert.ok(rendered.length <= 60);
    assert.ok(rendered.includes("npm test"));
  });
});
