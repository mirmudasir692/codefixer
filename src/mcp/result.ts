export interface NormalizedMcpResult {
  ok: boolean;
  text: string;
  content: unknown[];
  structuredContent?: Record<string, unknown>;
  truncated: boolean;
  error: string | null;
}

interface McpContentBlock {
  type?: unknown;
  text?: unknown;
  mimeType?: unknown;
  data?: unknown;
  uri?: unknown;
  name?: unknown;
  resource?: {
    uri?: unknown;
    text?: unknown;
    mimeType?: unknown;
  };
}

function formatContentBlock(block: unknown): string {
  if (!block || typeof block !== "object") {
    return String(block ?? "");
  }
  const item = block as McpContentBlock;
  if (item.type === "text" && typeof item.text === "string") {
    return item.text;
  }
  if (item.type === "image") {
    const mime = typeof item.mimeType === "string" ? item.mimeType : "image";
    const bytes = typeof item.data === "string" ? item.data.length : 0;
    return `[image: ${mime}, ${bytes} base64 chars]`;
  }
  if (item.type === "audio") {
    const mime = typeof item.mimeType === "string" ? item.mimeType : "audio";
    return `[audio: ${mime}]`;
  }
  if (item.type === "resource_link") {
    const uri = typeof item.uri === "string" ? item.uri : "";
    const name = typeof item.name === "string" ? item.name : uri;
    return `[resource_link: ${name} (${uri})]`;
  }
  if (item.type === "resource" && item.resource && typeof item.resource === "object") {
    const uri = typeof item.resource.uri === "string" ? item.resource.uri : "";
    if (typeof item.resource.text === "string") {
      return `[resource ${uri}]\n${item.resource.text}`;
    }
    return `[resource ${uri}]`;
  }
  return JSON.stringify(block);
}

export function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (maxChars <= 0 || text.length <= maxChars) {
    return { text, truncated: false };
  }
  const omitted = text.length - maxChars;
  return {
    text: `${text.slice(0, maxChars)}\n... [truncated ${omitted} chars]`,
    truncated: true,
  };
}

export function normalizeMcpCallResult(
  raw: {
    content?: unknown[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  },
  maxOutputChars: number,
): NormalizedMcpResult {
  const blocks = Array.isArray(raw.content) ? raw.content : [];
  const joined = blocks.map(formatContentBlock).filter(Boolean).join("\n");
  const { text, truncated } = truncateText(joined, maxOutputChars);
  const isError = raw.isError === true;

  return {
    ok: !isError,
    text,
    content: blocks,
    ...(raw.structuredContent ? { structuredContent: raw.structuredContent } : {}),
    truncated,
    error: isError ? text || "MCP tool returned isError: true" : null,
  };
}
