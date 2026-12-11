# Codefixer

[![CI](https://github.com/mirmudasir692/codefixer/actions/workflows/ci.yml/badge.svg)](https://github.com/mirmudasir692/codefixer/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: ISC](https://img.shields.io/badge/license-ISC-blue.svg)](LICENSE)

Codefixer is a terminal coding agent powered by [Mirascope](https://mirascope.com). It inspects your repository, answers architectural questions, and makes targeted code changes with approval gates, persistent checkpoints, and a mode-aware tool surface.

It works with any OpenAI-compatible model endpoint, including local Ollama, LM Studio, and vLLM, plus hosted providers such as OpenAI, Groq, OpenRouter, Together, and DeepSeek.

> [!IMPORTANT]
> **Use a frontier model.** Codefixer drives its tools through **codemode**: the agent writes and executes JavaScript in a sandbox to call tools, chain observations, and recover from errors. That workflow demands strong code generation, instruction following, and long-context reasoning. Small or older local models will often fail to produce valid codemode, loop on errors, or ignore tool schemas. For reliable results, choose a current frontier model (for example a recent GPT, Claude, Gemini, or DeepSeek flagship model) rather than a small local model.

```text
❯ Fix the failing parser test and show me the diff

⚡ codemode: grep → read_file → edit_file → run_tests → git_diff
✓ 14 tests passed · changed src/parser.ts (+8 -3)
```

---

## Contents

- [Why Codefixer](#why-codefixer)
- [Architecture at a glance](#architecture-at-a-glance)
- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Models and providers](#models-and-providers)
- [How a turn works](#how-a-turn-works)
- [Ask vs Build](#ask-vs-build)
- [Permissions and safety](#permissions-and-safety)
- [Checkpoints, undo, and revert](#checkpoints-undo-and-revert)
- [Tools](#tools)
- [Sessions, memory, and context](#sessions-memory-and-context)
- [MCP bridge](#mcp-bridge)
- [Evaluation harness](#evaluation-harness)
- [CLI and REPL reference](#cli-and-repl-reference)
- [Development](#development)
- [Project layout](#project-layout)
- [Troubleshooting](#troubleshooting)
- [Documentation](#documentation)
- [License](#license)

---

## Why Codefixer

- **Inspects before it edits.** The agent combines `glob`, `grep`, `file_outline`, `repo_map`, and LSP queries before touching code.
- **Safe by default.** Mutations are approval-gated and snapshotted. `--read-only` / `--ask` removes write and shell tools from the advertised surface entirely.
- **Model agnostic.** Configure any OpenAI-compatible endpoint from inside the REPL; switch models without restarting. Because tools run through codemode, use a frontier model for dependable results.
- **Mode-aware tool loading.** Build mode lists core tools and discovers specialized tools on demand. Ask mode advertises only read-only tools.
- **Structured git.** Dedicated `git_status`, `git_diff`, `git_log`, `git_blame`, `git_branch`, `git_commit`, and `git_worktree` tools run allowlisted subcommands through `execFile` argv arrays, never a shell string.
- **Zero-risk rollback.** Every file mutation is checkpointed by SHA-256. Use `/undo` or `/revert` at any time.
- **Extensible.** The registry exposes 98 tools with the default GitHub presets, including GitHub, MCP, LSP, web, browser, memory, and code-intelligence tools.
- **Measurable.** A built-in evaluation harness runs tasks in isolated workspaces and compares models on pass rate, rounds, tokens, and tool accuracy.

---

## Architecture at a glance

```mermaid
flowchart LR
  U["User"] --> CLI["CLI / TUI"]
  CLI --> REPL["REPL event loop"]
  REPL --> K["Kernel"]
  K --> A["Agent<br/>Mirascope"]
  A --> CM["Codemode sandbox"]
  CM --> R["Tool registry"]
  R --> FS["Filesystem"]
  R --> SH["Shell + process"]
  R --> GIT["Structured git"]
  R --> INT["Search + LSP"]
  R --> WEB["Web + browser"]
  R --> GH["GitHub"]
  R --> MCP["MCP"]
  K --> H["Checkpoints + sessions"]
  K --> CTX["Project context<br/>repo map + memory"]
```

The kernel is intentionally small: it assembles context, calls the model, executes tools, enforces limits, and records metrics. Capabilities live in independently registered tools.

For internals, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Requirements

- **Node.js `>= 22`**
- **A frontier model on an OpenAI-compatible endpoint**
  - Local: Ollama on `http://localhost:11434` (small models are not recommended, see [Models and providers](#models-and-providers))
  - Hosted: OpenAI, Groq, OpenRouter, Together, DeepSeek, or another compatible gateway
- **Git** for the structured git tools
- Optional toolchains
  - TypeScript LSP: `npm install -g typescript-language-server typescript`
  - Python LSP: `npm install -g pyright`
  - Go LSP: `go install golang.org/x/tools/gopls@latest`
  - Rust LSP: `rustup component add rust-analyzer`
  - Browser tools use Playwright's headless Chromium

Codefixer is designed to run on Linux, macOS, and Windows terminals. In non-TTY environments it falls back to a plain readline loop.

---

## Installation

### Global install from GitHub

```bash
npm install -g github:mirmudasir692/codefixer --allow-git=all
codefixer
```

Modern npm versions disable git package fetching by default. The `--allow-git=all` flag enables it, or set it once:

```bash
npm config set allow-git=all
```

### Run without installing

```bash
npx --allow-git=all github:mirmudasir692/codefixer
```

### Local development

```bash
git clone https://github.com/mirmudasir692/codefixer.git
cd codefixer
npm install
npm run build
npm link
codefixer
```

Or run directly with `tsx`:

```bash
npm run dev
```

---

## Quick start

1. Start Codefixer inside a project:

   ```bash
   cd ~/my-project
   codefixer
   ```

2. Configure a model:

   ```text
   ❯ /configure-model
   Model URL: https://api.deepseek.com/v1
   API Key: sk-...
   Model Name: deepseek-chat
   ```

   Local endpoints such as Ollama work too, but codemode needs a frontier model;
   see [Models and providers](#models-and-providers).

3. Ask a question or request a change:

   ```text
   ❯ Explain how authentication works in this project
   ❯ Fix the failing test in src/parser.ts without editing the test file
   ❯ Refactor logger setup into src/logging/ and update all imports
   ```

4. Review approvals, then verify the result:

   ```text
   ❯ /history
   ❯ /undo
   ```

Useful first commands:

| Command            | Purpose                           |
| ------------------ | --------------------------------- |
| `/help`            | Show all REPL commands            |
| `/models`          | List and switch configured models |
| `/configure-model` | Add a new provider/model          |
| `/history`         | Inspect checkpoints               |
| `/undo`            | Revert the latest file change     |
| `/compact`         | Summarize older session history   |
| `/turbo [on\|off]` | Toggle auto-run mode at runtime   |
| `/review-command`  | Toggle command approval review    |

---

## Models and providers

Codefixer talks to OpenAI-compatible `chat/completions` endpoints. Models are saved in `~/.codefixer/models.json` (override with `CODEFIXER_MODELS_PATH`).

### Use frontier models only

Codemode means the agent operates by generating and running JavaScript that calls your tools. That amplifies model quality: a weak model produces broken codemode, misuses tool arguments, or fails to recover, while a frontier model chains tools reliably. Treat small quantized local models as experimental only. The endpoints below are listed for compatibility, not as an endorsement of every model they can serve.

### Common endpoints

| Provider   | Endpoint                         | API key     | Example model             |
| ---------- | -------------------------------- | ----------- | ------------------------- |
| Ollama     | `http://localhost:11434/v1`      | blank       | `qwen2.5-coder:7b`        |
| LM Studio  | `http://localhost:1234/v1`       | blank       | local model name          |
| vLLM       | `http://localhost:8000/v1`       | optional    | served model name         |
| OpenAI     | `https://api.openai.com/v1`      | `sk-...`    | `gpt-4o`                  |
| Groq       | `https://api.groq.com/openai/v1` | `gsk_...`   | `llama-3.3-70b-versatile` |
| OpenRouter | `https://openrouter.ai/api/v1`   | `sk-or-...` | provider/model            |
| Together   | `https://api.together.xyz/v1`    | key         | provider/model            |
| DeepSeek   | `https://api.deepseek.com/v1`    | `sk-...`    | `deepseek-chat`           |

### Switching models

```text
❯ /models
❯ /models 2
❯ /models deepseek-chat
❯ /model
❯ /model gpt-4o
```

`/configure-model` writes the URL, API key, and model name to the local models file. Treat that file as a secret.

### Environment overrides

| Variable                    | Purpose                                |
| --------------------------- | -------------------------------------- |
| `CODEFIXER_MODEL`           | Start with a model identifier          |
| `CODEFIXER_MODELS_PATH`     | Alternate `models.json` path           |
| `CODEFIXER_NUM_CTX`         | Total model context window             |
| `CODEFIXER_CONTEXT`         | `full`, `memory`, or `off`             |
| `CODEFIXER_CONTEXT_TOKENS`  | Project-context token budget           |
| `CODEFIXER_GITHUB_PRESET`   | Comma-separated GitHub tool presets    |
| `CODEFIXER_MCP_DEBUG`       | Set to `1` for MCP protocol debug logs |
| `GITHUB_TOKEN` / `GH_TOKEN` | GitHub authentication fallback         |

---

## How a turn works

```mermaid
sequenceDiagram
  autonumber
  participant U as User
  participant R as REPL
  participant K as Kernel
  participant A as Agent
  participant C as Codemode
  participant T as Tool
  participant P as Permissions

  U->>R: prompt
  R->>K: runTurn(prompt, history)
  K->>K: assemble context + @ attachments
  K->>A: call(history, input)
  A->>C: codemode(async () => { ... })
  C->>T: execute(name, args)
  T->>P: requestApproval() when gated
  P-->>T: allow or deny
  T-->>C: result
  C-->>A: observation
  A-->>K: next response
  alt finish called or limit reached
    K-->>R: TurnResult
    R-->>U: answer + transcript
  else more rounds
    K->>A: resume with observation
  end
```

Built-in limits keep a turn bounded:

| Limit                               | Value |
| ----------------------------------- | ----: |
| Tool rounds per turn                |    20 |
| File mutations per turn             |     3 |
| Repository-state mutations per turn |     2 |
| Repeated identical failures         |     2 |

Stop reasons are reported in the turn metrics: `round-limit`, `mutation-limit`, `stalled`, or `tool-error`.

---

## Ask vs Build

```mermaid
flowchart TD
  PM["Permission mode"] -->|"read-only / --ask"| ASK["Ask"]
  PM -->|"default / --yes / --yolo"| BUILD["Build"]
  ASK --> A1["Only read-only descriptors advertised"]
  ASK --> A2["Write, shell, destructive, MCP, GitHub hidden"]
  BUILD --> B1["Core tools listed in prompt"]
  BUILD --> B2["All tools callable"]
  B2 --> B3["Specialized tools via searchTools / describe"]
```

| Mode      | Start with                 | Tool surface         | Behavior                                         |
| --------- | -------------------------- | -------------------- | ------------------------------------------------ |
| **Ask**   | `--read-only`, `--ask`     | Read-only tools only | Inspect, explain, plan; no writes or commands    |
| **Build** | default, `--yes`, `--yolo` | All tools callable   | Read, edit, run commands, commit, use GitHub/MCP |

In Build mode the prompt lists core tools and exposes specialized tools through discovery:

```js
await codemode.searchTools("pull request");
await codemode.describe("createPullRequest");
await codemode.createPullRequest({ title: "...", head: "...", base: "main" });
```

The agent is rebuilt after the startup permission mode is applied, so Ask mode gets the restricted surface rather than only runtime denial.

---

## Permissions and safety

Codefixer asks before tools that can modify your project, run commands, or write to external systems.

```mermaid
flowchart TD
  A["Tool requests approval"] --> B{"risk is read?"}
  B -->|yes| ALLOW["allow"]
  B -->|no| C{"mode"}
  C -->|"read-only / --ask"| DENY["deny"]
  C -->|yolo| ALLOW
  C -->|"yes, non-destructive"| ALLOW
  C -->|default| D{"tool decision"}
  D -->|deny| DENY
  D -->|allow| ALLOW
  D -->|ask| E{"path rules"}
  E -->|deny match| DENY
  E -->|allow match| ALLOW
  E -->|no match| F{"interactive TTY?"}
  F -->|no| NONINT["deny"]
  F -->|yes| G["prompt user"]
  G -->|approved| ALLOW
  G -->|rejected| DENY
```

### Modes

| Flag                   | Behavior                                                                    |
| ---------------------- | --------------------------------------------------------------------------- |
| `--read-only`, `--ask` | Deny writes and command execution; read-only tools still work               |
| `--yes`, `-y`          | Allow writes and execution without prompting; destructive actions still ask |
| `--yolo`               | Allow everything, including destructive actions                             |
| _(default)_            | Ask before each gated action                                                |

In non-interactive environments, pending approvals are denied. Use `--yes`, `--yolo`, or a permission rule when running in CI.

### Approval prompts

When a tool needs approval, Codefixer rings the terminal bell (disable with `CODEFIXER_APPROVAL_SOUND=0`) and asks for a three-way decision:

| Choice   | Effect                                                                        |
| -------- | ----------------------------------------------------------------------------- |
| **yes**  | Allow this one action and continue                                            |
| **no**   | Deny this action                                                              |
| **skip** | Deny this action, tell the agent it was skipped, and let it continue the task |

Destructive actions still require typing `yes-really`; `skip` is available there too. Use `/review-command on` to require these prompts, or `/review-command off` to skip them.

### Turbo mode

`/turbo` toggles the same auto-run behavior as `--yolo` without restarting. While it is on, shell commands and file mutations run without approval prompts, including destructive actions. `/turbo off` restores the default approval flow. `/review-command` is the approval-oriented inverse: `/review-command on` restores prompts, and `/review-command off` enables turbo mode. Both commands are unavailable when the session started with `--read-only`.

### Permission config

Global config: `~/.codefixer/permissions.json`  
Project config: `.codefixer/permissions.json`

```json
{
  "default": "ask",
  "tools": {
    "run_shell": "ask",
    "delete_file": "deny"
  },
  "paths": [
    { "glob": "src/**", "tools": ["edit_file", "write_file"], "decision": "allow" },
    { "glob": "**/*.env", "decision": "deny" }
  ]
}
```

Decisions are `allow`, `ask`, or `deny`. `tools` matches tool names; `paths` matches the request target using globs. Project rules are tighten-only: they can add `ask` or `deny`, but cannot grant `allow` beyond the global config.

### Diff previews

Before `write_file`, `edit_file`, `insert_file`, `replace_lines`, `multi_edit`, or `apply_patch`, Codefixer renders a colored unified diff with added/removed counts. Large diffs are truncated.

### Structured git safety

- Commands run through `execFile("git", argv)` with no shell string.
- Only allowlisted git subcommands are permitted.
- Flag-like refs and paths (`--force`, `HEAD~1`, `../`, absolute paths) are rejected.
- Force-push, reset-hard, clean, rebase, and amend are not expressible through the git tools.
- `git_commit` requires explicit paths or explicit `includeAllStaged: true`.
- `git_worktree remove` refuses a dirty worktree unless `force: true` is approved.

### Execution sandbox

- Generated codemode runs in a Node `vm` context with no `process`, `require`, or dynamic code generation. Host capabilities are exposed through VM-created wrappers, so model code cannot reach host constructors to escape the sandbox.
- Paths are resolved against the project root with `path.relative` containment checks and symlink resolution; sibling-prefix and `..` paths are rejected.
- Diagnostic, SQL, package-install, and file-diff commands are built as argument arrays (`execFile`) rather than shell strings, so model-generated paths and queries cannot inject commands.
- Destructive shell commands are classified by executable and flags (in any order), including chained commands and `find -delete`; they still require confirmation in `--yes` mode.

---

## Checkpoints, undo, and revert

Every file mutation is preceded by a content-addressed snapshot.

```mermaid
sequenceDiagram
  autonumber
  participant T as Mutating tool
  participant H as HistoryManager
  participant B as Blob store
  participant C as checkpoints.json
  participant U as User

  T->>H: snapshot before mutation
  H->>B: write SHA-256 blob
  H->>C: append checkpoint
  T->>T: apply write/edit/delete
  U->>H: /undo or /revert
  H->>C: read checkpoint
  H->>B: read blob
  H->>T: restore file state
```

Storage lives under `.codefixer/history/`:

```text
.codefixer/
  history/
    blobs/<sha256>
    checkpoints.json
```

Rollback is user-driven and deterministic. The model is never asked to revert its own changes.

```text
❯ /history
❯ /undo
❯ /revert 2
❯ /revert cp_1732304910_a1b2c3
❯ /revert file src/parser.ts
```

---

## Tools

The registry exposes **98 tools** with the default GitHub presets. The GitHub subset is preset-dependent.

### Filesystem

| Tool              | Purpose                                    |
| ----------------- | ------------------------------------------ |
| `list_directory`  | List files and folders                     |
| `read_file`       | Read line-numbered file content            |
| `read_many_files` | Batch-read multiple files                  |
| `write_file`      | Create or overwrite a file                 |
| `edit_file`       | Exact search-and-replace                   |
| `insert_file`     | Insert content after a line                |
| `replace_lines`   | Replace an inclusive line range            |
| `delete_file`     | Delete with checkpointing                  |
| `move_file`       | Move or rename                             |
| `copy_file`       | Copy file or directory                     |
| `apply_patch`     | Apply a unified diff                       |
| `multi_edit`      | Multiple replacements in one atomic edit   |
| `undo_edit`       | Revert the last edit or a file snapshot    |
| `tree`            | ASCII directory tree                       |
| `diff_files`      | Unified diff between files or against HEAD |
| `file_info`       | Metadata without reading the whole file    |

### Search and code intelligence

| Tool               | Purpose                             |
| ------------------ | ----------------------------------- |
| `glob`             | Find paths by pattern               |
| `grep`             | Search file contents with regex     |
| `file_outline`     | Extract symbols and line numbers    |
| `semantic_search`  | Lexical relevance search            |
| `list_definitions` | Find symbol definitions             |
| `find_references`  | Find symbol usages                  |
| `get_diagnostics`  | Run type checks or linters          |
| `repo_map`         | Ranked repository symbol/import map |

### LSP

| Tool                   | Purpose                                        |
| ---------------------- | ---------------------------------------------- |
| `hover_info`           | Type signature and documentation at a position |
| `go_to_implementation` | Find implementations of an interface or method |
| `rename_symbol`        | Type-aware workspace rename                    |
| `format_file`          | Format via language server or Prettier         |

LSP tools start the external language server on demand. Missing binaries produce an actionable error.

### Shell and process

| Tool                   | Purpose                           |
| ---------------------- | --------------------------------- |
| `run_shell`            | Run a command                     |
| `run_shell_background` | Start a long-running command      |
| `kill_process`         | Stop a background process         |
| `list_processes`       | List session processes and output |
| `run_tests`            | Run tests with structured results |

### Git

| Tool           | Purpose                                       |
| -------------- | --------------------------------------------- |
| `git_status`   | Branch, upstream, ahead/behind, change groups |
| `git_diff`     | Per-file stats and unified patches            |
| `git_log`      | Structured commit history                     |
| `git_blame`    | Line-level commit/author/date                 |
| `git_branch`   | List, create, or switch branches              |
| `git_commit`   | Commit explicit paths                         |
| `git_worktree` | List, add, or remove managed worktrees        |

### Web and browser

| Tool                   | Purpose                                   |
| ---------------------- | ----------------------------------------- |
| `web_fetch`            | Fetch a URL via GET/POST                  |
| `web_search`           | Search the web                            |
| `http_request`         | Arbitrary HTTP request                    |
| `browser_open`         | Open a URL in headless Chromium           |
| `browser_screenshot`   | Capture a PNG                             |
| `browser_console_logs` | Inspect console, page, and network errors |

### Memory and tasks

| Tool           | Purpose                         |
| -------------- | ------------------------------- |
| `memory_read`  | Read durable project memory     |
| `memory_write` | Add, update, or remove memory   |
| `todo_read`    | Read the session TODO list      |
| `todo_write`   | Update the session TODO list    |
| `scratchpad`   | Persistent notes and hypotheses |

### Environment and advanced

| Tool              | Purpose                                |
| ----------------- | -------------------------------------- |
| `env_info`        | OS, runtime, and toolchain information |
| `get_env`         | Read an environment variable           |
| `set_env`         | Set a session environment variable     |
| `install_package` | Install npm/pnpm/yarn/pip dependencies |
| `execute_sql`     | Run SQL against SQLite                 |
| `delegate_task`   | Delegate an isolated research task     |
| `schedule_task`   | Schedule a deferred task               |
| `edit_notebook`   | Read or modify Jupyter cells           |

### GitHub

Up to 34 tools depending on `CODEFIXER_GITHUB_PRESET`; defaults are `code-review` and `pr-author`. Capabilities include pull requests, reviews, comments, commits, branches, files, checks, statuses, and code search. GitHub write tools are approval-gated.

### MCP

| Tool             | Purpose                                            |
| ---------------- | -------------------------------------------------- |
| `list_mcp_tools` | Discover servers, inspect one, or search the cache |
| `call_mcp_tool`  | Call a tool on a connected server                  |

### Control

| Tool          | Purpose                     |
| ------------- | --------------------------- |
| `finish`      | End the turn with a summary |
| `ask_user`    | Ask a clarifying question   |
| `notify_user` | Send a progress update      |

`finish`, `ask_user`, `notify_user`, and `codemode` are direct tools. Everything else is called inside `codemode`.

---

## Sessions, memory, and context

### Sessions

Sessions are stored in `.codefixer/sessions.db` (SQLite).

```text
❯ /sessions
❯ /session new "parser refactor"
❯ /session load <id>
❯ /session rename "new title"
❯ /session rm <id>
❯ /compact
```

`/compact` summarizes older entries while keeping recent turns verbatim.

### Project memory

Durable facts live in `.codefixer/memory.md`:

```text
❯ /memory
❯ /memory add commands npm test
❯ /memory add conventions Use ESM imports with .js extensions
❯ /memory rm <id>
❯ /memory clear
```

Memory entries are capped at 300 characters. Likely secrets are rejected.

### Context controls

| Variable                   | Effect                              |
| -------------------------- | ----------------------------------- |
| `CODEFIXER_CONTEXT=off`    | Disable project memory and repo map |
| `CODEFIXER_CONTEXT=memory` | Include memory but not the repo map |
| `CODEFIXER_CONTEXT=full`   | Include memory and repo map         |
| `CODEFIXER_CONTEXT_TOKENS` | Project-context token budget        |
| `CODEFIXER_NUM_CTX`        | Total model context window          |

The kernel compacts in tiers: prune old tool rounds, summarize older turns, drop the repo map, then hard-trim history.

---

## MCP bridge

Codefixer connects to MCP servers over stdio or HTTP/SSE without hardcoded integrations.

Global: `~/.codefixer/mcp.json`  
Project: `.codefixer/mcp.json`

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest"]
    },
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
    }
  },
  "settings": {
    "connectTimeoutMs": 15000,
    "callTimeoutMs": 60000,
    "maxOutputChars": 20000,
    "idleTimeoutMs": 600000
  }
}
```

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Connecting: list_mcp_tools(server)
  Connecting --> Connected: handshake + tools/list
  Connecting --> Failed: timeout or error
  Failed --> Connecting: /mcp reconnect
  Connected --> Idle: idleTimeoutMs
  Connected --> Disabled: /mcp disable
  Disabled --> Connecting: /mcp reconnect
```

- Lazy by default: no process starts until a tool needs the server.
- `list_mcp_tools({})` returns the catalog without connecting.
- `list_mcp_tools({ server })` connects and caches tool schemas.
- `list_mcp_tools({ query })` searches the cache without starting a process.
- Project configs require one-time SHA-256 trust confirmation.
- Non-read-only MCP calls prompt for approval unless listed in `autoApprove`.

REPL commands:

```text
❯ /mcp
❯ /mcp tools [server]
❯ /mcp reconnect <server>
❯ /mcp disable <server>
```

---

## Evaluation harness

The harness runs tasks in isolated temporary workspaces, verifies the result, and records model metrics.

```mermaid
flowchart LR
  T["Task JSON"] --> L["loadEvalTasks"]
  F["Fixture"] --> W["Isolated tmp workspace"]
  L --> R["runEvalSuite"]
  W --> R
  R --> A["runTurn(model)"]
  A --> D["detect changed files"]
  D --> V["verifyCommand"]
  V --> P["pass / fail"]
  P --> S["summary + report JSON"]
  S --> C["--compare baseline"]
```

```bash
# Fast, deterministic self-check (no model calls)
npm run eval -- --mock

# Run selected models and tasks
npm run eval -- --models deepseek-chat,gpt-4o --tasks bugfix-calc,tdd-greet

# Compare against a previous report
npm run eval -- --models deepseek-chat --compare .codefixer/evals/eval-2026-01-01.json
```

Each task declares a fixture, prompt, optional verification command, forbidden files, optional text assertion, round limit, and timeout. The runner records pass rate, average tokens, tool accuracy, average rounds, and per-task failure reasons.

Reports are written to `.codefixer/evals/` by default.

---

## CLI and REPL reference

### CLI flags

| Flag                       | Effect                                          |
| -------------------------- | ----------------------------------------------- |
| `--resume <id>`, `-r <id>` | Resume a saved session                          |
| `--continue`, `-c`         | Resume the most recent session                  |
| `--read-only`, `--ask`     | Ask mode: read-only tool surface                |
| `--yes`, `-y`              | Allow writes/execution without prompting        |
| `--yolo`                   | Allow everything, including destructive actions |

### REPL commands

| Command                         | Purpose                                |
| ------------------------------- | -------------------------------------- |
| `/help`                         | List commands                          |
| `/configure-model`              | Add a provider/model                   |
| `/models [name\|index]`         | List or switch models                  |
| `/model [name]`                 | Show or switch the active model        |
| `/messages`                     | List messages and change counts        |
| `/sessions`                     | List saved sessions                    |
| `/session new [title]`          | Create a session                       |
| `/session load <id>`            | Load a session                         |
| `/session rename <title>`       | Rename the active session              |
| `/session rm <id>`              | Delete a session                       |
| `/history`                      | Show recent checkpoints                |
| `/undo`                         | Revert the latest change               |
| `/revert <n>`                   | Revert changes from message `n` onward |
| `/revert <id>`                  | Revert to a checkpoint                 |
| `/revert file <path>`           | Restore one file                       |
| `/memory`                       | List memory                            |
| `/memory add [category] <text>` | Add memory                             |
| `/memory rm <id>`               | Remove memory                          |
| `/memory clear`                 | Clear memory                           |
| `/mcp`                          | List MCP servers                       |
| `/mcp tools [server]`           | Inspect MCP tools                      |
| `/mcp reconnect <server>`       | Reconnect a server                     |
| `/mcp disable <server>`         | Disable a server                       |
| `/compact`                      | Summarize older session history        |
| `/turbo [on\|off]`              | Toggle auto-run mode at runtime        |
| `/review-command [on\|off]`     | Toggle command approval review         |
| `/clear`                        | Clear the screen                       |
| `exit`, `quit`                  | Exit                                   |

### Keyboard shortcuts

| Key                   | Action                                            |
| --------------------- | ------------------------------------------------- |
| `Enter`               | Send input or accept autocomplete                 |
| `Shift+Enter`         | Insert a new line                                 |
| `↑` / `↓`             | History or suggestions                            |
| `←` / `→`             | Move cursor                                       |
| `Tab`                 | Accept suggestion                                 |
| `Esc`                 | Close suggestions                                 |
| `Esc` `Esc`           | Interrupt the running agent (press twice quickly) |
| `PageUp` / `PageDown` | Scroll transcript (mouse wheel also works)        |
| `Ctrl+C`              | Clear line; interrupt the agent; exit when idle   |
| `Ctrl+U`              | Clear line                                        |
| `Ctrl+A` / `Ctrl+E`   | Start/end of line                                 |

Pasted text is inserted literally: embedded newlines create new lines instead of
submitting, and bracketed-paste mode keeps large multi-line clipboard content
intact. While the agent is running you can keep editing a draft in the input box;
`Enter` adds a line instead of submitting until the turn finishes or you
interrupt it.

> `Shift+Enter` requires a terminal that reports it separately from `Enter`.
> Codefixer enables the Kitty keyboard protocol automatically and also accepts
> the common `ESC+Enter`, `Ctrl+J`, and xterm modifyOtherKeys encodings. If your
> terminal still sends plain `Enter` for `Shift+Enter` (for example, VS Code's
> default keybindings), bind it to send `\u001b\r`:
>
> ```json
> {
>   "key": "shift+enter",
>   "command": "workbench.action.terminal.sendSequence",
>   "args": { "text": "\u001b\r" },
>   "when": "terminalFocus"
> }
> ```

### `@` mentions

Type `@` followed by a path to attach a file or directory preview to the next turn:

```text
❯ Refactor @src/parser.ts and update its callers
```

---

## Development

```bash
npm run dev          # run from source with tsx
npm run build        # type-check and compile to dist/
npm test             # node:test suite
npm run lint         # eslint
npm run format       # prettier --write
npm run format:check # prettier --check
npm run eval -- --mock
```

The pre-commit hook runs `lint-staged` through Husky.

For the full contributor workflow, see [CONTRIBUTING.md](CONTRIBUTING.md).

---

## Project layout

```text
src/
├── index.ts            CLI entry and flag parsing
├── repl.ts             TUI and plain REPL loops
├── loop.ts             Public turn API
├── core/
│   ├── agent.ts        Mirascope call and prompt
│   ├── kernel.ts       Turn loop and limits
│   ├── contextBudget.ts
│   ├── projectContext.ts
│   ├── history.ts      Checkpoints and rollback
│   ├── sessionStore.ts SQLite sessions
│   ├── models.ts
│   ├── memory.ts
│   ├── repomap.ts
│   ├── registry.ts
│   ├── session.ts
│   └── worktree.ts
├── codemode/           Sandbox, descriptors, discovery
├── tools/              Tool definitions by capability
├── mcp/                MCP config, connection, cache
├── lsp/                Language server client
├── browser/            Playwright manager
├── ui/                 TUI, ANSI, approvals
├── utils/              Permissions, paths, git, eval helpers
├── types/              Shared domain types
├── constants/          LSP and MCP constants
└── eval/               Evaluation runner
evals/
├── tasks/              Eval task definitions
└── fixtures/           Isolated fixture projects
docs/
└── ARCHITECTURE.md     Runtime and extension deep-dive
```

---

## Troubleshooting

| Symptom                         | Cause                        | Fix                                                                |
| ------------------------------- | ---------------------------- | ------------------------------------------------------------------ |
| `No model configured`           | No active model              | Run `/configure-model` or set `CODEFIXER_MODEL`                    |
| Invalid codemode or tool errors | Weak or small local model    | Switch to a frontier model; codemode is demanding                  |
| Approvals denied in CI          | Non-interactive terminal     | Use `--yes`, `--yolo`, or permission rules                         |
| `No language server configured` | Unsupported extension        | Use a supported language or install a server                       |
| LSP tool fails to start         | Server binary missing        | Install the server shown in the error                              |
| MCP server skipped              | Project config untrusted     | Approve the trust prompt or remove the config                      |
| Context errors on a local model | Window too small             | Lower `CODEFIXER_CONTEXT_TOKENS` or set `CODEFIXER_CONTEXT=memory` |
| Git tool refuses a ref          | Unsafe or unsupported syntax | Use a simple branch/tag/SHA                                        |
| Worktree removal blocked        | Dirty worktree               | Commit/stash changes, or approve `force: true`                     |

---

## Documentation

- [Architecture](docs/ARCHITECTURE.md) — runtime, tool surface, permissions, MCP, evaluation, extension points
- [Contributing](CONTRIBUTING.md) — setup, standards, adding tools and eval tasks, PR checklist

---

## License

ISC. See [LICENSE](LICENSE).
