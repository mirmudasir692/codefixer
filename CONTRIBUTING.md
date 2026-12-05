# Contributing to Codefixer

Thanks for taking the time to improve Codefixer. This guide covers the development setup, coding standards, test commands, and the concrete steps for adding tools, permissions, and evaluation tasks.

By participating, you agree to keep discussions respectful and to license your contributions under the project's [ISC License](LICENSE).

---

## Contents

- [Ways to contribute](#ways-to-contribute)
- [Before you start](#before-you-start)
- [Development setup](#development-setup)
- [Project orientation](#project-orientation)
- [Quality gates](#quality-gates)
- [Coding standards](#coding-standards)
- [Adding a tool](#adding-a-tool)
- [Adding a permission rule](#adding-a-permission-rule)
- [Adding an evaluation task](#adding-an-evaluation-task)
- [Changing the prompt or kernel](#changing-the-prompt-or-kernel)
- [Commit and pull request process](#commit-and-pull-request-process)
- [Release checklist](#release-checklist)
- [Reporting bugs and security issues](#reporting-bugs-and-security-issues)

---

## Ways to contribute

- Fix bugs or improve error messages.
- Add or harden tools.
- Add evaluation tasks and fixtures.
- Improve documentation and examples.
- Add tests for edge cases and failure paths.
- Improve local-model support and tool-call reliability.
- Report reproducibility issues with specific commands and output.

Small, focused pull requests are easier to review and safer to merge. If a change is large, open an issue or discussion first.

---

## Before you start

Read these two documents:

1. [README.md](README.md) — installation, commands, tools, safety model.
2. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — runtime, turn lifecycle, permissions, MCP, evaluation.

The most important design constraints:

- The kernel stays small; capabilities belong in tools.
- Every mutation must be approval-gated and checkpointed.
- Tools must return JSON-serializable results.
- Ask mode must never advertise write, shell, or destructive tools.
- New behavior needs a test, not just a passing build.

---

## Development setup

### Requirements

- Node.js `>= 22`
- npm
- Git
- Optional: Ollama or another OpenAI-compatible endpoint for live testing
- Optional: language servers, Playwright browser binaries, MCP servers

### Install

```bash
git clone https://github.com/mirmudasir692/codefixer.git
cd codefixer
npm install
```

`npm install` runs the `prepare` script, which executes Husky and builds the project.

### Run from source

```bash
npm run dev
```

### Build

```bash
npm run build
```

This runs `tsc`, emits to `dist/`, and marks `dist/index.js` executable.

### Link the CLI

```bash
npm link
codefixer
```

### Configure a model for manual testing

Inside the REPL:

```text
❯ /configure-model
```

Or start with an environment variable:

```bash
CODEFIXER_MODEL=ollama/qwen2.5-coder:7b npm run dev
```

---

## Project orientation

| Path                       | Responsibility                                |
| -------------------------- | --------------------------------------------- |
| `src/index.ts`             | CLI entry, flag parsing                       |
| `src/repl.ts`              | TUI/plain REPL, slash commands                |
| `src/core/kernel.ts`       | Turn loop, tool execution, limits, metrics    |
| `src/core/agent.ts`        | Mirascope call, prompt, model activation      |
| `src/core/registry.ts`     | Tool registry                                 |
| `src/codemode/`            | Sandbox, descriptors, discovery control tools |
| `src/tools/`               | Tool definitions by capability                |
| `src/utils/permissions/`   | Approval policy and config                    |
| `src/utils/toolModes.ts`   | Ask/Build classification                      |
| `src/core/history.ts`      | Checkpoints and rollback                      |
| `src/core/sessionStore.ts` | SQLite session persistence                    |
| `src/mcp/`                 | MCP config, connection, cache, manager        |
| `src/lsp/`                 | Language server client and manager            |
| `src/browser/`             | Playwright browser manager                    |
| `src/eval/` + `evals/`     | Evaluation runner, tasks, fixtures            |
| `src/types/`               | Shared domain types                           |

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full system map.

---

## Quality gates

Run all of these before opening a pull request:

```bash
npm run build
npm test
npm run lint
npm run format:check
npm run eval -- --mock
```

| Command                  | What it checks             |
| ------------------------ | -------------------------- |
| `npm run build`          | TypeScript strict compile  |
| `npm test`               | Unit and integration tests |
| `npm run lint`           | ESLint                     |
| `npm run format:check`   | Prettier                   |
| `npm run eval -- --mock` | Eval harness and fixtures  |

Useful during development:

```bash
npm run format          # write formatting
npm run lint:fix        # auto-fix lint issues
npx tsx --test --watch test/**/*.test.ts
```

The Husky pre-commit hook runs `lint-staged`.

The current GitHub Actions workflow builds the project. Run the full test suite locally; do not rely on CI to catch test failures.

---

## Coding standards

### TypeScript

- `strict` mode is enabled.
- Do not use `any`. Use precise types, `unknown`, or generics.
- Use type-only imports where possible; the ESLint config enforces this.
- Use explicit member accessibility in classes (`public`, `private`, `protected`).
- Keep modules focused. Prefer a new file over growing an already-large module.
- Throw for programmer errors; return structured errors for tool failures.

### Tool contract

Tools should return JSON-serializable objects. A failed tool call should look like:

```ts
return { ok: false, error: "Human-readable reason" };
```

A successful tool call should include `ok: true` and `error: null` when the result shape uses that convention.

Some tools return typed interfaces with optional properties. Mirascope may reject those directly; the existing pattern is:

```ts
return result as unknown as JsonValue;
```

Use this only when the value is genuinely JSON-serializable.

### Validation

Use Zod schemas for every tool input. Describe parameters so the model can call them correctly:

```ts
validator: z.object({
  path: z.string().describe("File path relative to the project root"),
  line: z.number().int().positive().describe("1-based line number"),
}),
```

### Safety

- Never build shell command strings from untrusted input.
- Use `execFile` with argv arrays, or the existing `runGit` helper.
- Validate paths with `assertInsideProject`.
- Use `requestApproval` before any write, execute, destructive, or external write action.
- Do not weaken Ask mode by adding a mutating tool to the read-only allowlist.

### Formatting

Prettier configuration:

- double quotes,
- semicolons,
- 2-space indentation,
- trailing commas,
- 100-character print width.

Run `npm run format` before committing.

### File and naming conventions

- TypeScript files use `kebab-case` or `snake_case` matching the surrounding folder.
- Tool names use `snake_case` (`read_file`, `git_status`).
- GitHub tool names come from `@github-tools/sdk` and use `camelCase`.
- Test files live in `test/` and end with `.test.ts`.

---

## Adding a tool

### 1. Define the tool

Create or extend a file in `src/tools/`. Follow the existing `llm.defineTool` pattern:

```ts
import { llm } from "mirascope";
import { z } from "zod";
import type { JsonValue } from "../types/index.js";
import { assertInsideProject, errorMessage, requestApproval } from "../utils/index.js";

export const exampleTool = llm.defineTool({
  name: "example_tool",
  description: "One or two sentences describing when to use this tool.",
  validator: z.object({
    path: z.string().describe("File path relative to the project root"),
  }),
  tool: async ({ path: filePath }): Promise<JsonValue> => {
    try {
      const resolved = assertInsideProject(filePath);

      const approval = await requestApproval({
        tool: "example_tool",
        risk: "read",
        title: "Inspect file",
        target: resolved,
      });
      if (!approval.allowed) {
        return { ok: false, denied: true, error: approval.reason };
      }

      return { ok: true, path: resolved, error: null } as unknown as JsonValue;
    } catch (err: unknown) {
      return { ok: false, error: errorMessage(err) };
    }
  },
});
```

### 2. Choose the risk level

| Risk          | Use for                                          |
| ------------- | ------------------------------------------------ |
| `read`        | Pure reads with no side effects                  |
| `write`       | Creating or modifying project files              |
| `exec`        | Running commands or tests                        |
| `destructive` | Deletion, force operations, irreversible actions |

Read requests are always allowed by policy. Everything else goes through the approval pipeline.

### 3. Register the tool

In `src/tools/index.ts`:

```ts
import { exampleTool } from "./example.js";

registry.register("example_tool", exampleTool);
```

Add it to the exports at the bottom if other modules need the definition.

### 4. Classify it for Ask/Build

Edit `src/utils/toolModes.ts`:

- Add read-only tools to `READ_ONLY_TOOLS`.
- Add common tools to `CORE_TOOLS` if they should appear in the Build-mode prompt.
- Leave specialized or mutating tools out of both; Build mode can still call them, and Ask mode will hide them.

When in doubt, do not add a tool to `READ_ONLY_TOOLS`. Ask mode is intentionally conservative.

### 5. Add tests

Create or extend a test in `test/`:

```ts
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { registry } from "../src/core/registry.js";
import "../src/tools/index.js";
import { configurePermissions, resetPermissions } from "../src/utils/permissions/index.js";

describe("example_tool", () => {
  test("returns structured output", async () => {
    configurePermissions({ mode: "yolo" });
    try {
      const result = await registry.execute("example_tool", { path: "package.json" });
      assert.equal((result as { ok: boolean }).ok, true);
    } finally {
      resetPermissions();
    }
  });
});
```

Cover:

- the success path,
- invalid arguments,
- permission denial in `read-only` mode,
- path traversal and flag-like input where relevant.

### 6. Update the docs

Add the tool to the appropriate table in `README.md`. If it changes the architecture or safety model, update `docs/ARCHITECTURE.md` too.

---

## Adding a permission rule

Permission behavior lives in `src/utils/permissions/`:

- `policy.ts` evaluates `allow`, `ask`, and `deny`.
- `config.ts` loads and validates config files.
- `commands.ts` detects destructive shell commands.

If you add a new risk class or decision source:

1. Update `src/types/permissions.ts`.
2. Update `evaluatePermission`.
3. Add tests in `test/permissions.test.ts` and `test/permission-tools.test.ts`.
4. Document the behavior in `README.md`.

Keep project-level rules tighten-only. A project config must not be able to grant broader access than the global config.

---

## Adding an evaluation task

Evaluation tasks are data-driven JSON files in `evals/tasks/`.

### 1. Create a fixture

Add a small, self-contained project under `evals/fixtures/<name>/`. Fixtures should:

- fail before the agent runs,
- pass with a correct solution,
- run offline,
- use a fast, standard test command,
- avoid installing dependencies during the evaluation.

Example fixture:

```text
evals/fixtures/example-js/
├── package.json
├── src/example.mjs
└── test/example.test.mjs
```

### 2. Add the task

```json
{
  "id": "bugfix-example",
  "category": "bugfix",
  "description": "Fix the failing example test without editing the test.",
  "fixture": "evals/fixtures/example-js",
  "prompt": "Fix the failing test in src/example.mjs without modifying test/example.test.mjs.",
  "verifyCommand": "npm test",
  "forbiddenFiles": ["test/example.test.mjs"],
  "maxRounds": 10,
  "timeoutMs": 180000
}
```

Categories are `qa`, `bugfix`, `refactor`, `tdd`, and `negative`.

### 3. Update the mock runner

`mockExecuteTurn` in `src/eval/runner.ts` currently special-cases a few task IDs. If you add a task and want `npm run eval -- --mock` to pass, add the corresponding mock behavior there. Otherwise the mock suite will report the new task as failed.

### 4. Run it

```bash
npm run eval -- --mock --tasks bugfix-example
npm run eval -- --models qwen2.5-coder:7b --tasks bugfix-example
```

Verify:

- the fixture fails before the fix,
- the verification command fails on the fixture,
- a correct solution makes it pass,
- forbidden files are unchanged.

---

## Changing the prompt or kernel

The prompt lives in `src/core/agent.ts`; the turn loop lives in `src/core/kernel.ts`.

Before changing either:

1. Read the current rules and limits.
2. Identify which behavior you are changing and why.
3. Add or update tests that demonstrate the change.
4. Run the eval suite before and after.

Guidelines:

- Prefer tool descriptions and schemas over long prompt rules.
- Do not add instructions that contradict the tool surface for the active mode.
- Keep limits explicit. If you raise a limit, explain the failure mode it prevents.
- Do not make the prompt depend on a specific model unless the dependency is unavoidable.

---

## Commit and pull request process

### Branches

Use a descriptive branch name:

```text
feat/add-git-worktree-tool
fix/read-only-tool-filtering
docs/architecture-diagrams
```

### Commits

The repository uses conventional commit prefixes:

```text
feat: add structured git worktree tool
fix: hide mutating tools in Ask mode
refactor: split eval helpers
docs: add architecture diagrams
test: cover permission denial paths
chore: update dependencies
```

Keep commits focused. Avoid mixing refactors, features, and formatting in one commit.

### Pull request checklist

- [ ] The change is scoped and described clearly.
- [ ] `npm run build` passes.
- [ ] `npm test` passes.
- [ ] `npm run lint` passes.
- [ ] `npm run format:check` passes.
- [ ] `npm run eval -- --mock` passes.
- [ ] New behavior has tests.
- [ ] Tool changes are registered and classified in `src/utils/toolModes.ts`.
- [ ] Safety behavior is preserved or improved.
- [ ] README/docs are updated when behavior changes.
- [ ] No secrets, tokens, or local paths are committed.

### Review expectations

Reviewers will check:

- correctness and failure handling,
- safety and approval behavior,
- test quality, not just coverage,
- consistency with existing patterns,
- prompt/tool-surface impact,
- documentation accuracy.

---

## Release checklist

For maintainers:

```bash
npm run build
npm test
npm run lint
npm run format:check
npm run eval -- --mock
npm pack --dry-run
```

Then:

1. Update the version in `package.json`.
2. Commit and tag the release.
3. Publish or install from the tag.
4. Verify `codefixer --help` and a quick REPL turn.
5. Confirm `dist/`, `README.md`, and `LICENSE` are included in the package.

---

## Reporting bugs and security issues

For bugs, include:

- Codefixer version or commit SHA,
- Node version and OS,
- model/provider and endpoint type,
- exact command or prompt,
- relevant tool output or error,
- whether the issue reproduces with `npm run eval -- --mock`.

For security issues, do not open a public issue with exploit details. Contact the maintainer privately through GitHub and include a minimal reproduction.

---

## License

By contributing, you agree that your contribution is licensed under the [ISC License](LICENSE).
