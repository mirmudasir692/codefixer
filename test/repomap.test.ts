import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { writeFile, rm, mkdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { RepoMapper } from "../src/core/repomap.js";

describe("RepoMapper", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = path.join(
      os.tmpdir(),
      `codefixer_repo_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    );
    await mkdir(path.join(tempDir, "src"), { recursive: true });
    await mkdir(path.join(tempDir, "node_modules", "pkg"), { recursive: true });

    await writeFile(
      path.join(tempDir, "src", "core.ts"),
      "export function coreHelper() { return 1; }\nexport class CoreEngine {}\n",
      "utf-8",
    );
    await writeFile(
      path.join(tempDir, "src", "a.ts"),
      'import { coreHelper } from "./core.js";\nexport function runA() { return coreHelper(); }\n',
      "utf-8",
    );
    await writeFile(
      path.join(tempDir, "src", "b.ts"),
      'import { coreHelper } from "./core.js";\nexport function runB() { return coreHelper(); }\n',
      "utf-8",
    );
    await writeFile(
      path.join(tempDir, "node_modules", "pkg", "index.ts"),
      "export const ignored = true;\n",
      "utf-8",
    );
  });

  afterEach(async () => {
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {}
  });

  test("ranks imported target first, excludes ignored dirs, and uses cache", async () => {
    const mapper = new RepoMapper(tempDir);
    const first = await mapper.buildMap({ maxTokens: 1000 });
    assert.equal(first.filesTotal, 3);
    assert.ok(!first.map.includes("node_modules"));
    assert.ok(first.map.startsWith("src/core.ts"));
    assert.equal(mapper.getParseCount(), 3);

    const second = await mapper.buildMap({ maxTokens: 1000 });
    assert.equal(second.filesIncluded, 3);
    assert.equal(mapper.getParseCount(), 3);

    await writeFile(
      path.join(tempDir, "src", "core.ts"),
      "export function updatedHelper() { return 2; }\n",
      "utf-8",
    );
    mapper.invalidate("src/core.ts");
    const third = await mapper.buildMap({ maxTokens: 1000 });
    assert.ok(third.map.includes("updatedHelper"));
    assert.equal(mapper.getParseCount(), 4);
  });

  test("respects tight token budget and truncates cleanly", async () => {
    for (let i = 0; i < 10; i++) {
      await writeFile(
        path.join(tempDir, "src", `extra_${i}.ts`),
        `export function extraFunctionNumber${i}(paramOne: string, paramTwo: number) { return paramOne + paramTwo; }\n`,
        "utf-8",
      );
    }
    const mapper = new RepoMapper(tempDir);
    const res = await mapper.buildMap({ maxTokens: 100 });
    assert.ok(res.map.length <= 420);
    assert.equal(res.truncated, true);
    assert.ok(res.map.includes("more files"));
  });
});
