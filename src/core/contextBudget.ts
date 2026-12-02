import type {
  CompactionInput,
  CompactionResult,
  ContextBudgetConfig,
  ContextUsage,
  ContextUsageInput,
} from "../types/index.js";
import {
  estimateJsonTokens,
  estimateTokens,
  pruneOlderToolRounds,
  summarizeTurnsDeterministic,
  truncateJsonOutput,
  truncateToTokenBudget,
} from "../utils/index.js";

const DEFAULT_MAX_OUTPUT_TOKENS = 2048;
const DEFAULT_SAFETY_RATIO = 0.85;
const DEFAULT_COMPACTION_TRIGGER_RATIO = 0.8;
const DEFAULT_SYSTEM_OVERHEAD_CHARS = 10_000;
const CHARS_PER_TOKEN = 4;

export class ContextBudgetGuard {
  public buildConfig(
    numCtx: number,
    overrides?: Partial<ContextBudgetConfig>,
  ): ContextBudgetConfig {
    return {
      numCtx: Math.max(1024, numCtx),
      maxOutputTokens: overrides?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      safetyRatio: overrides?.safetyRatio ?? DEFAULT_SAFETY_RATIO,
      compactionTriggerRatio: overrides?.compactionTriggerRatio ?? DEFAULT_COMPACTION_TRIGGER_RATIO,
    };
  }

  public computeInputBudget(config: ContextBudgetConfig): number {
    const rawAvailable = Math.max(512, config.numCtx - config.maxOutputTokens);
    return Math.max(512, Math.floor(rawAvailable * config.safetyRatio));
  }

  public measureUsage(input: ContextUsageInput, config: ContextBudgetConfig): ContextUsage {
    const inputBudgetTokens = this.computeInputBudget(config);
    const systemChars = input.systemOverheadChars ?? DEFAULT_SYSTEM_OVERHEAD_CHARS;
    const totalTokens =
      Math.ceil(systemChars / CHARS_PER_TOKEN) +
      estimateTokens(input.projectContext ?? "") +
      estimateTokens(input.history ?? "") +
      estimateTokens(input.workingHistory ?? "") +
      estimateTokens(input.attachments ?? "") +
      estimateTokens(input.userInput ?? "");

    const utilization = inputBudgetTokens > 0 ? totalTokens / inputBudgetTokens : 1;
    return {
      estimatedTokens: totalTokens,
      inputBudgetTokens,
      numCtx: config.numCtx,
      utilization,
      overTrigger: utilization >= config.compactionTriggerRatio,
      overBudget: totalTokens > inputBudgetTokens,
    };
  }

  public compactForTurn(input: CompactionInput, config: ContextBudgetConfig): CompactionResult {
    let projectContext = input.projectContext;
    let history = input.history;
    let workingHistory = input.workingHistory;
    const actions: string[] = [];

    const measure = (): ContextUsage =>
      this.measureUsage(
        {
          systemOverheadChars: input.systemOverheadChars,
          projectContext,
          history,
          workingHistory,
          userInput: input.userInput,
        },
        config,
      );

    let usage = measure();
    if (!usage.overTrigger) {
      return {
        projectContext,
        history,
        workingHistory,
        compacted: false,
        actions,
        usage,
      };
    }

    // Tier 1: Prune older tool-result rounds inside workingHistory
    if (workingHistory) {
      const pruned = pruneOlderToolRounds(workingHistory, 1);
      if (pruned.prunedCount > 0) {
        workingHistory = pruned.text;
        actions.push(`pruned ${pruned.prunedCount} older tool round(s)`);
        usage = measure();
      }
    }

    // Tier 2: Summarize older conversation turns in history while keeping recent turns verbatim
    if (usage.overTrigger && history.trim()) {
      const compactedHistory = this.compactConversationHistory(
        history,
        Math.max(200, Math.floor(usage.inputBudgetTokens * 0.25)),
      );
      if (compactedHistory !== history) {
        history = compactedHistory;
        actions.push("summarized older conversation turns");
        usage = measure();
      }
    }

    // Tier 3: Drop Repository Map from projectContext if still over budget (preserve Project Memory)
    if (usage.overBudget && projectContext.includes("# Repository Map")) {
      const stripped = this.stripRepoMap(projectContext);
      if (stripped !== projectContext) {
        projectContext = stripped;
        actions.push("dropped repository map to fit budget");
        usage = measure();
      }
    }

    // Tier 4: Hard-trim remaining workingHistory and history if still over budget
    if (usage.overBudget && workingHistory) {
      const excessTokens = usage.estimatedTokens - usage.inputBudgetTokens;
      const targetTokens = Math.max(120, estimateTokens(workingHistory) - excessTokens);
      const trimmed = truncateToTokenBudget(workingHistory, targetTokens);
      if (trimmed.truncated) {
        workingHistory = trimmed.text;
        actions.push("truncated working history");
        usage = measure();
      }
    }

    if (usage.overBudget && history) {
      const excessTokens = usage.estimatedTokens - usage.inputBudgetTokens;
      const targetTokens = Math.max(0, estimateTokens(history) - excessTokens);
      const trimmed = truncateToTokenBudget(history, targetTokens);
      if (trimmed.truncated) {
        history = trimmed.text;
        actions.push("truncated conversation history");
        usage = measure();
      }
    }

    return {
      projectContext,
      history,
      workingHistory,
      compacted: actions.length > 0,
      actions,
      usage,
    };
  }

  public capToolOutputs(outputs: unknown, maxTokens: number): unknown {
    if (maxTokens <= 0) return truncateJsonOutput(outputs, 400);
    const currentTokens = estimateJsonTokens(outputs);
    if (currentTokens <= maxTokens) return outputs;
    return truncateJsonOutput(outputs, maxTokens * CHARS_PER_TOKEN);
  }

  private compactConversationHistory(history: string, maxTokens: number): string {
    const turnBlocks = history.split(/\n(?=User: )/);
    if (turnBlocks.length <= 2) {
      return truncateToTokenBudget(history, maxTokens).text;
    }

    const recentTurns = turnBlocks.slice(-2).join("\n");
    const olderTurns = turnBlocks.slice(0, -2).join("\n");
    const recentTokens = estimateTokens(recentTurns);
    const summaryBudget = Math.max(100, maxTokens - recentTokens);
    const summary = summarizeTurnsDeterministic(olderTurns, summaryBudget);
    return summary ? `${summary}\n${recentTurns}` : recentTurns;
  }

  private stripRepoMap(projectContext: string): string {
    const mapIdx = projectContext.indexOf("\n\n# Repository Map");
    if (mapIdx !== -1) {
      return projectContext.slice(0, mapIdx).trim();
    }
    if (projectContext.startsWith("# Repository Map")) {
      return "";
    }
    return projectContext;
  }
}

export const contextBudgetGuard = new ContextBudgetGuard();
