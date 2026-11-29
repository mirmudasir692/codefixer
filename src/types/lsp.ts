export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export interface LspLocationLink {
  targetUri: string;
  targetRange: LspRange;
  targetSelectionRange: LspRange;
}

export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

export interface LspTextDocumentEdit {
  textDocument: {
    uri: string;
    version?: number | null;
  };
  edits: LspTextEdit[];
}

export interface LspWorkspaceEdit {
  changes?: Record<string, LspTextEdit[]>;
  documentChanges?: Array<LspTextDocumentEdit | { kind: string; uri?: string }>;
}

export interface LspMarkupContent {
  kind: string;
  value: string;
}

export type LspHoverContentItem = string | { language: string; value: string };

export interface LspHoverResult {
  contents: LspMarkupContent | LspHoverContentItem | LspHoverContentItem[];
  range?: LspRange;
}

export interface LspServerConfig {
  id: string;
  command: string;
  args: string[];
  extensions: string[];
  installHint: string;
}

export interface LspServerCapabilities {
  hoverProvider?: boolean | Record<string, unknown>;
  implementationProvider?: boolean | Record<string, unknown>;
  definitionProvider?: boolean | Record<string, unknown>;
  renameProvider?: boolean | { prepareProvider?: boolean };
  documentFormattingProvider?: boolean | Record<string, unknown>;
}

export interface LspJsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface LspJsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

export interface LspJsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface LspJsonRpcResponse {
  jsonrpc: "2.0";
  id?: number | null;
  result?: unknown;
  error?: LspJsonRpcError;
  method?: string;
  params?: unknown;
}

export type AppliedFileEdit = {
  file: string;
  edits: number;
};

export interface AppliedWorkspaceEdit {
  filesChanged: number;
  editsCount: number;
  changes: AppliedFileEdit[];
  modifiedPaths: string[];
}

export type LspToolLocation = {
  file: string;
  line: number;
  character: number;
  preview: string;
};

export interface LspClientService {
  readonly capabilities: LspServerCapabilities;
  readonly isAlive: boolean;
  start(): Promise<void>;
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params: unknown): void;
  ensureDocumentOpen(filePath: string): Promise<string>;
  syncIfOpen(filePath: string, content: string): void;
  shutdown(): Promise<void>;
}

export interface LspManagerService {
  getClientForFile(filePath: string): Promise<LspClientService>;
  syncFileIfOpen(filePath: string, content: string): void;
  applyWorkspaceEdit(
    workspaceEdit: LspWorkspaceEdit,
    dryRun?: boolean,
  ): Promise<AppliedWorkspaceEdit>;
  shutdownAll(): Promise<void>;
}
