const LEADING_INTENT =
  /^(?:next|now|then|first|second|third|finally|let me|let's|i'?ll|i will|i am going to|i'?m going to)\b/i;
const ACTION_INTENT =
  /\b(?:explore|inspect|read|check|examine|look|review|scan|search|start|begin|continue|proceed|move on|dig into|open|implement|add|update|create|edit|write|modify|fix|run|execute|apply)\b/i;
const FUTURE_INTENT =
  /\b(?:next|now|then)\b[^.\n]{0,120}\b(?:explore|inspect|read|check|examine|look|review|scan|search|start|begin|continue|proceed|move on|dig into|open|implement|add|update|create|edit|write|modify|fix|run|execute|apply)\b/i;

/**
 * Heuristic for a response that narrates the next step instead of doing it.
 * Weak tool-using models often end a turn with "Next, let's inspect…" and the
 * provider reports that as a normal final answer.
 */
export function looksLikeProgressUpdate(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  const first = trimmed.slice(0, 300);
  const last = trimmed.slice(-300);
  if (LEADING_INTENT.test(first) && ACTION_INTENT.test(first)) return true;
  return FUTURE_INTENT.test(last);
}
