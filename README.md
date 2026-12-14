<div align="center">

<img src="./assets/banner.gif" alt="meta-agentic-mcp — Universal Single MCP Hub with Intelligent Routing and Zero-Downtime Hot-Swap" width="100%" />

<br />

# meta-agentic-mcp

**One intelligent MCP hub for every AI client — zero restarts, zero context bloat, defense-in-depth security.**  
Connect **any standard MCP client** to a single shared local daemon that exposes just **4 meta-tools**, routes requests through a pluggable lightweight AI, and protects every call with out-of-band secrets, per-MCP env isolation, prompt-injection filtering, 4-tier risk labeling, and SHA-256 rug-pull detection.

<p>
  <a href="https://www.npmjs.com/package/meta-agentic-mcp"><img src="https://img.shields.io/npm/v/meta-agentic-mcp?style=for-the-badge&logo=npm&logoColor=white&color=CB3837" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/meta-agentic-mcp"><img src="https://img.shields.io/npm/dm/meta-agentic-mcp?style=for-the-badge&logo=npm&logoColor=white&color=CB3837" alt="npm downloads" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20.0.0-339933?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js >= 20" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.8-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" /></a>
  <a href="https://modelcontextprotocol.io/"><img src="https://img.shields.io/badge/MCP-Any%20Client-00D4FF?style=for-the-badge" alt="Any MCP Client" /></a>
  <a href="#-the-4-meta-tools"><img src="https://img.shields.io/badge/Meta--Tools-Only%204-FF3EB2?style=for-the-badge" alt="Only 4 Meta-Tools" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-F5B800?style=for-the-badge" alt="MIT License" /></a>
</p>

<p>
  <a href="#-why-meta-agentic-mcp">Why</a> •
  <a href="#-what-it-feels-like-in-practice">In Practice</a> •
  <a href="#-key-capabilities">Capabilities</a> •
  <a href="#-quick-start">Quick Start</a> •
  <a href="#-architecture">Architecture</a> •
  <a href="#-the-4-meta-tools">Meta-Tools</a> •
  <a href="#-security-model">Security</a> •
  <a href="#-cli-reference">CLI</a> •
  <a href="#-configuration">Config</a>
</p>

</div>

---

## ⚡ Why meta-agentic-mcp?

Wiring dozens of Model Context Protocol (MCP) servers directly into every AI client breaks down quickly:

- **Context window bloat** — 10+ MCPs dump 100+ tool schemas into every prompt, degrading tool accuracy and burning tokens.
- **Constant session restarts** — Installing a new MCP or upgrading an existing one forces you to close and reopen active AI sessions.
- **Duplicate processes & config drift** — Switching between CLI agents, AI IDEs, and desktop apps means maintaining the same MCP configs and running duplicate server processes everywhere.
- **Fragile security** — Plaintext API keys sit in config JSON files, and every sub-MCP inherits your full shell environment.

`meta-agentic-mcp` replaces all of that with **one universal MCP entrypoint**, **one shared local daemon**, and **four meta-tools** — working with **any standard MCP client** today and tomorrow.

| Pain Point | Direct MCP Connections | With `meta-agentic-mcp` |
| :--- | :--- | :--- |
| **Context Window Bloat** | 10+ MCPs inject 100+ tool schemas into every turn | Always exposes **only 4 meta-tools** (`agentic_ask`, `agentic_call`, `agentic_manage`, `agentic_status`) |
| **Updating MCP Servers** | Manually check versions and restart every session | **Zero-downtime hot-swap** when idle, with healthchecks & automatic rollback |
| **Installing New MCPs** | Hand-edit JSON/TOML files and reboot your AI session | Approval-gated **hot-attach** from chat or CLI — usable immediately |
| **Multiple AI Clients** | Duplicate configs & processes across every tool | **Single shared daemon** for any MCP client, plus 1-command auto-migration |
| **Latency & Token Cost** | Frontier model sifts through huge schemas & raw JSON dumps | **Lightweight internal router** filters noise, caches routes, or bypasses LLM via pass-through |
| **Secrets & Safety** | Plaintext keys in configs; full parent env leaked to servers | **Out-of-band secrets**, per-MCP minimal env, AI risk labels, read-only mode & rug-pull guard |

---

