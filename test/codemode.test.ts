import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { LocalVmExecutor, createCodemodeTools } from "../src/codemode/index.js";
import { runWithCodemodeHook } from "../src/utils/index.js";

describe("LocalVmExecutor", () => {
  test("executes async arrow function with provider fns and captures console logs", async () => {
    const executor = new LocalVmExecutor({ timeoutMs: 2000 });
    const out = await executor.execute(
      `async () => {
        console.log("starting");
        const sum = await codemode.add({ a: 2, b: 3 });
        return { sum };
      }`,
      [
        {
          name: "codemode",
          fns: {
            add: async (input: unknown) => {
              const { a, b } = input as { a: number; b: number };
              return a + b;
            },
          },
        },
      ],
    );

    assert.equal(out.error, undefined);
    assert.deepEqual(out.result, { sum: 5 });
    assert.deepEqual(out.logs, ["starting"]);
  });

  test("blocks access to process, require, and dynamic code generation", async () => {
    const executor = new LocalVmExecutor({ timeoutMs: 2000 });

    const procOut = await executor.execute(`async () => typeof process`, {});
    assert.equal(procOut.error, undefined);
    assert.equal(procOut.result, "undefined");

    const reqOut = await executor.execute(`async () => typeof require`, {});
    assert.equal(reqOut.error, undefined);
    assert.equal(reqOut.result, "undefined");

    const evalOut = await executor.execute(`async () => eval("1 + 1")`, {});
    assert.ok(evalOut.error, "Expected eval() to fail when codeGeneration.strings is false");
  });

  test("enforces timeout on hanging promises", async () => {
    const executor = new LocalVmExecutor({ timeoutMs: 50 });
    const out = await executor.execute(`async () => await new Promise(() => {})`, {});
    assert.ok(out.error?.includes("timed out"));
  });
});

describe("createCodemodeTools", () => {
  test("builds codemode tool with generated types and keeps control tools separate", async () => {
    const { codemodeTool, tools } = createCodemodeTools();
    const names = tools.map((t) => ("name" in t ? t.name : ""));

    assert.ok(names.includes("codemode"));
    assert.ok(names.includes("finish"));
    assert.ok(names.includes("ask_user"));
    assert.ok(names.includes("notify_user"));
    assert.equal(names.length, 4);

    assert.ok(codemodeTool.description.includes("read_file:"));
    assert.ok(codemodeTool.description.includes("list_directory:"));
    assert.ok(!codemodeTool.description.includes("finish:"));
  });

  test("executes registered tools inside sandbox and triggers turn hook", async () => {
    const { codemodeTool } = createCodemodeTools();
    const observed: Array<{ name: string; stage: string }> = [];

    const raw = await runWithCodemodeHook(
      (name, _args, stage) => {
        observed.push({ name, stage });
      },
      async () => {
        const res = await codemodeTool.execute({
          id: "test-1",
          name: "codemode",
          args: JSON.stringify({
            code: `async () => {
              const pkg = await codemode.read_file({ path: "package.json" });
              return { ok: pkg.ok, hasName: typeof pkg.content === "string" && pkg.content.includes("codefixer") };
            }`,
          }),
        });
        return res;
      },
    );

    const payload = raw as {
      result?: { ok: boolean; result: { ok: boolean; hasName: boolean } };
      error?: unknown;
    };
    assert.equal(payload.error ?? null, null);
    assert.equal(payload.result?.ok, true);
    assert.deepEqual(payload.result?.result, { ok: true, hasName: true });
    assert.deepEqual(observed, [
      { name: "read_file", stage: "before" },
      { name: "read_file", stage: "after" },
    ]);
  });
});
