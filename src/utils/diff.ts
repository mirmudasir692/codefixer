import type { DiffPreview } from "../types/permissions.js";

export interface DiffOptions {
  context?: number;
  maxLines?: number;
}

type DiffOpType = " " | "-" | "+";

interface DiffOp {
  type: DiffOpType;
  text: string;
}

interface Hunk {
  oldStart: number;
  newStart: number;
  oldCount: number;
  newCount: number;
  ops: DiffOp[];
}

const DEFAULT_CONTEXT = 3;
const DEFAULT_MAX_LINES = 120;
const MAX_INPUT_LINES = 1000;
const MAX_CELLS = 1_000_000;

function toLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function positionalOps(before: string[], after: string[]): DiffOp[] {
  const ops: DiffOp[] = [];
  const max = Math.max(before.length, after.length);

  for (let i = 0; i < max; i++) {
    const oldLine = before[i];
    const newLine = after[i];

    if (oldLine === newLine) {
      if (oldLine !== undefined) ops.push({ type: " ", text: oldLine });
      continue;
    }

    if (oldLine !== undefined) ops.push({ type: "-", text: oldLine });
    if (newLine !== undefined) ops.push({ type: "+", text: newLine });
  }

  return ops;
}

function computeOps(before: string[], after: string[]): DiffOp[] {
  const oldCount = before.length;
  const newCount = after.length;

  if (oldCount === 0) return after.map((text) => ({ type: "+", text }));
  if (newCount === 0) return before.map((text) => ({ type: "-", text }));
  if (oldCount > MAX_INPUT_LINES || newCount > MAX_INPUT_LINES || oldCount * newCount > MAX_CELLS) {
    return positionalOps(before, after);
  }

  const table: number[][] = Array.from({ length: oldCount + 1 }, () =>
    new Array<number>(newCount + 1).fill(0),
  );

  for (let i = oldCount - 1; i >= 0; i--) {
    for (let j = newCount - 1; j >= 0; j--) {
      table[i][j] =
        before[i] === after[j]
          ? table[i + 1][j + 1] + 1
          : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;

  while (i < oldCount && j < newCount) {
    if (before[i] === after[j]) {
      ops.push({ type: " ", text: before[i] });
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      ops.push({ type: "-", text: before[i] });
      i++;
    } else {
      ops.push({ type: "+", text: after[j] });
      j++;
    }
  }

  while (i < oldCount) ops.push({ type: "-", text: before[i++] });
  while (j < newCount) ops.push({ type: "+", text: after[j++] });

  return ops;
}

function buildHunks(ops: DiffOp[], context: number): Hunk[] {
  const changeIndexes: number[] = [];

  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type !== " ") changeIndexes.push(i);
  }

  if (changeIndexes.length === 0) return [];

  const ranges: Array<{ start: number; end: number }> = [];
  let start = Math.max(0, changeIndexes[0] - context);
  let end = Math.min(ops.length - 1, changeIndexes[0] + context);

  for (const index of changeIndexes.slice(1)) {
    if (index - context <= end + 1) {
      end = Math.min(ops.length - 1, index + context);
    } else {
      ranges.push({ start, end });
      start = Math.max(0, index - context);
      end = Math.min(ops.length - 1, index + context);
    }
  }

  ranges.push({ start, end });

  const oldLineAt: number[] = [];
  const newLineAt: number[] = [];
  let oldLine = 1;
  let newLine = 1;

  for (let i = 0; i < ops.length; i++) {
    oldLineAt[i] = oldLine;
    newLineAt[i] = newLine;
    if (ops[i].type !== "+") oldLine++;
    if (ops[i].type !== "-") newLine++;
  }

  return ranges.map(({ start: rangeStart, end: rangeEnd }) => {
    const slice = ops.slice(rangeStart, rangeEnd + 1);

    return {
      oldStart: oldLineAt[rangeStart],
      newStart: newLineAt[rangeStart],
      oldCount: slice.filter((op) => op.type !== "+").length,
      newCount: slice.filter((op) => op.type !== "-").length,
      ops: slice,
    };
  });
}

export function buildDiff(
  path: string,
  before: string,
  after: string,
  options: DiffOptions = {},
): DiffPreview {
  if (before === after) {
    return { path, unified: "", added: 0, removed: 0, truncated: false };
  }

  const context = options.context ?? DEFAULT_CONTEXT;
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const ops = computeOps(toLines(before), toLines(after));

  let added = 0;
  let removed = 0;

  for (const op of ops) {
    if (op.type === "+") added++;
    else if (op.type === "-") removed++;
  }

  const lines: string[] = [`--- a/${path}`, `+++ b/${path}`];

  for (const hunk of buildHunks(ops, context)) {
    lines.push(`@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`);
    for (const op of hunk.ops) lines.push(`${op.type}${op.text}`);
  }

  let truncated = false;

  if (lines.length > maxLines) {
    truncated = true;
    lines.length = Math.max(3, maxLines - 1);
    lines.push("... (diff truncated)");
  }

  return {
    path,
    unified: lines.join("\n"),
    added,
    removed,
    truncated,
  };
}