## 💬 What It Feels Like in Practice

Once connected, you manage and use your entire MCP ecosystem naturally — without touching config files or restarting your session:

- **Multi-MCP orchestration with live progress**  
  > *"Check the latest failing PR on GitHub and post a concise summary to Slack."*  
  Routed via `agentic_ask` with real-time `notifications/progress` updates (`Selecting GitHub MCP → Fetching PR → Sending to Slack`) and refined output so noisy JSON never pollutes your main session.

- **Zero-restart MCP installation & safe auth**  
  > *"Install the Notion MCP and connect it."*  
  Routed via `agentic_manage` → asks for explicit approval → guides secrets out-of-band via local OAuth or `meta-agentic-mcp auth notion` (never typed in chat) → runs healthcheck & risk labeling → **hot-attaches live** so you can use it in the very next message.

- **Ambiguity protection for similar MCPs**  
  > *"Post this release note to Slack."* (when both `work-slack` and `personal-slack` are registered)  
  Instead of guessing on a write/external action, `meta-agentic-mcp` uses your MCP aliases & purpose labels and **asks you which workspace to target**.

- **One-command production safety**  
  > *"Turn off auto-updates for Postgres MCP and switch to read-only mode."*  
  Immediately blocks all `write`, `destructive`, and `external` tools across every sub-MCP so you can inspect production safely.

- **Full transparency**  
  > *"Which MCP tools did you just call?"*  
  Queries structured, secret-masked audit logs (tool selections, latency, retries, token usage, updates, and rollbacks) via `agentic_status` or `meta-agentic-mcp logs`.

---

## ✨ Key Capabilities

### 🧠 Intelligent Routing & Context Preservation
- **Role-Based Model Separation** — Keep your primary frontier model focused on deep reasoning while a fast, inexpensive lightweight model handles sub-MCP discovery, multi-step execution, and payload filtering inside `meta-agentic-mcp`.
- **Route Caching & Zero-LLM Pass-Through** — Frequently used routing paths are cached, and when the exact sub-MCP tool is already known, `agentic_call` executes directly with **zero internal LLM overhead**.
- **No "Telephone Game" (Rich Payload & Format Preservation)** — Structured context handoff prevents information loss between outer and inner agents. Images, audio, resource blocks, `structuredContent`, and MCP-defined **output formatting rules** (Markdown templates, tables, JSON schemas, citation rules) pass through intact. Enable `preserveRawOutput: true` on any MCP to bypass summarization completely.
- **Read-Only-Safe Self-Healing Retries** — Automatically diagnoses and corrects parameter errors or transient failures on `read`-labeled tools (with bounded retries), while **never** auto-retrying `write`, `destructive`, or `external` actions to prevent duplicate sends or writes.
- **Pluggable Router Backends + Fallbacks** — Swap freely between API providers (`anthropic`, `openai`, `xai`, `openrouter`, `gemini`), local/custom LLM servers (`ollama`, `openai-compatible`), locally authenticated CLIs (`cli-claude`, `cli-codex`, `cli-custom`), and a zero-dependency `heuristic` fallback. If the primary backend hits a rate limit, timeout, or auth expiry, fallback routing and direct pass-through keep working seamlessly.

### 🔄 Zero-Downtime Updates & Smart Lifecycle
- **Automatic Updates with In-Flight Protection** — Versioned packages (`npx`, `uvx`, etc.) default to `autoUpdate: true` on a 6-hour background schedule (configurable, or opt-out/pin per MCP). Swaps only happen when `in-flight === 0`, after passing a full startup healthcheck; failures trigger **instant automatic rollback** with bad-version cooldown.
- **Supply-Chain & Rug-Pull Protection** — Major version jumps (`1.x → 2.x`) and sudden tool-schema/permission changes pause for explicit user approval. Optional **stability grace period** (e.g., 24 hours after publish) shields against fresh malicious releases.
- **Daemon Self-Update (`meta-agentic-mcp self-update`)** — Lightweight client bridges stay connected to your active AI sessions while the shared background daemon upgrades and reconnects transparently.
- **Remote MCP Schema Refresh** — Periodically detects tool list and schema changes on remote Streamable HTTP / SSE servers and refreshes them without restarting clients.
- **Lazy Start & Idle Sleep** — Booting the daemon loads cached tool metadata only; sub-MCP processes spawn on first use and automatically sleep after idle timeout (e.g., 15–30m) to save RAM and battery.
- **Stateful `per-session` Isolation & Project Scoping** — Run stateful servers (browsers, terminals, canvases) as isolated per-session instances protected from idle sleep/updates while active, with automatic orphan cleanup on disconnect. Respects caller `cwd` and repository-level `.meta-agentic-mcp.json` overlays so different projects never collide.

