import path from "node:path";
import { readdirSync, realpathSync } from "node:fs";
import type { FileSuggestion } from "../types/index.js";

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Resolve the farthest existing ancestor so non-existent targets created
 * through a symlinked directory are checked against the symlink's real path.
 */
function canonicalPath(target: string): string {
  let candidate = target;
  while (true) {
    try {
      return realpathSync(candidate);
    } catch (err: unknown) {
      if ((err as { code?: string }).code !== "ENOENT") return target;
      const parent = path.dirname(candidate);
      if (parent === candidate) return target;
      candidate = parent;
    }
  }
}

export function assertInsideProject(target: string, rootDir: string = process.cwd()): string {
  const root = path.resolve(rootDir);
  const cleaned =
    !target || target === "project-root" || target === "root" || target === "./" ? "." : target;
  const resolved = path.resolve(root, cleaned);
  if (!isWithin(root, resolved) || !isWithin(canonicalPath(root), canonicalPath(resolved))) {
    throw new Error(`Path "${target}" is outside project root.`);
  }
  return resolved;
}

export function mutationPath(args: unknown): string {
  if (args && typeof args === "object") {
    if ("path" in args && typeof (args as { path: unknown }).path === "string") {
      return (args as { path: string }).path;
    }
    if (
      "destination" in args &&
      typeof (args as { destination: unknown }).destination === "string"
    ) {
      return (args as { destination: string }).destination;
    }
    if ("source" in args && typeof (args as { source: unknown }).source === "string") {
      return (args as { source: string }).source;
    }
  }
  return "";
}

const IGNORE_PATTERNS = new Set(["node_modules", "dist", ".git", ".gemini", "package-lock.json"]);

let cachedFiles: FileSuggestion[] = [];
let lastScanTime = 0;
const CACHE_TTL_MS = 2000;

export function getProjectFiles(
  rootDir: string = process.cwd(),
  forceRefresh = false,
): FileSuggestion[] {
  const now = Date.now();
  if (!forceRefresh && cachedFiles.length > 0 && now - lastScanTime < CACHE_TTL_MS) {
    return cachedFiles;
  }

  try {
    const entries = readdirSync(rootDir, { recursive: true, withFileTypes: true });
    const results: FileSuggestion[] = [];

    for (const e of entries) {
      const full = path.join(e.parentPath || rootDir, e.name);
      const rel = path.relative(rootDir, full);
      const parts = rel.split(path.sep);

      let skip = false;
      for (const p of parts) {
        if (IGNORE_PATTERNS.has(p) || p.startsWith(".")) {
          skip = true;
          break;
        }
      }
      if (skip) continue;

      results.push({
        name: e.name,
        path: e.isDirectory() ? `${rel}/` : rel,
        isDir: e.isDirectory(),
      });
    }

    results.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.path.localeCompare(b.path);
    });

    cachedFiles = results;
    lastScanTime = now;
    return results;
  } catch {
    return [];
  }
}
