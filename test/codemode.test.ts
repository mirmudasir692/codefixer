import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { LocalVmExecutor, createCodemodeTools } from "../src/codemode/index.js";
import { ToolRegistry } from "../src/core/registry.js";
import type { RegisteredTool } from "../src/types/index.js";
import { z } from "zod";
import {
  extractToolError,
  extractToolOutputErrors,
  isCoreTool,
  isToolAllowedInMode,
  runWithCodemodeHook,
  toolCallKey,
  toolModeForPermissionMode,
} from "../src/utils/index.js";

describe("codemode utils", () => {
  test("extractToolError detects ok: false results", () => {
    assert.equal(extractToolError({ ok: false, error: "auth required" }), "auth required");
    assert.equal(extractToolError({ ok: false }), "Tool returned ok: false");
    assert.equal(extractToolError({ ok: true }), null);
    assert.equal(extractToolError("text"), null);
    assert.equal(extractToolError(null), null);
  });

  test("extractToolOutputErrors inspects each ToolOutput entry", () => {
    const outputs = [
      { type: "tool_output", id: "1", name: "a", result: { ok: true }, error: null },
      {
        type: "tool_output",
        id: "2",
        name: "b",
        result: "boom",
        error: new Error("boom"),
      },
      {
        type: "tool_output",
        id: "3",
        name: "c",
        result: { ok: false, error: "denied by user" },
        error: null,
      },
    ];

    assert.deepEqual(extractToolOutputErrors(outputs, 3), [null, "boom", "denied by user"]);
    assert.deepEqual(extractToolOutputErrors({ ok: false }, 1), [null]);
  });

  test("toolCallKey is stable for identical calls", () => {
    assert.equal(toolCallKey("codemode", { code: "x" }), toolCallKey("codemode", { code: "x" }));
    assert.notEqual(toolCallKey("codemode", { code: "x" }), toolCallKey("codemode", { code: "y" }));
  });
});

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

  test("does not leak host realm constructors through injected functions", async () => {
    const executor = new LocalVmExecutor({ timeoutMs: 2000 });
    const out = await executor.execute(
      `async () => {
        const attempts = [];
        for (const fn of [codemode.add, console.log, setTimeout]) {
          try {
            attempts.push(fn.constructor("return typeof process")());
          } catch {
            attempts.push("blocked");
          }
        }
        try {
          attempts.push(Array.constructor("return typeof process")());
        } catch {
          attempts.push("blocked");
        }
        return attempts;
      }`,
      { add: async () => 1 },
    );

    assert.equal(out.error, undefined);
    assert.deepEqual(out.result, ["blocked", "blocked", "blocked", "blocked"]);
  });

  test("keeps console logs working after wrapping host helpers", async () => {
    const executor = new LocalVmExecutor({ timeoutMs: 2000 });
    const out = await executor.execute(`async () => { console.warn("wrapped", 1); return 7; }`, {});
    assert.equal(out.result, 7);
    assert.deepEqual(out.logs, ["[warn] wrapped 1"]);
  });

  test("enforces timeout on hanging promises", async () => {
    const executor = new LocalVmExecutor({ timeoutMs: 50 });
    const out = await executor.execute(`async () => await new Promise(() => {})`, {});
    assert.ok(out.error?.includes("timed out"));
  });
});