### 🌐 Universal MCP Compatibility & Protocol Fidelity
- **Works with Any Standard MCP Client** — Any client speaking standard MCP (CLI agents, AI IDEs, desktop apps, custom SDK bots, or future tools) connects to the exact same `meta-agentic-mcp serve` entrypoint. Built-in auto-migration covers **Claude Code, Claude Desktop, Codex, Antigravity, Grok, Cursor, Windsurf, VS Code, Cline, Roo Code, and Zed**, powered by a declarative client adapter registry.
- **Graceful Degradation** — If a client does not support optional MCP capabilities (`notifications/progress`, `notifications/tools/list_changed`, `cancellation`, `Roots`, `Elicitation`), `meta-agentic-mcp` automatically falls back without breaking core routing or hot-swap.
- **Full Protocol Relay** — Propagates cancellation signals immediately to both the internal router and active sub-MCPs, streams real-time progress notifications, and relays reverse `Roots` and `Elicitation` requests between sub-MCPs and your external session.

### 🛡️ Battle-Tested Reliability
- **Offline-First Resilience** — Update checks and remote MCPs run asynchronously with tight timeouts so local stdio MCPs work instantaneously even with no internet connection.
- **Laptop Sleep/Wake Recovery** — Detects stale half-open remote HTTP/SSE connections after system sleep and reconnects automatically before executing your request.
- **Noisy `stdout` Tolerance** — Third-party stdio MCPs that print startup banners or plain logs to `stdout` are safely filtered into debug logs without crashing JSON-RPC framing.
- **GUI `PATH` Capture** — Captures your login shell `PATH` during `init` so macOS/desktop AI apps can reliably launch `npx`, `uvx`, `node`, and `python` sub-MCPs.
- **Loop, Cost & Disk Guardrails** — Enforces per-request max tool-call steps, retry caps, timeouts, automatic log rotation, and old cache/backup cleanup.

---

## 🚀 Quick Start

**Requirements:** Node.js `>= 20.0.0` (preflight-checked automatically, with `HTTP_PROXY` / `HTTPS_PROXY` support).

### 1. Install & Run Auto-Migration (Safe & Idempotent)

