import type { PruneToolRoundsResult, TruncateResult } from "../types/index.js";

const CHARS_PER_TOKEN = 4;
const DEFAULT_TRUNCATION_MARKER = "\n... [truncated to fit context budget]";

/**
 * Estimate token count using a fast 4-chars-per-token heuristic.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Estimate token count for any JSON-serializable value.
 */
export function estimateJsonTokens(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "string") return estimateTokens(value);
  try {
    return estimateTokens(JSON.stringify(value));
  } catch {
    return estimateTokens(String(value));
  }
}

/**
 * Truncate text to fit within a token budget, preserving the beginning.
 */
export function truncateToTokenBudget(
  text: string,
  maxTokens: number,
  marker: string = DEFAULT_TRUNCATION_MARKER,
): TruncateResult {
  if (maxTokens <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  const maxChars = maxTokens * CHARS_PER_TOKEN;
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  const sliceLen = Math.max(0, maxChars - marker.length);
  return {
    text: text.slice(0, sliceLen) + marker,
    truncated: true,
  };
}

/**
 * Cap a JSON-serializable tool result so it stays within maxChars.
 * Preserves structured `{ ok, ... }` shape when possible.
 */
export function truncateJsonOutput(value: unknown, maxChars: number): unknown {
  if (maxChars <= 0 || value === null || value === undefined) return value;

  if (typeof value === "string") {
    if (value.length <= maxChars) return value;
    const omitted = value.length - maxChars;
    return `${value.slice(0, maxChars)}\n... [truncated ${omitted} chars]`;
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    const str = String(value);
    return str.length <= maxChars ? str : `${str.slice(0, maxChars)}\n... [truncated]`;
  }

  if (serialized.length <= maxChars) return value;

  if (typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const previewBudget = Math.max(200, maxChars - 120);
    return {
      ...(typeof record.ok === "boolean" ? { ok: record.ok } : {}),
      ...(record.error !== undefined ? { error: record.error } : {}),
      truncated: true,
      preview: `${serialized.slice(0, previewBudget)}\n... [truncated ${serialized.length - previewBudget} chars]`,
    };
  }

  return `${serialized.slice(0, maxChars)}\n... [truncated ${serialized.length - maxChars} chars]`;
}

/**
 * Prune older tool-result rounds from text-mode workingHistory, keeping the
 * most recent `keepRecentRounds` rounds intact.
 */
export function pruneOlderToolRounds(
  workingHistory: string,
  keepRecentRounds = 1,
): PruneToolRoundsResult {
  if (!workingHistory) {
    return { text: workingHistory, prunedCount: 0 };
  }

  const marker = "\nAssistant attempted tools:\n";
  const parts = workingHistory.split(marker);
  if (parts.length <= 1 + keepRecentRounds) {
    return { text: workingHistory, prunedCount: 0 };
  }

  const prefix = parts[0];
  const roundBlocks = parts.slice(1);
  const cutoff = Math.max(0, roundBlocks.length - keepRecentRounds);
  let prunedCount = 0;

  const compactedBlocks = roundBlocks.map((block, index) => {
    if (index >= cutoff) return block;

    const resultsIdx = block.indexOf("\nTool results:\n");
    if (resultsIdx === -1) return block;

    const header = block.slice(0, resultsIdx);
    const resultBody = block.slice(resultsIdx + "\nTool results:\n".length);
    if (resultBody.length <= 240) return block;

    prunedCount++;
    const toolNames = [...resultBody.matchAll(/\[([a-zA-Z0-9_.-]+)\s+(?:result|FAILED)\]/g)].map(
      (m) => m[1],
    );
    const label = toolNames.length > 0 ? toolNames.join(", ") : "tool output";
    return `${header}\nTool results:\n[compacted earlier ${label} (${resultBody.length} chars)]\n`;
  });

  return {
    text: [prefix, ...compactedBlocks].join(marker),
    prunedCount,
  };
}

/**
 * Deterministically summarize older conversation turns into compact bullets
 * without requiring an extra LLM round-trip.
 */
export function summarizeTurnsDeterministic(turnsText: string, maxTokens: number): string {
  if (!turnsText.trim() || maxTokens <= 0) return "";

  const lines = turnsText.split("\n");
  const bullets: string[] = [];
  let currentRole: "User" | "Assistant" | null = null;
  let currentBuffer: string[] = [];

  const flush = (): void => {
    if (!currentRole || currentBuffer.length === 0) return;
    const collapsed = currentBuffer.join(" ").replace(/\s+/g, " ").trim();
    if (!collapsed) return;
    const clipped = collapsed.length > 160 ? `${collapsed.slice(0, 157)}...` : collapsed;
    bullets.push(`- ${currentRole}: ${clipped}`);
    currentBuffer = [];
  };

  for (const line of lines) {
    if (line.startsWith("User: ")) {
      flush();
      currentRole = "User";
      currentBuffer.push(line.slice("User: ".length));
    } else if (line.startsWith("Assistant: ")) {
      flush();
      currentRole = "Assistant";
      currentBuffer.push(line.slice("Assistant: ".length));
    } else if (/^\(used \d+ tool round\(s\)\)$/.test(line.trim())) {
      continue;
    } else if (line.trim()) {
      currentBuffer.push(line.trim());
    }
  }
  flush();

  if (bullets.length === 0) {
    return truncateToTokenBudget(turnsText, maxTokens).text;
  }

  const header = "[Earlier conversation summary]";
  const body = `${header}\n${bullets.join("\n")}`;
  return truncateToTokenBudget(body, maxTokens).text;
}

/**
 * Detect HTTP 400 / provider errors caused by exceeding the model's context window.
 */
export function isContextLengthError(err: unknown): boolean {
  const message =
    err instanceof Error
      ? `${err.message} ${String((err as { status?: unknown }).status ?? "")}`
      : String(err);
  const lower = message.toLowerCase();

  const hasContextPhrase =
    lower.includes("context length") ||
    lower.includes("context_length") ||
    lower.includes("context window") ||
    lower.includes("context size") ||
    lower.includes("maximum context") ||
    lower.includes("max_tokens") ||
    lower.includes("too many tokens") ||
    lower.includes("token limit") ||
    lower.includes("prompt is too long") ||
    lower.includes("num_ctx") ||
    lower.includes("exceeds the context");

  if (hasContextPhrase) return true;

  const status = (err as { status?: unknown } | null)?.status;
  if (status === 400 && (lower.includes("token") || lower.includes("context"))) {
    return true;
  }

  return false;
}
