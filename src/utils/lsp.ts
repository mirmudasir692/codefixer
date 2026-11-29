import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LSP_LANGUAGE_IDS, LSP_SERVER_CONFIGS } from "../constants/index.js";
import type {
  LspHoverContentItem,
  LspHoverResult,
  LspLocation,
  LspLocationLink,
  LspPosition,
  LspServerConfig,
  LspTextEdit,
  LspWorkspaceEdit,
} from "../types/index.js";

export function filePathToUri(filePath: string): string {
  return pathToFileURL(path.resolve(process.cwd(), filePath)).href;
}

export function uriToFilePath(uri: string): string {
  if (uri.startsWith("file://")) {
    return fileURLToPath(uri);
  }
  return uri;
}

export function getLanguageId(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return LSP_LANGUAGE_IDS[ext] ?? "plaintext";
}

export function getServerConfigForFile(filePath: string): LspServerConfig | undefined {
  const ext = path.extname(filePath).toLowerCase();
  return LSP_SERVER_CONFIGS.find((cfg) => cfg.extensions.includes(ext));
}

export function toZeroBasedPosition(line: number, character: number): LspPosition {
  return {
    line: Math.max(0, line - 1),
    character: Math.max(0, character - 1),
  };
}

function formatHoverItem(item: LspHoverContentItem): string {
  if (typeof item === "string") return item;
  return item.language ? `\`\`\`${item.language}\n${item.value}\n\`\`\`` : item.value;
}

export function formatHoverContents(contents: LspHoverResult["contents"]): string {
  if (Array.isArray(contents)) {
    return contents.map(formatHoverItem).filter(Boolean).join("\n\n").trim();
  }
  if (typeof contents === "object" && contents !== null && "kind" in contents) {
    return contents.value.trim();
  }
  return formatHoverItem(contents).trim();
}

export function normalizeLocations(
  raw: LspLocation | LspLocation[] | LspLocationLink[] | null | undefined,
): LspLocation[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const result: LspLocation[] = [];
  for (const item of items) {
    if ("uri" in item && "range" in item) {
      result.push(item);
    } else if ("targetUri" in item && "targetSelectionRange" in item) {
      result.push({ uri: item.targetUri, range: item.targetSelectionRange });
    }
  }
  return result;
}

function computeLineOffsets(content: string): number[] {
  const offsets = [0];
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

function positionToOffset(content: string, offsets: number[], pos: LspPosition): number {
  const lineIndex = Math.min(Math.max(0, pos.line), offsets.length - 1);
  const lineStart = offsets[lineIndex];
  const nextLineStart = lineIndex + 1 < offsets.length ? offsets[lineIndex + 1] : content.length;
  const lineEnd =
    nextLineStart > lineStart && content.charCodeAt(nextLineStart - 1) === 10
      ? nextLineStart - 1
      : nextLineStart;
  return Math.min(lineStart + Math.max(0, pos.character), lineEnd);
}

export function applyTextEdits(content: string, edits: LspTextEdit[]): string {
  if (edits.length === 0) return content;
  const offsets = computeLineOffsets(content);
  const resolved = edits
    .map((edit) => ({
      start: positionToOffset(content, offsets, edit.range.start),
      end: positionToOffset(content, offsets, edit.range.end),
      newText: edit.newText,
    }))
    .sort((a, b) => (b.start !== a.start ? b.start - a.start : b.end - a.end));

  let updated = content;
  for (const edit of resolved) {
    updated = updated.slice(0, edit.start) + edit.newText + updated.slice(edit.end);
  }
  return updated;
}

export function extractWorkspaceChanges(edit: LspWorkspaceEdit): Map<string, LspTextEdit[]> {
  const byUri = new Map<string, LspTextEdit[]>();
  if (edit.changes) {
    for (const [uri, edits] of Object.entries(edit.changes)) {
      const existing = byUri.get(uri) ?? [];
      existing.push(...edits);
      byUri.set(uri, existing);
    }
  }
  if (edit.documentChanges) {
    for (const change of edit.documentChanges) {
      if ("textDocument" in change && Array.isArray(change.edits)) {
        const uri = change.textDocument.uri;
        const existing = byUri.get(uri) ?? [];
        existing.push(...change.edits);
        byUri.set(uri, existing);
      }
    }
  }
  return byUri;
}

export function encodeLspMessage(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf-8");
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
  return Buffer.concat([header, body]);
}

export function parseLspFrames(buffer: Buffer): { messages: unknown[]; remaining: Buffer } {
  const messages: unknown[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    const headerEnd = buffer.indexOf("\r\n\r\n", offset, "ascii");
    if (headerEnd === -1) break;

    const headerText = buffer.toString("ascii", offset, headerEnd);
    const match = /Content-Length:\s*(\d+)/i.exec(headerText);
    if (!match) {
      offset = headerEnd + 4;
      continue;
    }

    const contentLength = Number.parseInt(match[1], 10);
    const bodyStart = headerEnd + 4;
    const bodyEnd = bodyStart + contentLength;
    if (bodyEnd > buffer.length) break;

    const jsonText = buffer.toString("utf-8", bodyStart, bodyEnd);
    try {
      const parsed: unknown = JSON.parse(jsonText);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        messages.push(parsed);
      }
    } catch {}
    offset = bodyEnd;
  }

  return {
    messages,
    remaining: offset === 0 ? buffer : buffer.subarray(offset),
  };
}
