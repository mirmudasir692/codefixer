# Architecture

Codefixer is a terminal coding agent built around a small kernel, a pluggable tool registry, and a mode-aware tool surface. This document describes how the pieces fit together for contributors and anyone extending the agent.

For installation and usage, see [README.md](../README.md). For development workflow, see [CONTRIBUTING.md](../CONTRIBUTING.md).

---

## Design goals

1. **Small kernel, wide surface.** The turn loop stays compact. Capabilities live in independently registered tools.
2. **Model agnostic.** Any OpenAI-compatible endpoint can drive the agent. Provider and model details live in configuration, not in the kernel.
3. **Safe by default.** Every mutation is approval-gated and checkpointed. Destructive operations require explicit confirmation.
4. **Ask vs Build.** The advertised tool surface depends on the permission mode, not just runtime denial.
5. **Observable.** Every turn produces structured metrics: rounds, tool calls, schema errors, execution errors, token estimates, and stop reason.
6. **Testable.** Core behavior is covered by unit/integration tests, and the evaluation harness exercises end-to-end tasks in isolated workspaces.

---

## System map

```mermaid
flowchart TB
  subgraph Entry["Entry layer"]
    IDX["src/index.ts<br/>CLI flags"]
    REPL["src/repl.ts<br/>TUI + plain REPL"]
  end

  subgraph Runtime["Core runtime"]
    KERNEL["kernel.ts<br/>turn loop + limits"]
    AGENT["agent.ts<br/>Mirascope call"]
    BUDGET["contextBudget.ts<br/>compaction"]
    CONTEXT["projectContext.ts<br/>memory + repo map"]
    HISTORY["history.ts<br/>checkpoints"]
    SESSIONS["sessionStore.ts<br/>SQLite sessions"]
  end

  subgraph Execution["Tool execution"]
    CODEMODE["codemode/<br/>sandbox + descriptors"]
    REGISTRY["registry.ts"]
  end

  subgraph Tools["Tool surfaces"]
    FS["Filesystem"]
    SHELL["Shell + process"]
    GIT["Structured git"]
    INTEL["Search + LSP"]
    WEB["Web + browser"]
    GH["GitHub"]
    MCP["MCP gateway"]
  end

  IDX --> REPL
  REPL --> KERNEL
  KERNEL --> AGENT
  KERNEL --> BUDGET
  KERNEL --> CONTEXT
  KERNEL --> HISTORY
  KERNEL --> SESSIONS
  AGENT --> CODEMODE
  CODEMODE --> REGISTRY
  REGISTRY --> FS
  REGISTRY --> SHELL
  REGISTRY --> GIT
  REGISTRY --> INTEL
  REGISTRY --> WEB
  REGISTRY --> GH
  REGISTRY --> MCP
```

The registry is the single source of truth for tool definitions. `codemode` builds descriptors from the registry, filtering by the active tool mode.

---

## Startup

`src/index.ts` parses CLI flags into `startRepl({ resumeSessionId, permissionMode })`.

```mermaid
sequenceDiagram
  autonumber
  participant CLI as src/index.ts
  participant REPL as startRepl
  participant PERM as permissions
  participant AGENT as agent.ts
  participant MODEL as model config
  participant MCP as mcpManager

  CLI->>REPL: { resumeSessionId, permissionMode }
  REPL->>PERM: configurePermissions({ mode })
  REPL->>AGENT: rebuildCodeAgent()
  Note over AGENT: Build codemode surface<br/>for the active ToolMode
  REPL->>MODEL: initActiveModel()
  MODEL-->>AGENT: activateConfiguredModel()
  REPL->>MCP: startBackgroundInit()
  REPL->>REPL: startTuiRepl() or startPlainRepl()
```

The rebuild step matters. `codeAgent` is created at module import time, before the CLI permission mode is applied. Rebuilding after `configurePermissions()` ensures Ask mode gets the restricted tool surface rather than only runtime denial.

---

## Turn lifecycle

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
  alt native tool call
    A->>C: codemode(async () => { ... })
    C->>T: execute(name, args)
  else text fallback
    A->>K: tool-call text
    K->>T: parse + execute
  end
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

### Turn limits

| Limit                               | Value | Stop reason      |
| ----------------------------------- | ----: | ---------------- |
| Tool rounds per turn                |    20 | `round-limit`    |
| File mutations per turn             |     3 | `mutation-limit` |
| Repository-state mutations per turn |     2 | `mutation-limit` |
| Repeated identical failures         |     2 | `stalled`        |
| Fatal tool error                    |     — | `tool-error`     |

Repository-state mutations cover `git_commit`, mutating `git_branch` actions, and mutating `git_worktree` actions. They are counted separately from file mutations because their arguments are not file-shaped.

---

## Context assembly

Each turn composes:

- **Project memory** from `.codefixer/memory.md`.
- **Repository map** from `.codefixer/repomap.json` (symbol/import ranked).
- **Conversation history** from the active session.
- **Attachments** from `@path` mentions.
- **Working history** from the current turn.
- **User input**.

