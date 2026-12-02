export type EvalTaskCategory = "qa" | "bugfix" | "refactor" | "tdd" | "negative";

export interface EvalTask {
  id: string;
  category: EvalTaskCategory;
  description: string;
  fixture: string;
  prompt: string;
  verifyCommand?: string;
  expectTextPattern?: string;
  forbiddenFiles?: string[];
  maxRounds?: number;
  timeoutMs?: number;
}

export interface TurnToolCallMetric {
  name: string;
  source: "native" | "text-fallback";
  schemaValid: boolean;
  succeeded: boolean;
  duplicate: boolean;
  error?: string;
}

export interface TurnMetrics {
  durationMs: number;
  estimatedInputTokens: number;
  providerInputTokens?: number;
  providerOutputTokens?: number;
  totalToolCalls: number;
  schemaErrors: number;
  executionErrors: number;
  duplicateCalls: number;
  textFallbackCalls: number;
  toolCalls: TurnToolCallMetric[];
  stopReason: "mutation-limit" | "round-limit" | "stalled" | "tool-error" | null;
  changedFiles: string[];
}

export interface EvalTaskResult {
  taskId: string;
  category: EvalTaskCategory;
  model: string;
  passed: boolean;
  verifyExitCode: number | null;
  forbiddenFilesTouched: string[];
  failureReason?: string;
  answerPreview: string;
  toolRounds: number;
  finished: boolean;
  metrics: TurnMetrics;
}

export interface EvalModelSummary {
  model: string;
  totalTasks: number;
  passedTasks: number;
  passRate: number;
  avgTokens: number;
  avgRounds: number;
  avgDurationMs: number;
  toolAccuracy: number;
  totalToolCalls: number;
  totalSchemaErrors: number;
  totalExecutionErrors: number;
}

export interface EvalReport {
  timestamp: string;
  mock: boolean;
  summaries: EvalModelSummary[];
  results: EvalTaskResult[];
}

export interface EvalModelDelta {
  model: string;
  passRateDelta: number;
  avgTokensDelta: number;
  toolAccuracyDelta: number;
  avgRoundsDelta: number;
}

export interface EvalRunOptions {
  models: string[];
  tasksDir: string;
  taskIds?: string[];
  comparePath?: string;
  outputDir?: string;
  mock?: boolean;
  timeoutMs?: number;
}
