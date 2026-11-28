import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyTextEdits,
  encodeLspMessage,
  extractWorkspaceChanges,
  formatHoverContents,
  getLanguageId,
  getServerConfigForFile,
  normalizeLocations,
  parseLspFrames,
  toZeroBasedPosition,
} from "../src/utils/lsp.js";
import { registry } from "../src/core/registry.js";
import "../src/tools/index.js";

describe("LSP utilities", () => {
  it("encodes and parses chunked JSON-RPC frames including UTF-8", () => {
    const msg1 = { jsonrpc: "2.0", id: 1, result: { text: "héllo 🚀" } };
    const msg2 = { jsonrpc: "2.0", id: 2, result: null };
    const combined = Buffer.concat([encodeLspMessage(msg1), encodeLspMessage(msg2)]);

    const splitAt = Math.floor(combined.length / 2);
    const first = parseLspFrames(combined.subarray(0, splitAt));
    const second = parseLspFrames(Buffer.concat([first.remaining, combined.subarray(splitAt)]));

    const all = [...first.messages, ...second.messages];
    assert.equal(all.length, 2);
    assert.deepEqual(all[0], msg1);
    assert.deepEqual(all[1], msg2);
    assert.equal(second.remaining.length, 0);
  });

  it("applies multiple text edits in reverse order without offset drift", () => {
    const source = "const foo = 1;\nconst bar = foo + foo;\n";
    const updated = applyTextEdits(source, [
      {
        range: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } },
        newText: "renamed",
      },
      {
        range: { start: { line: 1, character: 12 }, end: { line: 1, character: 15 } },
        newText: "renamed",
      },
      {
        range: { start: { line: 1, character: 18 }, end: { line: 1, character: 21 } },
        newText: "renamed",
      },
    ]);
    assert.equal(updated, "const renamed = 1;\nconst bar = renamed + renamed;\n");
  });

  it("extracts workspace edits from both changes and documentChanges", () => {
    const map = extractWorkspaceChanges({
      changes: {
        "file:///a.ts": [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            newText: "x",
          },
        ],
      },
      documentChanges: [
        {
          textDocument: { uri: "file:///b.ts", version: 1 },
          edits: [
            {
              range: { start: { line: 1, character: 0 }, end: { line: 1, character: 2 } },
              newText: "yz",
            },
          ],
        },
      ],
    });
    assert.equal(map.get("file:///a.ts")?.length, 1);
    assert.equal(map.get("file:///b.ts")?.length, 1);
  });

  it("formats hover contents and normalizes locations", () => {
    assert.equal(
      formatHoverContents({ kind: "markdown", value: "```ts\nconst x: number\n```" }),
      "```ts\nconst x: number\n```",
    );
    assert.equal(
      formatHoverContents(["first", { language: "ts", value: "type A = string" }]),
      "first\n\n```ts\ntype A = string\n```",
    );

    const locs = normalizeLocations([
      {
        targetUri: "file:///impl.ts",
        targetRange: { start: { line: 4, character: 0 }, end: { line: 4, character: 10 } },
        targetSelectionRange: { start: { line: 4, character: 6 }, end: { line: 4, character: 10 } },
      },
    ]);
    assert.equal(locs.length, 1);
    assert.equal(locs[0].uri, "file:///impl.ts");
    assert.equal(locs[0].range.start.character, 6);
  });

  it("resolves language IDs, server configs, and 0-based positions", () => {
    assert.equal(getLanguageId("src/app.ts"), "typescript");
    assert.equal(getLanguageId("main.py"), "python");
    assert.equal(getServerConfigForFile("src/app.tsx")?.id, "typescript");
    assert.equal(getServerConfigForFile("README.md"), undefined);
    assert.deepEqual(toZeroBasedPosition(10, 5), { line: 9, character: 4 });
  });
});

describe("LSP tool registration", () => {
  it("registers all four LSP tools in the global registry", () => {
    for (const name of ["hover_info", "go_to_implementation", "rename_symbol", "format_file"]) {
      assert.ok(registry.get(name), `Expected tool ${name} to be registered`);
    }
  });
});