`contextBudget.ts` measures the estimated input against the model context window and compacts in tiers:

```mermaid
flowchart TD
  M["Measure estimated input"] --> T{"Over compaction trigger?"}
  T -->|no| OK["Use context as-is"]
  T -->|yes| T1["Tier 1: prune older tool-result rounds"]
  T1 --> T2{"Still over trigger?"}
  T2 -->|yes| T2b["Tier 2: summarize older turns<br/>keep recent turns verbatim"]
  T2 -->|no| OK
  T2b --> T3{"Over budget?"}
  T3 -->|yes| T3b["Tier 3: drop repository map<br/>keep project memory"]
  T3 -->|no| OK
  T3b --> T4{"Still over budget?"}
  T4 -->|yes| T4b["Tier 4: hard-trim working history<br/>then conversation history"]
  T4 -->|no| OK
  T4b --> OK
```

Context mode and budgets are configured with:

| Variable                   | Default                   | Meaning                      |
| -------------------------- | ------------------------- | ---------------------------- |
| `CODEFIXER_CONTEXT`        | `full`                    | `full`, `memory`, or `off`   |
| `CODEFIXER_CONTEXT_TOKENS` | 350 small / 2000 other    | Project-context token budget |
| `CODEFIXER_NUM_CTX`        | model or provider default | Total model context window   |

Projects with small local models can keep prompts lean by setting `CODEFIXER_CONTEXT=memory` or lowering `CODEFIXER_CONTEXT_TOKENS`.

---

## Tool surface and codemode

By default, the model receives four direct tools:

- `codemode`
- `finish`
- `ask_user`
- `notify_user`

Everything else is called inside a `codemode` script. MCP servers configured with `expose: "direct"` can register additional direct tools at runtime.

```js
async () => {
  const pkg = await codemode.read_file({ path: "package.json" });
  const diff = await codemode.git_diff({ paths: ["src"] });
  return { pkg, diff };
};
```

`codemode` executes the arrow function in a Node `vm` sandbox with:

- no `process`, `require`, `eval`, or dynamic code generation,
- a timeout,
- frozen console capture,
- provider functions exposed as `codemode.<toolName>`.

### Descriptor generation

```mermaid
flowchart LR
  REG["Tool registry"] --> MODE{"Active ToolMode"}
  MODE -->|ask| RO["Read-only allowlist"]
  MODE -->|build| ALL["All non-control tools"]
  RO --> DESC["Codemode descriptors"]
  ALL --> DESC
  DESC --> PROMPT["Compact prompt index"]
  DESC --> SEARCH["searchTools(query)"]
  DESC --> DESCRIBE["describe(name)"]
```

- **Ask mode** advertises only explicitly read-only tools. Write, shell, destructive, MCP, GitHub, and unclassified tools are absent from the sandbox and cannot be described or searched.
- **Build mode** keeps every tool callable but lists only core tools in the prompt. Specialized tools are discovered with `searchTools` / `describe`.

The read-only and core sets live in `src/utils/toolModes.ts`.

---

## Permission pipeline

```mermaid
flowchart TD
  A["Tool requests approval"] --> B{"risk is read?"}
  B -->|yes| ALLOW["allow"]
  B -->|no| C{"permission mode"}
  C -->|"read-only / --ask"| DENY["deny"]
  C -->|yolo| ALLOW
  C -->|"yes and risk != destructive"| ALLOW
  C -->|default| D{"config tool decision"}
  D -->|deny| DENY
  D -->|allow| ALLOW
  D -->|ask| E{"matching path rules"}
  E -->|any deny| DENY
  E -->|any allow| ALLOW
  E -->|none| F{"interactive TTY?"}
  F -->|no| NONINT["deny (non-interactive)"]
  F -->|yes| G{"destructive?"}
  G -->|yes| H["confirmDestructive<br/>type yes-really"]
  G -->|no| I["confirm y/N"]
  H -->|approved| ALLOW
  I -->|approved| ALLOW
  H -->|rejected| DENY
  I -->|rejected| DENY
```

Permission config is loaded from:

- global: `~/.codefixer/permissions.json`
- project: `.codefixer/permissions.json`

Project rules are tighten-only: they can add `ask` or `deny`, but cannot grant `allow` beyond what the global config already permits.

---

## Checkpoints and rollback

Every file mutation is preceded by a snapshot. The snapshot is content-addressed by SHA-256 and recorded in a checkpoint manifest.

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

Storage:

```text
.codefixer/
  history/
    blobs/<sha256>
    checkpoints.json
```

Rollback is deterministic and user-driven. The model is never asked to revert its own changes.

---

## Sessions and memory

| Concern                | Storage                           | API                                      |
| ---------------------- | --------------------------------- | ---------------------------------------- |
| Conversation sessions  | `.codefixer/sessions.db` (SQLite) | `/sessions`, `/session`, `/compact`      |
| Durable project memory | `.codefixer/memory.md`            | `/memory`, `memory_read`, `memory_write` |
| Repository map         | `.codefixer/repomap.json`         | `repo_map`, project context              |
| Checkpoints            | `.codefixer/history/`             | `/history`, `/undo`, `/revert`           |

