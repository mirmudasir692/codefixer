import type { OutlineSymbol } from "../utils/outline.js";

export interface RepoMapCacheEntry {
  mtimeMs: number;
  size: number;
  symbols: OutlineSymbol[];
  imports: string[];
}

export interface RepoMapCache {
  version: number;
  files: Record<string, RepoMapCacheEntry>;
}

export interface RepoMapOptions {
  path?: string;
  focus?: string;
  maxTokens?: number;
}

export interface RepoMapResult {
  map: string;
  files: string[];
  filesIncluded: number;
  filesTotal: number;
  truncated: boolean;
}

export interface RepoMapperService {
  getParseCount(): number;
  invalidate(filePath?: string): void;
  buildMap(options?: RepoMapOptions): Promise<RepoMapResult>;
}
