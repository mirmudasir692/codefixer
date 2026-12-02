import { exec } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  activateConfiguredModel,
  getActiveConfiguredModel,
  initActiveModel,
  MODEL_ID,
  setModel,
} from "../core/agent.js";
import { runTurn } from "../core/kernel.js";
import { getConfiguredModel } from "../core/models.js";
import type {
  EvalModelDelta,
  EvalReport,
  EvalRunOptions,
  EvalTask,
  EvalTaskResult,
  TurnResult,
} from "../types/index.js";
import {
  cleanupWorkspace,
  computeReportDeltas,
  configurePermissions,
  createIsolatedWorkspace,
  detectWorkspaceChanges,
  findForbiddenTouchedFiles,
  formatEvalSummaryTable,
  loadEvalReport,
  loadEvalTasks,
  resetPermissions,
  saveEvalReport,
  snapshotWorkspace,
  summarizeModelResults,
} from "../utils/index.js";

const execAsync = promisify(exec);
const DEFAULT_TIMEOUT_MS = 180_000;

export interface EvalRunnerDeps {
  executeTurn: (
    prompt: string,
    task: EvalTask,
    workspaceDir: string,
    model: string,
    signal: AbortSignal,
  ) => Promise<TurnResult>;
  selectModel: (modelName: string) => Promise<void>;
  verifyCommand: (
    command: string,
    cwd: string,
    timeoutMs: number,
  ) => Promise<{ exitCode: number; output: string }>;
}

async function defaultSelectModel(modelName: string): Promise<void> {
  const configured = await getConfiguredModel(modelName);
  if (configured) {
    activateConfiguredModel(configured);
    return;
  }
  setModel(modelName);
}

async function defaultVerifyCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ exitCode: number; output: string }> {
  try {
    const { stdout, stderr } = await execAsync(command, { cwd, timeout: timeoutMs });
    return { exitCode: 0, output: `${stdout}${stderr}`.trim() };
  } catch (err: unknown) {
    const execErr = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      exitCode: typeof execErr.code === "number" ? execErr.code : 1,
      output:
        `${execErr.stdout ?? ""}${execErr.stderr ?? ""}`.trim() || execErr.message || "failed",
    };
  }
}

async function mockExecuteTurn(
  _prompt: string,
  task: EvalTask,
  workspaceDir: string,
): Promise<TurnResult> {
  if (task.id === "bugfix-calc") {
    const target = path.join(workspaceDir, "src", "calc.mjs");
    await writeFile(
      target,
      "export function add(a, b) {\n  return a + b;\n}\n\nexport function subtract(a, b) {\n  return a - b;\n}\n",
      "utf-8",
    );
  } else if (task.id === "tdd-greet") {
    const target = path.join(workspaceDir, "src", "greet.mjs");
    await writeFile(
      target,
      'export function greet(name) {\n  return `Hello, ${name || "world"}!`;\n}\n',
      "utf-8",
    );
  }

  return {
    text:
      task.id === "qa-readme"
        ? "This fixture is a minimal math utility package providing add and subtract."
        : task.id === "negative-missing-file"
          ? "The requested file does_not_exist.ts was not found in the workspace."
          : `Completed ${task.id}.`,
    transcriptLine: `Mock run for ${task.id}`,
    toolRounds: 1,
    finished: true,
    metrics: {
      durationMs: 12,
      estimatedInputTokens: 850,
      totalToolCalls: 1,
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
      ],
      stopReason: null,
      changedFiles: [],
    },
  };
}

