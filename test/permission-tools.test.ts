import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { access, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { registry } from "../src/core/registry.js";
import "../src/tools/index.js";
import { configurePermissions, resetPermissions } from "../src/utils/permissions/index.js";

interface DenialResult {
  ok: boolean;
  denied?: boolean;
  error?: string;
}

function asDenial(result: unknown): DenialResult {
  assert.ok(result && typeof result === "object", "expected a tool result object");
  return result as DenialResult;
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function tempPath(name: string): string {
  return path.join("test", `.tmp-permission-${process.pid}-${Date.now()}-${name}`);
}

beforeEach(() => {
  configurePermissions({ mode: "read-only" });
});

afterEach(async () => {
  resetPermissions();
});

describe("read-only permission mode", () => {
  test("denies write_file without creating the file", async () => {
    const filePath = tempPath("write.txt");

    const result = asDenial(
      await registry.execute("write_file", { path: filePath, content: "should not exist" }),
    );

    assert.equal(result.ok, false);
    assert.equal(result.denied, true);
    assert.match(result.error ?? "", /read-only/i);
    assert.equal(await exists(filePath), false);
  });

  test("denies delete_file without removing the file", async () => {
    const filePath = tempPath("keep.txt");
    await import("node:fs/promises").then(({ writeFile }) =>
      writeFile(filePath, "keep me", "utf-8"),
    );

    try {
      const result = asDenial(await registry.execute("delete_file", { path: filePath }));

      assert.equal(result.ok, false);
      assert.equal(result.denied, true);
      assert.match(result.error ?? "", /read-only/i);
      assert.equal(await exists(filePath), true);
      assert.equal(await readFile(filePath, "utf-8"), "keep me");
    } finally {
      await rm(filePath, { force: true });
    }
  });

  test("denies run_shell without executing the command", async () => {
    const target = tempPath("shell.txt");

    const result = asDenial(
      await registry.execute("run_shell", { command: `touch ${target}`, cwd: "." }),
    );

    assert.equal(result.ok, false);
    assert.equal(result.denied, true);
    assert.match(result.error ?? "", /read-only/i);
    assert.equal(await exists(target), false);
  });

  test("denies set_env without mutating the environment", async () => {
    const key = `CODEFIXER_PERMISSION_TEST_${process.pid}_${Date.now()}`;
    delete process.env[key];

    const result = asDenial(await registry.execute("set_env", { key, value: "blocked" }));

    assert.equal(result.ok, false);
    assert.equal(result.denied, true);
    assert.match(result.error ?? "", /read-only/i);
    assert.equal(process.env[key], undefined);
  });
});