Run directly from [npm](https://www.npmjs.com/package/meta-agentic-mcp) with `npx` (zero-install):

```bash
# Preview everything that will be discovered and migrated — without modifying any files
npx meta-agentic-mcp init --dry-run

# Run the interactive setup wizard
npx meta-agentic-mcp init
```

Or install globally from npm:

```bash
npm install -g meta-agentic-mcp
meta-agentic-mcp init
```

What `init` handles automatically:
- Scans existing global & project MCP configs (preserving comments in JSONC and formatting in TOML) across **Claude Code, Claude Desktop, Codex, Antigravity, Grok, Cursor, Windsurf, VS Code, Cline, Roo Code, and Zed** (including project `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, and `.zed/settings.json`).
- Creates **timestamped backups** with atomic writes before touching any file (safe to re-run idempotently).
- Normalizes relative paths, `~`, and client-specific env syntax (`${env:VAR}`), extracts plaintext secrets into the secret store, resolves duplicate/conflicting MCP names, marks custom local scripts/Docker MCPs as `autoUpdate: false`, and prevents self-referential loops.
- Consolidates your clients onto `meta-agentic-mcp` and runs a connection test immediately.

### 2. Run Health Diagnostics (`doctor`)

```bash
npx meta-agentic-mcp doctor
```

Get an instant traffic-light health check (`green` / `yellow` / `red`) across the daemon, internal router, and every sub-MCP — complete with **actionable fix commands** (e.g., `meta-agentic-mcp auth notion`) whenever something needs attention.

### 3. Connect Any MCP Client Manually

Add this single stdio entry to **any** MCP-compatible client (Cursor, Windsurf, Cline, Claude Code, Codex, Antigravity, Grok, custom agents, etc.):

```json
{
  "mcpServers": {
    "meta-agentic-mcp": {
      "command": "npx",
      "args": ["-y", "meta-agentic-mcp", "serve"]
    }
  }
}
```

### 4. Portable Backup & Clean Exit

Move your setup to another machine (secrets excluded for safety):

```bash
npx meta-agentic-mcp export my-mcps.json
npx meta-agentic-mcp import my-mcps.json
```

Want to revert? Stop the daemon and restore every original client config atomically in one command:

```bash
npx meta-agentic-mcp uninstall --restore
```

---

## 🏗️ Architecture

```mermaid
flowchart LR
    subgraph Clients["Any Standard MCP Client (Extensible)"]
        C1["AI CLI Agents"]
        C2["AI IDEs & Desktop Apps"]
        C3["Custom Agents / SDKs"]
        C4["+ Any Future MCP Client"]
    end

    subgraph Bridge["Lightweight Client Bridges"]
        B1["stdio ↔ Unix Socket (0600)<br/>or 127.0.0.1 HTTP + Token"]
    end

    subgraph Daemon["Single Shared meta-agentic-mcp Daemon"]
        MT["4 Meta-Tools<br/>ask · call · manage · status"]
        RT["Internal AI Router<br/>API / Local CLI / Cache / Pass-Through"]
        SG["Security & Risk Guard<br/>Auto Risk Labels · Read-Only · Approvals"]
        UP["Zero-Downtime Auto-Updater<br/>In-Flight Guard · Hot-Swap · Rollback"]
        MT --> RT
        MT --> SG
        RT --> SG
        UP -.-> RT
    end

    subgraph Fleet["Extensible Sub-MCP Fleet (Lazy Start & Idle Sleep)"]
        M1["Local stdio MCPs<br/>(Git, FS, DB, Scripts...)"]
        M2["Remote HTTP / SSE MCPs<br/>(Slack, Linear, Notion...)"]
        M3["Stateful per-session MCPs<br/>(Browser, Terminal, Canvas...)"]
    end

    C1 --> B1
    C2 --> B1
    C3 --> B1
    C4 --> B1
    B1 --> MT
    SG --> M1
    SG --> M2
    SG --> M3
```

1. **Lightweight Bridges** auto-start the shared daemon on demand and keep external sessions alive even during `meta-agentic-mcp self-update`.
2. **Single Shared Daemon** uses file locking + owner-only IPC (`0600` Unix socket) so concurrent AI clients share one pool without duplicate processes or update races.
3. **Extensible Sub-MCP Fleet** manages local stdio, remote HTTP/SSE, stateful `per-session` instances, lazy startup, idle sleep, crash isolation, and project-scoped `.meta-agentic-mcp.json` overlays.

---

## 🧰 The 4 Meta-Tools

No matter how many sub-MCPs you register (5 or 50), your external AI session only ever sees these four tools:

| Meta-Tool | Purpose | Key Parameters |
| :--- | :--- | :--- |
| **`agentic_ask`** | Delegates a natural-language task (with optional context & format preference) to the internal router to discover, orchestrate, and refine sub-MCP calls. | `query`, `context?`, `returnRaw?`, `cwd?` |
| **`agentic_call`** | Direct pass-through execution of a known sub-MCP tool with **zero internal LLM overhead**. | `mcp`, `tool`, `arguments?`, `cwd?` |
| **`agentic_manage`** | Installs/hot-attaches or removes MCPs, toggles `autoUpdate`, pins/unpins versions, switches read-only mode, overrides risk labels, or approves/rejects pending actions. | `action`, `mcp?`, `approvalId?`, `transport?`, `command?`, `url?`, `autoUpdate?`, `version?`, `readOnly?`, `preserveRawOutput?`, `riskLevel?` |
| **`agentic_status`** | Lists every sub-MCP by `name` with its tools (idle MCPs show their last known tools with `toolsSource: "cache"`, without being started), plus versions, runtime states (`idle`/`running`/`error`), risk labels, pending approvals, and secret-masked audit logs. Headers and env values are never included. | `mcp?`, `includeLogs?`, `logLimit?`, `cwd?` |

> **Tip:** Tool descriptions instruct external agents to route all MCP installation and management requests through `agentic_manage` instead of editing client config files directly.

---

## 🔐 Security Model

Security is engineered into every layer of `meta-agentic-mcp` — from secret ingestion and child-process spawning to tool-result sanitization, schema verification, and local IPC.

| Threat / Attack Surface | Defense Mechanism | Concrete Safeguard |
| :--- | :--- | :--- |
| **Chat-log secret leakage** | Out-of-Band Secrets & Inline Rejection | `detectInlineSecretsInManageArgs` rejects plaintext keys in chat; secrets stay in `0600` `.env` / OS Keychain via `${secret:KEY_NAME}` and are redacted from logs & outputs |
| **Lateral secret theft across MCPs** | Per-MCP Minimal Env Isolation | `buildIsolatedEnv` strips parent `process.env`; each sub-MCP receives only safe base vars + its explicitly mapped `env` |
| **Prompt injection & tool poisoning** | `<untrusted_data>` Isolation & Line Scanner | Tool descriptions/results are wrapped as untrusted data and scanned line-by-line to strip executable directives while keeping formatting rules & media blocks |
| **Unintended mutations / side effects** | 4-Tier Risk Labeling & Fail-Safe `readOnlyMode` | Priority chain (`override → MCP hints → AI → heuristic`) with fail-safe `write` default; self-healing retries limited strictly to `read` tools |
| **Supply-chain & rug-pull updates** | SHA-256 Schema Diffs & `apr_...` Approval Gates | `computeSchemaHash` + pre-swap `detectSchemaChanges` hold rug-pulls, major bumps (`1.x → 2.x`), and `agentic_manage` mutations for explicit approval; optional grace period |
| **Local daemon hijacking / CSRF** | Locked-Down Local IPC | Owner-only `0600` Unix domain socket + single-instance file lock; optional `127.0.0.1` HTTP bridge requires random bearer token & `Origin` validation |

### 1. Out-of-Band Secrets & Inline Secret Rejection
- **Active inline rejection in chat** — Plaintext API keys or tokens passed in `agentic_manage` arguments (`env` or `headers`) are actively intercepted and rejected by `detectInlineSecretsInManageArgs` (`src/security/approval.ts`), preventing credentials from ever entering external LLM chat logs.
- **Out-of-band storage** — Configs only store `${secret:KEY_NAME}` references. Secrets are collected exclusively out-of-band via `meta-agentic-mcp auth <mcp>` (persisted to macOS Keychain or an atomic `0600` `~/.meta-agentic-mcp/.env` file) or local OAuth flows (`src/config/secrets.ts`).
- **Automatic masking & hot-swap continuity** — All audit logs and tool outputs scrub stored secret values and common token formats (`sk-`, `sk-ant-`, `ghp_`, `gho_`, `xox*-`, `Bearer ...` → `[REDACTED]`), while auth state and secret mappings remain intact across zero-downtime MCP hot-swaps.

### 2. Minimal-Privilege Per-MCP Environment Isolation
- **No parent shell inheritance** — Sub-MCP child processes never inherit the parent shell's full `process.env`.
- **Explicit allowlist + per-server mapping** — `buildIsolatedEnv` (`src/config/secrets.ts`) forwards only a minimal set of safe runtime variables (`PATH`, `HOME`, `TMPDIR`, proxy/CA settings) together with the specific `env` entries mapped to that sub-MCP, blocking lateral secret access across sibling MCPs or host shell tokens.

### 3. Prompt-Injection & Tool-Poisoning Isolation
- **Untrusted data boundary** — Sub-MCP tool descriptions and call results are wrapped in `<untrusted_data source="...">` delimiters (`wrapUntrustedData`) before reaching the internal router (`src/security/prompt-guard.ts`).
- **Line-by-line directive blocking** — `sanitizeToolResultForRouter` and `containsSuspiciousToolPoisoning` scan output line-by-line to strip executable injection or poisoning payloads (such as attempts to invoke `agentic_manage`, exfiltrate `~/.ssh` or `~/.env`, execute shell commands, or override system prompts).
- **Zero-loss presentation & media fidelity** — Legitimate output-formatting guidance (Markdown tables, JSON schemas, citation links) and non-text / `structuredContent` blocks are preserved intact rather than mangled or dropped.

### 4. 4-Tier Automatic Risk Labeling & Fail-Safe Read-Only Mode
- **4-tier classification chain** — Every sub-MCP tool is classified into `read`, `write`, `destructive`, or `external` via `classifyTools` (`src/security/risk-labeler.ts`) in strict priority order:
  1. **Manual user override** (`toolRiskOverrides`)
  2. **Official MCP annotations** (`destructiveHint`, `readOnlyHint`, `openWorldHint`)
  3. **Internal AI classifier**
  4. **Deterministic heuristic classifier**
- **Fail-safe default for `readOnlyMode`** — When a third-party MCP omits annotations and a tool's intent is ambiguous, the classifier defaults to `write` (never `read`), ensuring `readOnlyMode` blocks unsafe mutations even on unannotated servers.
- **Side-effect-safe retries** — Self-healing auto-retries are strictly restricted to `read`-labeled tools so transient failures never trigger duplicate `write`, `destructive`, or `external` actions.

### 5. Supply-Chain, Rug-Pull & Explicit Approval Gates
- **SHA-256 schema hashing & pre-swap diffing** — `computeSchemaHash` computes a canonical SHA-256 hash over normalized tool names, descriptions, schemas, and annotations. Before hot-swapping an update, `AutoUpdater` stages the candidate and runs `detectSchemaChanges` (`src/updater/updater.ts`, `src/security/risk-labeler.ts`) to flag rug-pull indicators:
  - Newly added `destructive` or `external` tools
  - Mass tool removals (`>= 50%` of existing tools)
  - Suspicious or poisoned tool descriptions
- **Explicit `apr_...` approval tokens** — Major version jumps (`1.x → 2.x`), rug-pull alerts, and management mutations (`add`, `remove`, or security/update policy changes) pause behind explicit approval tokens (`apr_...`) managed by `ApprovalManager` (`src/security/approval.ts`).
- **Stability grace period** — Setting `stabilityGraceHours` (e.g., `24`) delays automatic updates for newly published npm/PyPI releases, reducing exposure to freshly published malicious packages.

### 6. Locked-Down Local Daemon IPC
- **Owner-only Unix domain socket** — By default, client bridges talk to the shared daemon over a Unix domain socket restricted to `0600` (owner read/write only), protected by single-instance file locking and stale PID/socket cleanup.
- **Hardened optional HTTP bridge** — When the local HTTP bridge is enabled, it binds strictly to `127.0.0.1`, requires a cryptographically random bearer token on every request, and validates `Origin` headers to block cross-origin and DNS-rebinding attacks.

---

## 💻 CLI Reference

| Command | Description |
| :--- | :--- |
| `meta-agentic-mcp init [--dry-run] [--cwd <dir>]` | Scan existing AI client & project configs, back up originals, extract secrets, and migrate to `meta-agentic-mcp`. |
| `meta-agentic-mcp serve` | Start the lightweight stdio MCP bridge (auto-starts the shared daemon if needed). |
| `meta-agentic-mcp daemon <start\|stop\|status\|run>` | Control or inspect the background shared daemon process. |
| `meta-agentic-mcp status` | Show live daemon state, read-only mode, and sub-MCP summary (works offline too). |
| `meta-agentic-mcp add <name> --command <cmd> [--args "a,b"]` | Register and hot-attach a local stdio sub-MCP (supports `--alias`, `--purpose`). |
| `meta-agentic-mcp add <name> --url <url>` | Register and hot-attach a remote Streamable HTTP / SSE sub-MCP. |
| `meta-agentic-mcp remove <name>` | Remove a sub-MCP and detach it from the running daemon. |
| `meta-agentic-mcp pin <name> <version>` | Pin a sub-MCP to a specific version (exempt from auto-updates). |
| `meta-agentic-mcp auth <mcp> [--key K --value V]` | Store API keys or tokens **out-of-band** (never in chat logs or plaintext config). |
| `meta-agentic-mcp doctor [--json]` | Run traffic-light health diagnostics with actionable fix commands. |
| `meta-agentic-mcp logs [--mcp <name>] [--limit N]` | Query structured, secret-masked routing, update, and rollback audit logs. |
| `meta-agentic-mcp export [file]` | Export a portable, secret-free configuration snapshot. |
| `meta-agentic-mcp import <file>` | Restore a portable configuration snapshot on any machine. |
| `meta-agentic-mcp self-update` | Upgrade/restart the shared daemon in place while active client bridges stay connected. |
| `meta-agentic-mcp uninstall [--restore]` | Stop the daemon and optionally restore all backed-up original client configs. |

---

## ⚙️ Configuration

Global config lives at `~/.meta-agentic-mcp/config.json` (override via `--home` or `META_AGENTIC_MCP_HOME`; legacy `~/.agentic-mcp`, `AGENTIC_MCP_HOME` and `.agentic-mcp.json` are still honored). Add `.meta-agentic-mcp.json` to any repository root for project-scoped MCPs and overrides.

### Example `config.json`

```json
{
  "version": 1,
  "router": {
    "primary": {
      "type": "anthropic",
      "model": "claude-haiku-4-5",
      "apiKeySecret": "ANTHROPIC_API_KEY"
    },
    "fallbacks": [
      { "type": "cli-claude" },
      { "type": "heuristic" }
    ],
    "maxSteps": 10,
    "maxRetries": 2,
    "timeoutMs": 30000
  },
  "security": {
    "readOnlyMode": false,
    "requireApprovalForManage": true,
    "requireApprovalForMajorUpdate": true,
    "requireApprovalForDestructive": false,
    "maskSecretsInLogs": true
  },
  "mcps": {
    "github": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_TOKEN": "${secret:GITHUB_TOKEN}" },
      "autoUpdate": true,
      "stabilityGraceHours": 24,
      "sessionMode": "shared"
    },
    "work-slack": {
      "transport": "http",
      "url": "https://mcp.example.com/slack",
      "alias": "work",
      "purpose": "Company engineering Slack workspace"
    },
    "browser": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@playwright/mcp"],
      "sessionMode": "per-session",
      "preserveRawOutput": true
    }
  }
}
```

### Supported Internal Router Backends

| Backend Type | Mode | Description |
| :--- | :--- | :--- |
| `anthropic` | API | Direct Anthropic Messages API (recommended: fast lightweight model) |
| `openai` | API | Direct OpenAI API |
| `xai` | API | Direct xAI / Grok API |
| `openrouter` | API | OpenRouter OpenAI-compatible API (`OPENROUTER_API_KEY`, default model `anthropic/claude-3.5-haiku`) |
| `gemini` | API | Google Gemini API (`GEMINI_API_KEY`, default model `gemini-2.5-flash-lite`) |
| `ollama` | Local HTTP | Local Ollama server (default `http://127.0.0.1:11434`, default model `llama3.2`, no API key required) |
| `openai-compatible` | Local / Custom HTTP | Any OpenAI-compatible Chat Completions endpoint (LM Studio, vLLM, LiteLLM, etc.) with configurable `baseUrl` and optional `apiKeySecret` |
| `cli-claude` | Local CLI | Uses your locally authenticated Claude CLI |
| `cli-codex` | Local CLI | Uses your locally authenticated Codex CLI |
| `cli-custom` | Local CLI | Any custom CLI command (`cliCommand` + `cliArgs`) |
| `heuristic` | Local | Zero-dependency deterministic fallback router (always available offline) |

