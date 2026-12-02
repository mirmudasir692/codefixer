import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { parseEvalCliArgs, runEvalSuite } from "../src/eval/index.js";
import type { EvalReport, EvalTaskResult } from "../src/types/index.js";
import {
  computeReportDeltas,
  detectWorkspaceChanges,
  findForbiddenTouchedFiles,
  formatEvalSummaryTable,
  loadEvalTasks,
  parseEvalTask,
  snapshotWorkspace,
  summarizeModelResults,
} from "../src/utils/index.js";

function makeResult(overrides: Partial<EvalTaskResult> = {}): EvalTaskResult {
  return {
    taskId: "t1",
    category: "bugfix",
    model: "qwen3",
    passed: true,
    verifyExitCode: 0,
    forbiddenFilesTouched: [],
    answerPreview: "done",
    toolRounds: 2,
    finished: true,
    metrics: {
      durationMs: 100,
      estimatedInputTokens: 1200,
      totalToolCalls: 2,
      schemaErrors: 0,
      executionErrors: 0,
      duplicateCalls: 0,
      textFallbackCalls: 0,
      toolCalls: [
        {
          name: "codemode",
          source: "native",
          schemaValid: true,
          succeeded: true,
          duplicate: false,
        },
        { name: "finish", source: "native", schemaValid: true, succeeded: true, duplicate: false },
      ],
      stopReason: null,
      changedFiles: ["src/a.ts"],
    },
    ...overrides,
  };
}

describe("eval utils", () => {
  it("validates and loads eval tasks", async () => {
    const valid = parseEvalTask(
      JSON.stringify({
        id: "sample",
        category: "qa",
        description: "desc",
        fixture: "evals/fixtures/calc-js",
        prompt: "hi",
      }),
      "sample.json",
    );
    assert.equal(valid.id, "sample");

    assert.throws(() => parseEvalTask(JSON.stringify({ id: "" }), "bad.json"), /Invalid eval task/);

    const tasks = await loadEvalTasks(path.resolve("evals/tasks"));
    assert.equal(tasks.length, 4);
    assert.deepEqual(
      tasks.map((t) => t.id),
      ["qa-readme", "bugfix-calc", "tdd-greet", "negative-missing-file"],
    );
  });

  it("detects workspace changes and forbidden files", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "eval-snap-"));
    try {
      await writeFile(path.join(dir, "a.txt"), "one", "utf-8");
      const before = await snapshotWorkspace(dir);

      await writeFile(path.join(dir, "a.txt"), "two", "utf-8");
      await writeFile(path.join(dir, "b.txt"), "new", "utf-8");

      const changed = await detectWorkspaceChanges(dir, before);
      assert.deepEqual(changed, ["a.txt", "b.txt"]);
      assert.deepEqual(findForbiddenTouchedFiles(changed, ["a.txt", "c.txt"]), ["a.txt"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("summarizes model results, computes deltas, and formats table", () => {
    const r1 = makeResult({ passed: true, toolRounds: 2 });
    const r2 = makeResult({
      taskId: "t2",
      passed: false,
      toolRounds: 4,
      metrics: {
        durationMs: 200,
        estimatedInputTokens: 1600,
        totalToolCalls: 2,
        schemaErrors: 1,
        executionErrors: 0,
        duplicateCalls: 0,
        textFallbackCalls: 1,
        toolCalls: [
          {
            name: "codemode",
            source: "text-fallback",
            schemaValid: false,
            succeeded: false,
            duplicate: false,
          },
          {
            name: "finish",
            source: "native",
            schemaValid: true,
            succeeded: true,
            duplicate: false,
          },
        ],
        stopReason: null,
        changedFiles: [],
      },
    });

    const summary = summarizeModelResults("qwen3", [r1, r2]);
    assert.equal(summary.passedTasks, 1);
    assert.equal(summary.totalTasks, 2);
    assert.equal(summary.passRate, 0.5);
    assert.equal(summary.avgTokens, 1400);
    assert.equal(summary.avgRounds, 3);
    assert.equal(summary.toolAccuracy, 0.75);

    const baseline: EvalReport = {
      timestamp: "2026-01-01T00:00:00.000Z",
      mock: true,
      summaries: [{ ...summary, passRate: 0.25, avgTokens: 1600, toolAccuracy: 0.5, avgRounds: 4 }],
      results: [],
    };
    const current: EvalReport = {
      timestamp: "2026-01-02T00:00:00.000Z",
      mock: true,
      summaries: [summary],
      results: [],
    };

    const deltas = computeReportDeltas(current, baseline);
    assert.equal(deltas.length, 1);
    assert.equal(deltas[0].passRateDelta, 0.25);
    assert.equal(deltas[0].avgTokensDelta, -200);

    const table = formatEvalSummaryTable(current.summaries, deltas);
    assert.match(table, /qwen3/);
    assert.match(table, /1\/2 \(50%\)/);
  });
});

describe("eval runner", () => {
  it("parses CLI flags", () => {
    const opts = parseEvalCliArgs([
      "--models",
      "qwen2.5:7b,qwen3",
      "--tasks",
      "bugfix-calc",
      "--compare",
      "base.json",
      "--mock",
    ]);
    assert.deepEqual(opts.models, ["qwen2.5:7b", "qwen3"]);
    assert.deepEqual(opts.taskIds, ["bugfix-calc"]);
    assert.equal(opts.comparePath, "base.json");
    assert.equal(opts.mock, true);
  });

  it("runs full mock suite and saves report", async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), "eval-out-"));
    try {
      const { report, reportPath } = await runEvalSuite({
        models: ["mock-a"],
        tasksDir: "evals/tasks",
        outputDir: outDir,
        mock: true,
      });

      assert.ok(reportPath);
      assert.equal(report.summaries.length, 1);
      assert.equal(report.summaries[0].passedTasks, 4);
      assert.equal(report.summaries[0].totalTasks, 4);
      assert.equal(report.summaries[0].passRate, 1);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it("fails task when forbidden file is modified", async () => {
    const { report } = await runEvalSuite(
      {
        models: ["cheating-model"],
        tasksDir: "evals/tasks",
        taskIds: ["bugfix-calc"],
        mock: true,
      },
      {
        executeTurn: async (_prompt, _task, workspaceDir) => {
          await writeFile(
            path.join(workspaceDir, "test", "calc.test.mjs"),
            "// modified\n",
            "utf-8",
          );
          return {
            text: "edited test",
            transcriptLine: "",
            toolRounds: 1,
            finished: true,
          };
        },
        verifyCommand: async () => ({ exitCode: 0, output: "ok" }),
      },
    );

    assert.equal(report.results[0].passed, false);
    assert.deepEqual(report.results[0].forbiddenFilesTouched, ["test/calc.test.mjs"]);
    assert.match(report.results[0].failureReason ?? "", /Forbidden files modified/);
  });
});
