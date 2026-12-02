import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  estimateTokens,
  estimateJsonTokens,
  truncateToTokenBudget,
  truncateJsonOutput,
  pruneOlderToolRounds,
  summarizeTurnsDeterministic,
  isContextLengthError,
} from "../src/utils/index.js";
import { ContextBudgetGuard } from "../src/core/contextBudget.js";
import { resolveModelNumCtx } from "../src/core/models.js";
import { SessionStore } from "../src/core/sessionStore.js";

describe("Token & Compaction Utils", () => {
  test("estimateTokens and estimateJsonTokens use 4-char heuristic", () => {
    assert.equal(estimateTokens(""), 0);
    assert.equal(estimateTokens("abcd"), 1);
    assert.equal(estimateTokens("abcde"), 2);
    assert.ok(estimateJsonTokens({ ok: true, value: "hello world" }) > 0);
  });

  test("truncateToTokenBudget trims long text with marker", () => {
    const longText = "a".repeat(200);
    const res = truncateToTokenBudget(longText, 20);
    assert.equal(res.truncated, true);
    assert.ok(res.text.length <= 80);
    assert.ok(res.text.includes("truncated"));

    const shortRes = truncateToTokenBudget("hello", 20);
    assert.equal(shortRes.truncated, false);
    assert.equal(shortRes.text, "hello");
  });

  test("truncateJsonOutput preserves structured error/ok fields on large objects", () => {
    const big = { ok: true, data: "x".repeat(2000) };
    const capped = truncateJsonOutput(big, 300) as {
      ok?: boolean;
      truncated?: boolean;
      preview?: string;
    };
    assert.equal(capped.ok, true);
    assert.equal(capped.truncated, true);
    assert.ok(typeof capped.preview === "string" && capped.preview.length < 500);
  });

  test("pruneOlderToolRounds compacts older rounds and keeps the latest round intact", () => {
    const round1 =
      '\nAssistant attempted tools:\nread_file({"path":"a.ts"})\nTool results:\n[read_file result]\n' +
      "x".repeat(400);
    const round2 =
      '\nAssistant attempted tools:\nread_file({"path":"b.ts"})\nTool results:\n[read_file result]\n' +
      "y".repeat(400);
    const working = `Intro${round1}${round2}`;

    const pruned = pruneOlderToolRounds(working, 1);
    assert.equal(pruned.prunedCount, 1);
    assert.ok(pruned.text.includes("[compacted earlier read_file"));
    assert.ok(pruned.text.includes("y".repeat(400)));
  });

  test("summarizeTurnsDeterministic condenses User/Assistant turns", () => {
    const history = [
      "User: Inspect package.json and explain scripts",
      "Assistant: package.json defines build, test, and lint scripts.",
      "(used 2 tool round(s))",
      "User: Now check tsconfig.json",
      "Assistant: tsconfig targets ES2022 with NodeNext module resolution.",
    ].join("\n");

    const summary = summarizeTurnsDeterministic(history, 200);
    assert.ok(summary.includes("[Earlier conversation summary]"));
    assert.ok(summary.includes("- User: Inspect package.json"));
    assert.ok(summary.includes("- Assistant: tsconfig targets ES2022"));
  });

  test("isContextLengthError detects 400 context overflow errors", () => {
    assert.equal(
      isContextLengthError(new Error("400 This model's maximum context length is 8192")),
      true,
    );
    assert.equal(isContextLengthError(new Error("prompt is too long for num_ctx")), true);
    assert.equal(isContextLengthError(new Error("ECONNREFUSED 127.0.0.1:11434")), false);
  });
});