#### Example: Using Local Ollama (Offline, No API Key)

```json
{
  "router": {
    "primary": {
      "type": "ollama",
      "model": "llama3.2",
      "baseUrl": "http://127.0.0.1:11434"
    },
    "fallbacks": [
      { "type": "heuristic" }
    ]
  }
}
```

#### Example: Using an OpenAI-Compatible Endpoint (LM Studio / vLLM / LiteLLM)

Omit `apiKeySecret` for unauthenticated local servers, or reference a secret stored via `meta-agentic-mcp auth router`:

```json
{
  "router": {
    "primary": {
      "type": "openai-compatible",
      "baseUrl": "http://127.0.0.1:1234/v1",
      "model": "qwen2.5-7b-instruct"
    },
    "fallbacks": [
      { "type": "heuristic" }
    ]
  }
}
```

#### Example: Using Google Gemini as Primary Router

Store your key out-of-band via `meta-agentic-mcp auth router --key GEMINI_API_KEY --value <your-key>` (or set `GEMINI_API_KEY` in your environment):

```json
{
  "router": {
    "primary": {
      "type": "gemini",
      "model": "gemini-2.5-flash-lite",
      "apiKeySecret": "GEMINI_API_KEY"
    },
    "fallbacks": [
      { "type": "heuristic" }
    ]
  }
}
```