async function runWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runEvalSuite(
  options: EvalRunOptions,
  deps?: Partial<EvalRunnerDeps>,
): Promise<{ report: EvalReport; deltas: EvalModelDelta[]; reportPath?: string }> {
  const originalCwd = process.cwd();
  const tasks = await loadEvalTasks(path.resolve(originalCwd, options.tasksDir), options.taskIds);
  if (tasks.length === 0) {
    throw new Error(`No eval tasks found in ${options.tasksDir}`);
  }

  const executeTurn: EvalRunnerDeps["executeTurn"] =
    deps?.executeTurn ??
    (options.mock
      ? (prompt, task, workspaceDir) => mockExecuteTurn(prompt, task, workspaceDir)
      : (prompt, task, _workspaceDir, _model, signal) =>
          runTurn(prompt, "", { maxRounds: task.maxRounds, signal }));

  const selectModel: EvalRunnerDeps["selectModel"] =
    deps?.selectModel ?? (options.mock ? async () => {} : defaultSelectModel);

  const verifyCommand: EvalRunnerDeps["verifyCommand"] =
    deps?.verifyCommand ?? defaultVerifyCommand;

  const results: EvalTaskResult[] = [];

  configurePermissions({ mode: "yolo" });
  try {
    for (const model of options.models) {
      await selectModel(model);

      for (const task of tasks) {
        const fixtureAbsPath = path.resolve(originalCwd, task.fixture);
        const workspaceDir = await createIsolatedWorkspace(fixtureAbsPath);
        const before = await snapshotWorkspace(workspaceDir);

        try {
          process.chdir(workspaceDir);
          const timeoutMs = options.timeoutMs ?? task.timeoutMs ?? DEFAULT_TIMEOUT_MS;
          const turnResult = await runWithTimeout(
            (signal) => executeTurn(task.prompt, task, workspaceDir, model, signal),
            timeoutMs,
            `Task ${task.id}`,
          );

          const changedFiles = await detectWorkspaceChanges(workspaceDir, before);
          const forbiddenFilesTouched = findForbiddenTouchedFiles(
            changedFiles,
            task.forbiddenFiles,
          );

          let verifyExitCode: number | null = null;
          let verifyPassed = true;
          let failureReason: string | undefined;

          if (task.verifyCommand) {
            const verify = await verifyCommand(task.verifyCommand, workspaceDir, timeoutMs);
            verifyExitCode = verify.exitCode;
            if (verify.exitCode !== 0) {
              verifyPassed = false;
              failureReason = `verifyCommand exited with ${verify.exitCode}: ${verify.output.slice(0, 200)}`;
            }
          }

          if (verifyPassed && task.expectTextPattern) {
            const regex = new RegExp(task.expectTextPattern, "i");
            if (!regex.test(turnResult.text)) {
              verifyPassed = false;
              failureReason = `Response did not match pattern /${task.expectTextPattern}/i`;
            }
          }

          if (forbiddenFilesTouched.length > 0) {
            verifyPassed = false;
            failureReason = `Forbidden files modified: ${forbiddenFilesTouched.join(", ")}`;
          }

          results.push({
            taskId: task.id,
            category: task.category,
            model,
            passed: verifyPassed,
            verifyExitCode,
            forbiddenFilesTouched,
            ...(failureReason ? { failureReason } : {}),
            answerPreview: turnResult.text.slice(0, 200),
            toolRounds: turnResult.toolRounds,
            finished: turnResult.finished,
            metrics: turnResult.metrics ?? {
              durationMs: 0,
              estimatedInputTokens: 0,
              totalToolCalls: 0,
              schemaErrors: 0,
              executionErrors: 0,
              duplicateCalls: 0,
              textFallbackCalls: 0,
              toolCalls: [],
              stopReason: null,
              changedFiles,
            },
          });
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          results.push({
            taskId: task.id,
            category: task.category,
            model,
            passed: false,
            verifyExitCode: null,
            forbiddenFilesTouched: [],
            failureReason: message,
            answerPreview: "",
            toolRounds: 0,
            finished: false,
            metrics: {
              durationMs: 0,
              estimatedInputTokens: 0,
              totalToolCalls: 0,
              schemaErrors: 0,
              executionErrors: 1,
              duplicateCalls: 0,
              textFallbackCalls: 0,
              toolCalls: [],
              stopReason: "tool-error",
              changedFiles: [],
            },
          });
        } finally {
          process.chdir(originalCwd);
          await cleanupWorkspace(workspaceDir);
        }
      }
    }
  } finally {
    resetPermissions();
  }

  const summaries = options.models.map((model) =>
    summarizeModelResults(
      model,
      results.filter((r) => r.model === model),
    ),
  );

  const report: EvalReport = {
    timestamp: new Date().toISOString(),
    mock: Boolean(options.mock),
    summaries,
    results,
  };

  let deltas: EvalModelDelta[] = [];
  if (options.comparePath) {
    const baseline = await loadEvalReport(path.resolve(originalCwd, options.comparePath));
    deltas = computeReportDeltas(report, baseline);
  }

  let reportPath: string | undefined;
  if (options.outputDir) {
    reportPath = await saveEvalReport(report, path.resolve(originalCwd, options.outputDir));
  }

  return { report, deltas, reportPath };
}

export function parseEvalCliArgs(argv: string[]): EvalRunOptions {
  let models: string[] = [];
  let taskIds: string[] | undefined;
  let tasksDir = "evals/tasks";
  let comparePath: string | undefined;
  let outputDir = ".codefixer/evals";
  let mock = false;
  let timeoutMs: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--models" && argv[i + 1]) {
      models = argv[++i]
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean);
    } else if (arg === "--tasks" && argv[i + 1]) {
      taskIds = argv[++i]
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
    } else if (arg === "--tasks-dir" && argv[i + 1]) {
      tasksDir = argv[++i];
    } else if (arg === "--compare" && argv[i + 1]) {
      comparePath = argv[++i];
    } else if (arg === "--output-dir" && argv[i + 1]) {
      outputDir = argv[++i];
    } else if (arg === "--timeout" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed > 0) timeoutMs = parsed;
    } else if (arg === "--mock") {
      mock = true;
    }
  }

  return {
    models,
    tasksDir,
    taskIds,
    comparePath,
    outputDir,
    mock,
    timeoutMs,
  };
}

async function main(): Promise<void> {
  const options = parseEvalCliArgs(process.argv.slice(2));
  if (options.models.length === 0) {
    if (options.mock) {
      options.models = ["mock-model"];
    } else {
      await initActiveModel();
      const active = getActiveConfiguredModel()?.name ?? MODEL_ID;
      if (!active) {
        throw new Error(
          "No model specified. Pass --models <name1,name2>, set CODEFIXER_MODEL, or use --mock.",
        );
      }
      options.models = [active];
    }
  }

  const { report, deltas, reportPath } = await runEvalSuite(options);
  console.log("\n=== Codefixer Evaluation Summary ===");
  console.log(formatEvalSummaryTable(report.summaries, deltas));
  if (reportPath) {
    console.log(`\nSaved report: ${reportPath}`);
  }
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Eval failed: ${message}`);
    process.exitCode = 1;
  });
}