describe("createCodemodeTools", () => {
  test("builds compact codemode tool description and keeps control tools separate", async () => {
    const { codemodeTool, tools } = createCodemodeTools();
    const names = tools.map((t) => ("name" in t ? t.name : ""));

    assert.ok(names.includes("codemode"));
    assert.ok(names.includes("finish"));
    assert.ok(names.includes("ask_user"));
    assert.ok(names.includes("notify_user"));
    assert.equal(names.length, 4);

    assert.ok(codemodeTool.description.length < 6000);
    assert.ok(codemodeTool.description.includes("read_file("));
    assert.ok(codemodeTool.description.includes("list_directory("));
    assert.ok(!codemodeTool.description.includes("finish("));
  });

  test("reports inner tool failures as codemode failures", async () => {
    const { codemodeTool } = createCodemodeTools();
    const raw = await codemodeTool.execute({
      id: "test-failure",
      name: "codemode",
      args: JSON.stringify({
        code: `async () => await codemode.read_file({ path: "does-not-exist-xyz.txt" })`,
      }),
    });
    const payload = raw as { result?: { ok: boolean; error: string | null } };
    assert.equal(payload.result?.ok, false);
    assert.ok(payload.result?.error?.includes("Do not retry the same call"));
  });

  test("supports describe and searchTools discovery inside sandbox", async () => {
    const { codemodeTool } = createCodemodeTools();
    const raw = await codemodeTool.execute({
      id: "test-discovery",
      name: "codemode",
      args: JSON.stringify({
        code: `async () => {
          const info = await codemode.describe("read_file");
          const found = await codemode.searchTools("commit");
          return {
            described: info.ok && info.name === "read_file" && Boolean(info.inputSchema),
            foundAny: found.ok && Array.isArray(found.matches) && found.matches.length > 0,
          };
        }`,
      }),
    });

    const payload = raw as {
      result?: { ok: boolean; result: { described: boolean; foundAny: boolean } };
      error?: unknown;
    };
    assert.equal(payload.error ?? null, null);
    assert.equal(payload.result?.ok, true);
    assert.deepEqual(payload.result?.result, { described: true, foundAny: true });
  });

  test("Ask mode advertises only read-only tools", () => {
    const { codemodeTool } = createCodemodeTools({ mode: "ask" });
    const description = codemodeTool.description ?? "";

    assert.ok(description.includes("read-only (Ask) mode"));
    assert.ok(description.includes("read_file("));
    assert.ok(description.includes("grep("));
    assert.ok(description.includes("git_status("));

    for (const hidden of ["write_file", "edit_file", "run_shell", "git_commit", "git_worktree"]) {
      assert.ok(
        !description.includes(`${hidden}(`),
        `Ask mode surface should not advertise ${hidden}`,
      );
    }
  });

  test("Ask mode blocks write tools in the sandbox and search", async () => {
    const { codemodeTool } = createCodemodeTools({ mode: "ask" });
    const raw = await codemodeTool.execute({
      id: "test-ask-surface",
      name: "codemode",
      args: JSON.stringify({
        code: `async () => {
          const found = await codemode.searchTools("write_file");
          return { foundNames: found.matches.map((m) => m.name) };
        }`,
      }),
    });

    const payload = raw as {
      result?: { ok: boolean; result: { foundNames: string[] } };
      error?: unknown;
    };
    assert.equal(payload.error ?? null, null);
    assert.equal(payload.result?.ok, true);
    assert.deepEqual(payload.result?.result.foundNames, []);

    const writeAttempt = await codemodeTool.execute({
      id: "test-ask-write",
      name: "codemode",
      args: JSON.stringify({
        code: `async () => await codemode.write_file({ path: "x.txt", content: "no" })`,
      }),
    });
    const writePayload = writeAttempt as { result?: { ok: boolean } };
    assert.equal(writePayload.result?.ok, false);
  });

  test("Build mode lists core tools but keeps specialized tools discoverable", async () => {
    const { codemodeTool } = createCodemodeTools({ mode: "build" });
    const description = codemodeTool.description ?? "";

    assert.ok(description.includes("Available core tools"));
    assert.ok(description.includes("read_file("));
    assert.ok(description.includes("edit_file("));
    assert.ok(description.includes("searchTools"));
    assert.ok(!description.includes("git_commit("));
    assert.ok(!description.includes("web_search("));

    const raw = await codemodeTool.execute({
      id: "test-build-discovery",
      name: "codemode",
      args: JSON.stringify({
        code: `async () => {
          const info = await codemode.describe("git_commit");
          const found = await codemode.searchTools("commit");
          return {
            described: info.ok && Boolean(info.inputSchema),
            foundAny: found.matches.some((m) => m.name === "git_commit"),
          };
        }`,
      }),
    });

    const payload = raw as {
      result?: { ok: boolean; result: { described: boolean; foundAny: boolean } };
      error?: unknown;
    };
    assert.equal(payload.error ?? null, null);
    assert.equal(payload.result?.ok, true);
    assert.deepEqual(payload.result?.result, { described: true, foundAny: true });
  });

  test("does not leak a previously registered codemode tool back into its descriptors", async () => {
    const localRegistry = new ToolRegistry();
    localRegistry.register("codemode", {
      name: "codemode",
      description: "recursive codemode tool",
      validator: z.object({ code: z.string() }),
      tool: async () => ({ ok: true }),
    } as unknown as RegisteredTool);

    const { codemodeTool } = createCodemodeTools({}, localRegistry);
    const raw = await codemodeTool.execute({
      id: "test-recursion",
      name: "codemode",
      args: JSON.stringify({
        code: `async () => {
          const found = await codemode.searchTools("codemode");
          return { names: found.matches.map((m) => m.name) };
        }`,
      }),
    });

    const payload = raw as {
      result?: { ok: boolean; result: { names: string[] } };
      error?: unknown;
    };
    assert.equal(payload.error ?? null, null);
    assert.equal(payload.result?.ok, true);
    assert.ok(
      !payload.result?.result.names.includes("codemode"),
      "codemode must not appear in its own tool descriptors",
    );
  });

  test("maps permission modes to tool modes", () => {
    assert.equal(toolModeForPermissionMode("read-only"), "ask");
    assert.equal(toolModeForPermissionMode("default"), "build");
    assert.equal(toolModeForPermissionMode("yes"), "build");
    assert.equal(toolModeForPermissionMode("yolo"), "build");

    assert.equal(isToolAllowedInMode("read_file", "ask"), true);
    assert.equal(isToolAllowedInMode("write_file", "ask"), false);
    assert.equal(isToolAllowedInMode("run_shell", "ask"), false);
    assert.equal(isToolAllowedInMode("git_commit", "ask"), false);
    assert.equal(isToolAllowedInMode("call_mcp_tool", "ask"), false);
    assert.equal(isToolAllowedInMode("write_file", "build"), true);
    assert.equal(isCoreTool("read_file"), true);
    assert.equal(isCoreTool("git_commit"), false);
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