#### Example: Using OpenRouter as Primary Router

Store your key out-of-band via `meta-agentic-mcp auth router --key OPENROUTER_API_KEY --value <your-key>` (or set `OPENROUTER_API_KEY` in your environment) and configure `router.primary` in `~/.meta-agentic-mcp/config.json`:

```json
{
  "router": {
    "primary": {
      "type": "openrouter",
      "model": "anthropic/claude-3.5-haiku",
      "apiKeySecret": "OPENROUTER_API_KEY"
    },
    "fallbacks": [
      { "type": "heuristic" }
    ]
  }
}
```

---

## 🛠️ Development & Testing

For contributors building or testing from source (end users should install from [npm](#-quick-start)):

```bash
git clone https://github.com/gogoymh/meta-agentic-mcp.git
cd meta-agentic-mcp
npm install
npm run build
npm test
```

The end-to-end test suite verifies the shared daemon, 4 meta-tools, socket/HTTP security, lazy start & idle sleep, per-session isolation, cancellation & progress notifications, client migration (`JSONC`/`TOML`) & restore, pluggable routers, self-healing retries, and zero-downtime hot-swap with automatic rollback.

---

## 🗺️ Roadmap

- [x] **Phase 1** — Shared daemon, 4 meta-tools, local stdio & remote HTTP sub-MCPs, pluggable internal router, pass-through, zero-downtime auto-updates & rollback
- [x] **Phase 2** — `init` auto-migration (Claude Code, Claude Desktop, Codex, Antigravity, Grok, Cursor, Windsurf, VS Code, Cline, Roo Code, Zed), local CLI adapters, lazy start & idle sleep, `doctor`, masked audit logs, progress & cancellation propagation
- [x] **Phase 3** — AI automatic tool risk labeling, read-only safety mode, project-scoped `.meta-agentic-mcp.json`, supply-chain grace period & rug-pull detection, `export` / `import`, `uninstall --restore`
- [ ] **v1.0 (GA & Ecosystem)** — Expanded `init` auto-migration adapters (Cursor, Claude Desktop, Windsurf, VS Code, Cline/Roo Code, Zed), standard remote MCP OAuth 2.1 (PKCE, Dynamic Client Registration, token refresh), local/custom LLM router backends (Ollama, LM Studio, OpenAI-compatible `baseUrl`, Gemini), and cross-platform Linux (`libsecret`) & Windows (Named Pipes, Credential Manager) parity
- [ ] **v1.5 (Routing Scale & Profiles)** — Two-stage hierarchical & local semantic/BM25 tool pre-filtering for 30–50+ MCPs, parallel fan-out for independent `read` calls, deterministic workflow/macro caching, and one-command `work` / `personal` / `prod-readonly` profile switching
- [ ] **v2.0 (Discovery & Full Protocol)** — Natural-language MCP discovery via the official MCP Registry with trust/supply-chain verification, plus unified `Resources`, `Prompts`, and `Sampling` routing
- [ ] **v2.5 (OS Isolation & Observability)** — Optional OS-level process sandboxing for stdio sub-MCPs (`sandbox-exec`, `bubblewrap`, containers), Git-synced team policy bundles, lightweight terminal TUI (`top` / `watch`), and optional local web dashboard

---

## 🤝 Contributing & License

Contributions, bug reports, and new client adapters are welcome! Open an issue or pull request on [GitHub](https://github.com/gogoymh/meta-agentic-mcp).

Released under the [MIT License](./LICENSE).

Made by [Goyo Drive](https://goyodrive.com/).

<!-- yuniverse:start -->
<p align="center">
  <a href="https://github.com/gogoymh/yuniverse"><img src="https://raw.githubusercontent.com/gogoymh/yuniverse/main/assets/yuniverse-banner.svg" alt="Part of Yuniverse" width="100%"></a>
</p>
<!-- yuniverse:end -->
