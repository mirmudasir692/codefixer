import type { ApprovalRequest, DiffPreview } from "../types/permissions.js";
import { logger } from "../utils/logger.js";
import { BOLD, colors, paint } from "./ansi.js";

function formatDiffLine(line: string): string {
  if (line.startsWith("+++") || line.startsWith("---")) return paint(line, colors.dim);
  if (line.startsWith("@@")) return paint(line, colors.cyan);
  if (line.startsWith("+")) return paint(line, colors.green);
  if (line.startsWith("-")) return paint(line, colors.red);
  return paint(line, colors.dim);
}

export function formatDiffPreview(preview: DiffPreview): string {
  return preview.unified.split("\n").map(formatDiffLine).join("\n");
}

export function renderApproval(request: ApprovalRequest): void {
  const lines: string[] = [paint(`\n[${request.tool}] ${request.title}`, colors.orange, BOLD)];

  for (const detail of request.details ?? []) {
    lines.push(paint(`  ${detail}`, colors.dim));
  }

  if (request.preview) {
    if (request.preview.unified) {
      lines.push(
        paint(
          `  ${request.preview.path} (+${request.preview.added} -${request.preview.removed})`,
          colors.dim,
        ),
      );
      lines.push(formatDiffPreview(request.preview));
    } else {
      lines.push(paint(`  ${request.preview.path} (no textual changes)`, colors.dim));
    }
  }

  logger.info(lines.join("\n"));
}