Sessions track message order, roles, tool rounds, and timestamps. `/compact` summarizes older entries while keeping recent turns intact.

Memory rejects likely secrets (API-key and token patterns) and caps entry and file size.

---

## MCP lifecycle

MCP servers are lazy by default. No child process is spawned until a tool needs that server.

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

| Mode                          | Behavior                                           |
| ----------------------------- | -------------------------------------------------- |
| `connect: "lazy"` (default)   | Connect on first use                               |
| `connect: "eager"`            | Connect during background init                     |
| `expose: "gateway"` (default) | Reached through `list_mcp_tools` / `call_mcp_tool` |
| `expose: "direct"`            | Individual tools registered in the main registry   |

Safety properties:

- Project-level `.codefixer/mcp.json` requires one-time SHA-256 trust confirmation.
- Non-read-only MCP calls prompt for approval unless listed in `autoApprove`.
- The cache at `~/.codefixer/mcp-cache.json` lets the agent search known tools without starting a server.

---

## LSP and browser

**LSP tools** start the configured language server on demand for the file extension:

| Extension                    | Server                       |
| ---------------------------- | ---------------------------- |
| `.ts`, `.tsx`, `.js`, `.jsx` | `typescript-language-server` |
| `.py`                        | `pyright-langserver`         |
| `.go`                        | `gopls`                      |
| `.rs`                        | `rust-analyzer`              |

Servers are external binaries. If one is missing, the tool returns an actionable error; Codefixer does not install it automatically.

**Browser tools** use Playwright's headless Chromium to:

- open a URL and return title/status/text,
- capture screenshots into `.codefixer/screenshots/`,
- inspect console logs, page errors, and failed network requests.

---

## Evaluation pipeline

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

Each task declares:

- a fixture directory,
- a prompt,
- an optional verification command,
- optional forbidden files,
- optional text assertion,
- round and timeout limits.

The runner copies the fixture into a temporary workspace, runs the turn, detects changed files, enforces forbidden files, runs verification, and records metrics:

- pass/fail and failure reason,
- verify exit code,
- tool rounds and finished state,
- duration, estimated/provider tokens,
- total/schema/execution/duplicate tool calls,
- stop reason.

Reports are saved to `.codefixer/evals/` unless `--output-dir` is set.

---

## Extension points

| Want to add…      | Start here                                                                           |
| ----------------- | ------------------------------------------------------------------------------------ |
| A tool            | `src/tools/`, register in `src/tools/index.ts`, classify in `src/utils/toolModes.ts` |
| A permission rule | `~/.codefixer/permissions.json` or `.codefixer/permissions.json`                     |
| A model/provider  | `/configure-model`, `src/core/models.ts`                                             |
| An MCP server     | `~/.codefixer/mcp.json` or `.codefixer/mcp.json`                                     |
| An eval task      | `evals/tasks/*.json` plus a fixture                                                  |
| A REPL command    | `src/repl.ts`                                                                        |
| A UI element      | `src/ui/`                                                                            |

See [CONTRIBUTING.md](../CONTRIBUTING.md) for the concrete workflow.

---

## File map

```text
src/
├── index.ts              CLI entry point and flag parsing
├── repl.ts               TUI and plain REPL event loops
├── loop.ts               Public turn API
├── agent.ts, tools.ts    Compatibility re-exports
├── core/
│   ├── agent.ts          Mirascope call, model activation, prompt
│   ├── kernel.ts         Turn engine, tool execution, limits
│   ├── contextBudget.ts  Compaction tiers and token accounting
│   ├── projectContext.ts Memory + repo map assembly
│   ├── history.ts        Checkpoints and rollback
│   ├── sessionStore.ts   SQLite session persistence
│   ├── models.ts         Model configuration and provider labels
│   ├── memory.ts         Durable project memory
│   ├── repomap.ts        Repository map cache
│   ├── registry.ts       Tool registry
│   ├── session.ts        File/session cache
│   └── worktree.ts       Managed git worktrees
├── codemode/
│   ├── adapter.ts        Descriptor builder and discovery tools
│   ├── executor.ts       Node vm sandbox
│   └── tool.ts           Codemode tool assembly
├── tools/                Tool definitions grouped by capability
├── mcp/                  MCP config, connection, cache, manager
├── lsp/                  Language server client and manager
├── browser/              Playwright browser manager
├── ui/                   ANSI, TUI, approval rendering, banner
├── utils/                Permissions, paths, parsing, git, eval helpers
├── types/                Shared domain types
├── constants/            LSP and MCP constants
└── eval/                 Evaluation runner
```

---

## Related documents

- [README.md](../README.md) — install, usage, commands, tools
- [CONTRIBUTING.md](../CONTRIBUTING.md) — development, tests, extending the agent
