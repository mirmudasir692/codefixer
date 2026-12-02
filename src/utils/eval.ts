import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type {
  EvalModelDelta,
  EvalModelSummary,
  EvalReport,
  EvalTask,
  EvalTaskResult,
} from "../types/index.js";

const EvalTaskSchema = z.object({
  id: z.string().min(1),
  category: z.enum(["qa", "bugfix", "refactor", "tdd", "negative"]),
  description: z.string().min(1),
  fixture: z.string().min(1),
  prompt: z.string().min(1),
  verifyCommand: z.string().min(1).optional(),
  expectTextPattern: z.string().min(1).optional(),
  forbiddenFiles: z.array(z.string()).optional(),
  maxRounds: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().optional(),
});

export function parseEvalTask(raw: string, sourcePath: string): EvalTask {
  const parsed: unknown = JSON.parse(raw);
  const result = EvalTaskSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Invalid eval task in ${sourcePath}: ${result.error.message}`);
  }
  return result.data;
}

export async function loadEvalTasks(tasksDir: string, taskIds?: string[]): Promise<EvalTask[]> {
  const entries = await readdir(tasksDir, { withFileTypes: true });
  const jsonFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .sort();

  const tasks: EvalTask[] = [];
  for (const file of jsonFiles) {
    const fullPath = path.join(tasksDir, file);
    const raw = await readFile(fullPath, "utf-8");
    const task = parseEvalTask(raw, fullPath);
    if (!taskIds || taskIds.length === 0 || taskIds.includes(task.id)) {
      tasks.push(task);
    }
  }
  return tasks;
}

export async function createIsolatedWorkspace(fixtureDir: string): Promise<string> {
  const workspaceDir = await mkdtemp(path.join(tmpdir(), "codefixer-eval-"));
  await cp(fixtureDir, workspaceDir, { recursive: true });
  return workspaceDir;
}

export async function cleanupWorkspace(workspaceDir: string): Promise<void> {
  await rm(workspaceDir, { recursive: true, force: true });
}

async function walkFiles(rootDir: string, prefix = ""): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  const entries = await readdir(path.join(rootDir, prefix), { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const relPath = prefix ? path.posix.join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) {
      const nested = await walkFiles(rootDir, relPath);
      for (const [k, v] of nested) hashes.set(k, v);
    } else if (entry.isFile()) {
      const content = await readFile(path.join(rootDir, relPath));
      const digest = createHash("sha256").update(content).digest("hex");
      hashes.set(relPath, digest);
    }
  }
  return hashes;
}

export async function snapshotWorkspace(workspaceDir: string): Promise<Map<string, string>> {
  return walkFiles(workspaceDir);
}

export async function detectWorkspaceChanges(
  workspaceDir: string,
  before: Map<string, string>,
): Promise<string[]> {
  const after = await walkFiles(workspaceDir);
  const changed = new Set<string>();

  for (const [file, hash] of after) {
    if (before.get(file) !== hash) {
      changed.add(file);
    }
  }
  for (const file of before.keys()) {
    if (!after.has(file)) {
      changed.add(file);
    }
  }
  return [...changed].sort();
}

export function findForbiddenTouchedFiles(
  changedFiles: string[],
  forbiddenFiles: string[] = [],
): string[] {
  if (forbiddenFiles.length === 0) return [];
  const forbiddenSet = new Set(forbiddenFiles.map((f) => f.replace(/\\/g, "/")));
  return changedFiles.filter((f) => forbiddenSet.has(f.replace(/\\/g, "/")));
}

export function computeToolAccuracy(results: EvalTaskResult[]): {
  toolAccuracy: number;
  totalToolCalls: number;
  totalSchemaErrors: number;
  totalExecutionErrors: number;
} {
  let totalToolCalls = 0;
  let totalSchemaErrors = 0;
  let totalExecutionErrors = 0;
  let successfulCalls = 0;

  for (const r of results) {
    totalToolCalls += r.metrics.totalToolCalls;
    totalSchemaErrors += r.metrics.schemaErrors;
    totalExecutionErrors += r.metrics.executionErrors;
    for (const call of r.metrics.toolCalls) {
      if (call.schemaValid && call.succeeded && !call.duplicate) {
        successfulCalls++;
      }
    }
  }

  const toolAccuracy = totalToolCalls > 0 ? successfulCalls / totalToolCalls : 1;
  return {
    toolAccuracy,
    totalToolCalls,
    totalSchemaErrors,
    totalExecutionErrors,
  };
}

export function summarizeModelResults(model: string, results: EvalTaskResult[]): EvalModelSummary {
  const totalTasks = results.length;
  const passedTasks = results.filter((r) => r.passed).length;
  const passRate = totalTasks > 0 ? passedTasks / totalTasks : 0;

  const totalTokens = results.reduce((sum, r) => {
    const providerTotal =
      (r.metrics.providerInputTokens ?? 0) + (r.metrics.providerOutputTokens ?? 0);
    return sum + (providerTotal > 0 ? providerTotal : r.metrics.estimatedInputTokens);
  }, 0);

  const totalRounds = results.reduce((sum, r) => sum + r.toolRounds, 0);
  const totalDurationMs = results.reduce((sum, r) => sum + r.metrics.durationMs, 0);
  const accuracy = computeToolAccuracy(results);

  return {
    model,
    totalTasks,
    passedTasks,
    passRate,
    avgTokens: totalTasks > 0 ? Math.round(totalTokens / totalTasks) : 0,
    avgRounds: totalTasks > 0 ? Number((totalRounds / totalTasks).toFixed(2)) : 0,
    avgDurationMs: totalTasks > 0 ? Math.round(totalDurationMs / totalTasks) : 0,
    toolAccuracy: accuracy.toolAccuracy,
    totalToolCalls: accuracy.totalToolCalls,
    totalSchemaErrors: accuracy.totalSchemaErrors,
    totalExecutionErrors: accuracy.totalExecutionErrors,
  };
}

export function computeReportDeltas(current: EvalReport, baseline: EvalReport): EvalModelDelta[] {
  const baselineByModel = new Map(baseline.summaries.map((s) => [s.model, s]));
  const deltas: EvalModelDelta[] = [];

  for (const summary of current.summaries) {
    const prev = baselineByModel.get(summary.model);
    if (!prev) continue;
    deltas.push({
      model: summary.model,
      passRateDelta: summary.passRate - prev.passRate,
      avgTokensDelta: summary.avgTokens - prev.avgTokens,
      toolAccuracyDelta: summary.toolAccuracy - prev.toolAccuracy,
      avgRoundsDelta: Number((summary.avgRounds - prev.avgRounds).toFixed(2)),
    });
  }

  return deltas;
}

function formatDeltaPct(delta: number): string {
  const pct = (delta * 100).toFixed(1);
  return delta >= 0 ? `(+${pct}%)` : `(${pct}%)`;
}

export function formatEvalSummaryTable(
  summaries: EvalModelSummary[],
  deltas: EvalModelDelta[] = [],
): string {
  const deltaMap = new Map(deltas.map((d) => [d.model, d]));
  const header = [
    "Model".padEnd(20),
    "Pass Rate".padEnd(22),
    "Avg Tokens".padEnd(16),
    "Tool Accuracy".padEnd(22),
    "Avg Rounds".padEnd(12),
  ].join(" | ");
  const separator = "-".repeat(header.length);

  const rows = summaries.map((s) => {
    const d = deltaMap.get(s.model);
    const passPct = `${s.passedTasks}/${s.totalTasks} (${(s.passRate * 100).toFixed(0)}%)`;
    const passStr = d ? `${passPct} ${formatDeltaPct(d.passRateDelta)}` : passPct;

    const tokStr = d
      ? `${s.avgTokens} (${d.avgTokensDelta >= 0 ? "+" : ""}${d.avgTokensDelta})`
      : String(s.avgTokens);

    const accPct = `${(s.toolAccuracy * 100).toFixed(0)}%`;
    const accStr = d ? `${accPct} ${formatDeltaPct(d.toolAccuracyDelta)}` : accPct;

    return [
      s.model.slice(0, 20).padEnd(20),
      passStr.padEnd(22),
      tokStr.padEnd(16),
      accStr.padEnd(22),
      String(s.avgRounds).padEnd(12),
    ].join(" | ");
  });

  return [header, separator, ...rows].join("\n");
}

export async function saveEvalReport(report: EvalReport, outputDir: string): Promise<string> {
  await mkdir(outputDir, { recursive: true });
  const safeTimestamp = report.timestamp.replace(/[:.]/g, "-");
  const filePath = path.join(outputDir, `eval-${safeTimestamp}.json`);
  await writeFile(filePath, JSON.stringify(report, null, 2), "utf-8");
  return filePath;
}

export async function loadEvalReport(filePath: string): Promise<EvalReport> {
  const raw = await readFile(filePath, "utf-8");
  return JSON.parse(raw) as EvalReport;
}
