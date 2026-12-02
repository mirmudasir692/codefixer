export interface ContextBudgetConfig {
  numCtx: number;
  maxOutputTokens: number;
  safetyRatio: number;
  compactionTriggerRatio: number;
}

export interface ContextUsageInput {
  systemOverheadChars?: number;
  projectContext?: string;
  history?: string;
  workingHistory?: string;
  attachments?: string;
  userInput?: string;
}

export interface ContextUsage {
  estimatedTokens: number;
  inputBudgetTokens: number;
  numCtx: number;
  utilization: number;
  overTrigger: boolean;
  overBudget: boolean;
}

export interface CompactionInput {
  projectContext: string;
  history: string;
  workingHistory: string;
  userInput: string;
  systemOverheadChars?: number;
}

export interface CompactionResult {
  projectContext: string;
  history: string;
  workingHistory: string;
  compacted: boolean;
  actions: string[];
  usage: ContextUsage;
}

export interface TruncateResult {
  text: string;
  truncated: boolean;
}

export interface PruneToolRoundsResult {
  text: string;
  prunedCount: number;
}
