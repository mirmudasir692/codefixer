import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { detectOutlineLanguage, extractSymbols, extractImports } from "../src/utils/outline.js";

describe("Outline extraction", () => {
  test("extracts TypeScript symbols and imports", () => {
    const code = [
      'import { foo } from "./foo.js";',
      "export interface User { id: string }",
      'export type Role = "admin" | "user";',
      "export class AuthService {}",
      "export async function login(name: string) {}",
      "export const handler = (x: number) => x + 1;",
    ].join("\n");

    assert.equal(detectOutlineLanguage("src/auth.ts"), "typescript");
    const symbols = extractSymbols(code, "typescript");
    assert.deepEqual(
      symbols.map((s) => [s.name, s.kind, s.line]),
      [
        ["User", "interface", 2],
        ["Role", "type", 3],
        ["AuthService", "class", 4],
        ["login", "function", 5],
        ["handler", "function", 6],
      ],
    );
    assert.deepEqual(extractImports(code, "typescript"), ["./foo.js"]);
  });

  test("extracts Python symbols and imports", () => {
    const code = [
      "from pkg.mod import helper",
      "import os",
      "class Worker:",
      "    pass",
      "async def run(x):",
      "    return x",
    ].join("\n");

    assert.equal(detectOutlineLanguage("worker.py"), "python");
    const symbols = extractSymbols(code, "python");
    assert.deepEqual(
      symbols.map((s) => [s.name, s.kind, s.line]),
      [
        ["Worker", "class", 3],
        ["run", "function", 5],
      ],
    );
    assert.deepEqual(extractImports(code, "python"), ["pkg.mod", "os"]);
  });
});