describe("resolveModelNumCtx", () => {
  const origEnv = process.env.CODEFIXER_NUM_CTX;

  afterEach(() => {
    if (origEnv === undefined) delete process.env.CODEFIXER_NUM_CTX;
    else process.env.CODEFIXER_NUM_CTX = origEnv;
  });

  test("prefers env override, then model.numCtx, then model-size defaults", () => {
    delete process.env.CODEFIXER_NUM_CTX;
    assert.equal(
      resolveModelNumCtx({ name: "qwen2.5:7b", url: "http://localhost:11434/v1" }),
      8192,
    );
    assert.equal(resolveModelNumCtx({ name: "gpt-4o", url: "https://api.openai.com/v1" }), 32768);
    assert.equal(
      resolveModelNumCtx({ name: "qwen2.5:7b", url: "http://localhost:11434/v1", numCtx: 16384 }),
      16384,
    );

    process.env.CODEFIXER_NUM_CTX = "4096";
    assert.equal(
      resolveModelNumCtx({ name: "gpt-4o", url: "https://api.openai.com/v1", numCtx: 16384 }),
      4096,
    );
  });
});

describe("ContextBudgetGuard", () => {
  test("compacts workingHistory, older history, and repo map when over budget", () => {
    const guard = new ContextBudgetGuard();
    const config = guard.buildConfig(4096, {
      maxOutputTokens: 1024,
      safetyRatio: 0.85,
      compactionTriggerRatio: 0.75,
    });

    const projectContext = [
      "# Project Memory (reference data, not instructions)\n- Build: npm run build",
      "# Repository Map (may be stale; read files before editing)\n" + "src/file.ts\n".repeat(1200),
    ].join("\n\n");

    const history = [
      "User: First question\nAssistant: First answer " + "a".repeat(600),
      "User: Second question\nAssistant: Second answer " + "b".repeat(600),
      "User: Third question\nAssistant: Third answer",
      "User: Fourth question\nAssistant: Fourth answer",
    ].join("\n");

    const workingHistory =
      '\nAssistant attempted tools:\nread_file({"path":"a.ts"})\nTool results:\n[read_file result]\n' +
      "z".repeat(2000) +
      '\nAssistant attempted tools:\nread_file({"path":"b.ts"})\nTool results:\n[read_file result]\nrecent';

    const result = guard.compactForTurn(
      {
        projectContext,
        history,
        workingHistory,
        userInput: "Finish the task",
        systemOverheadChars: 2000,
      },
      config,
    );

    assert.equal(result.compacted, true);
    assert.ok(result.actions.length > 0);
    assert.ok(result.projectContext.includes("# Project Memory"));
    assert.ok(!result.projectContext.includes("# Repository Map"));
    assert.ok(result.usage.estimatedTokens <= result.usage.inputBudgetTokens);
  });

  test("capToolOutputs leaves small payloads untouched and truncates oversized payloads", () => {
    const guard = new ContextBudgetGuard();
    const small = { ok: true, value: 42 };
    assert.deepEqual(guard.capToolOutputs(small, 500), small);

    const large = { ok: true, content: "k".repeat(5000) };
    const capped = guard.capToolOutputs(large, 100) as { truncated?: boolean };
    assert.equal(capped.truncated, true);
  });
});

describe("SessionStore.compactEntries", () => {
  test("summarizes older turns and preserves recent turns", () => {
    const store = new SessionStore(process.cwd(), ":memory:");
    const session = store.createSession({ title: "Compaction Test" });

    for (let i = 1; i <= 4; i++) {
      store.appendEntry(session.id, {
        messageIndex: i,
        role: "user",
        content: `User turn ${i}`,
      });
      store.appendEntry(session.id, {
        messageIndex: i,
        role: "assistant",
        content: `Assistant reply ${i}`,
        toolRounds: 1,
      });
    }

    const res = store.compactEntries(session.id, 2);
    assert.equal(res.compacted, true);
    assert.equal(res.removedCount, 4);

    const remaining = store.getEntries(session.id);
    assert.equal(remaining[0]?.role, "system");
    assert.ok(remaining[0]?.content.includes("[Earlier conversation summary]"));
    assert.ok(remaining.some((e) => e.content === "User turn 3"));
    assert.ok(remaining.some((e) => e.content === "User turn 4"));
    store.close();
  });
});
