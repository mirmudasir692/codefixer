import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { writeFile, rm, mkdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { MemoryStore } from "../src/core/memory.js";
import { RepoMapper } from "../src/core/repomap.js";
import { buildProjectContext } from "../src/core/projectContext.js";

describe("ProjectContext", () => {
  let tempDir: string;
  const origMode = process.env.CODEFIXER_CONTEXT;
  const origTokens = process.env.CODEFIXER_CONTEXT_TOKENS;

  beforeEach(async () => {
    tempDir = path.join(
      os.tmpdir(),
      `codefixer_ctx_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    );
    await mkdir(path.join(tempDir, "src"), { recursive: true });
    await writeFile(path.join(tempDir, "src", "index.ts"), "export function main() {}\n", "utf-8");
    delete process.env.CODEFIXER_CONTEXT;
    delete process.env.CODEFIXER_CONTEXT_TOKENS;
  });

  afterEach(async () => {
    if (origMode === undefined) delete process.env.CODEFIXER_CONTEXT;
    else process.env.CODEFIXER_CONTEXT = origMode;
    if (origTokens === undefined) delete process.env.CODEFIXER_CONTEXT_TOKENS;
    else process.env.CODEFIXER_CONTEXT_TOKENS = origTokens;
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {}
  });

  test("renders memory and repo map within budget and honors off mode", async () => {
    const memory = new MemoryStore(tempDir);
    await memory.add("commands", "npm test");
    const mapper = new RepoMapper(tempDir);

    const ctx = await buildProjectContext({ memory, mapper, force: true });
    assert.ok(ctx.includes("# Project Memory"));
    assert.ok(ctx.includes("npm test"));
    assert.ok(ctx.includes("# Repository Map"));
    assert.ok(ctx.includes("src/index.ts"));

    process.env.CODEFIXER_CONTEXT = "off";
    const offCtx = await buildProjectContext({ memory, mapper, force: true });
    assert.equal(offCtx, "");
  });
});
