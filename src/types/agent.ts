import type { TurnMetrics } from "./eval.js";

export interface ConfiguredModel {
  name: string;
  url: string;
  apiKey?: string;
  numCtx?: number;
  createdAt?: number;
}

export type TurnResult = {
  text: string;
  transcriptLine: string;
  toolRounds: number;
  finished: boolean;
  finishSummary?: string;
  metrics?: TurnMetrics;
};

export type StopReason = "mutation-limit" | "round-limit" | "stalled" | "tool-error" | null;

export type ParsedToolCall = {
  name: string;
  args: string;
};

export type MessageEntry = {
  index: number;
  text: string;
};

export type ReplState = {
  sessionId: string;
  messageIndex: number;
};

export interface AgentToolCall {
  name: string;
  args: unknown;
}

export interface AgentUsage {
  inputTokens?: number;
  outputTokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  promptTokens?: number;
  completionTokens?: number;
}

export interface AgentCallResponse {
  toolCalls?: AgentToolCall[];
  usage?: AgentUsage;
  executeTools: () => Promise<unknown>;
  resume: (content: unknown) => Promise<AgentCallResponse>;
  text: () => string | undefined;
}
