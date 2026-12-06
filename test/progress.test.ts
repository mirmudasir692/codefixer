import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { looksLikeProgressUpdate } from "../src/utils/index.js";

describe("looksLikeProgressUpdate", () => {
  test("detects a model that narrates the next step instead of calling a tool", () => {
    assert.equal(looksLikeProgressUpdate("Next, let's explore the CodeFixer repository."), true);
    assert.equal(looksLikeProgressUpdate("Now I will inspect the config files."), true);
    assert.equal(looksLikeProgressUpdate("First, let me read the README."), true);
    assert.equal(
      looksLikeProgressUpdate(
        "I have found the projects loader. Next, I'll check how the data files are rendered.",
      ),
      true,
    );
  });

  test("does not treat a real answer as a progress update", () => {
    assert.equal(looksLikeProgressUpdate("The project uses Next.js and Tailwind CSS."), false);
    assert.equal(looksLikeProgressUpdate("Done. I added the project to data/projects.ts."), false);
    assert.equal(looksLikeProgressUpdate(""), false);
    assert.equal(looksLikeProgressUpdate("   "), false);
  });
});
