<div align="center">

<img src="./assets/banner.gif" alt="agentic-mcp — Single MCP Hub with Intelligent Routing and Zero-Downtime Hot-Swap" width="100%" />

<br />

# agentic-mcp

**One MCP hub to rule them all.**  
Connect **Claude Code, Codex, Antigravity, and Grok** to a single shared daemon with intelligent internal routing, **4 context-saving meta-tools**, and **zero-downtime auto-updates**.

<p>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20.0.0-339933?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js >= 20" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.8-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" /></a>
  <a href="https://modelcontextprotocol.io/"><img src="https://img.shields.io/badge/MCP-Protocol-00D4FF?style=for-the-badge" alt="MCP Protocol" /></a>
  <a href="#the-4-meta-tools"><img src="https://img.shields.io/badge/Meta--Tools-Only%204-FF3EB2?style=for-the-badge" alt="4 Meta-Tools" /></a>
  <a href="#license"><img src="https://img.shields.io/badge/License-MIT-F5B800?style=for-the-badge" alt="MIT License" /></a>
</p>

<p>
  <a href="#-why-agentic-mcp">Why</a> •
  <a href="#-quick-start">Quick Start</a> •
  <a href="#-architecture">Architecture</a> •
  <a href="#-the-4-meta-tools">Meta-Tools</a> •
  <a href="#-cli-reference">CLI</a> •
  <a href="#-security-model">Security</a> •
  <a href="#-configuration">Configuration</a> •
  <a href="#-roadmap">Roadmap</a>
</p>

</div>

---

## ⚡ Why agentic-mcp?

Connecting dozens of Model Context Protocol (MCP) servers directly to every AI client breaks down fast: tool schemas flood your context window, every update forces a session restart, and running multiple AI tools spawns duplicate server processes.

`agentic-mcp` replaces that sprawl with **one shared local daemon** and **four meta-tools**.

| Pain Point | Direct MCP Connections | With `agentic-mcp` |
| :--- | :--- | :--- |
| **Context Window Bloat** | 10+ MCPs inject 100+ tool schemas into every prompt | Exposes **only 4 meta-tools** (`agentic_ask`, `agentic_call`, `agentic_manage`, `agentic_status`) |
| **Updating MCP Servers** | Close and restart every active AI session | **Zero-downtime hot-swap** when idle, with automatic healthcheck & rollback |
| **Multiple AI Clients** | Duplicate configs & processes across Claude, Codex, Antigravity, Grok | **Single shared daemon** across all clients with 1-command migration |
| **Installing New MCPs** | Hand-edit JSON/TOML files and reboot your session | Chat or CLI **hot-attach** with explicit approval — usable immediately |
| **Secrets & Safety** | Plaintext API keys in config files; full env inherited by every server | Out-of-band secret store, **per-MCP minimal env**, risk labels & read-only mode |

---

## ✨ Highlights

- **Single Entrypoint, 4 Meta-Tools** — Keep your primary coding agent's context clean while scaling to dozens of local (`stdio`) and remote (`Streamable HTTP / SSE`) sub-MCP servers.
- **Pluggable Internal Router** — Delegate natural-language discovery, multi-tool orchestration, and noisy payload refinement to a fast, lightweight internal model (Anthropic, OpenAI, xAI, Claude CLI, Codex CLI, custom CLI, or heuristic fallback). Use `agentic_call` for zero-LLM pass-through whenever you already know the exact tool.
- **Zero-Downtime Auto-Updates & Rollback** — Background worker checks versioned packages every 6 hours by default, defers swaps while requests are in-flight, verifies health before switching traffic, and rolls back automatically on failure. Major updates and suspicious schema changes (rug-pull detection) pause for explicit approval.
- **Lazy Start, Idle Sleep & Session Isolation** — Sub-MCPs launch on first use and sleep when idle. Stateful servers (browsers, terminals, canvases) can run in `per-session` mode with automatic orphan cleanup, while project-scoped `.agentic-mcp.json` configs isolate `cwd` per workspace.
- **Preserves Rich Payloads & Output Rules** — Images, audio, resource blocks, `structuredContent`, and formatting instructions pass through intact. Set `preserveRawOutput: true` per MCP to bypass summarization completely.
- **Self-Healing Retries (Read-Only Safe)** — Automatically fixes parameter or transient errors for `read`-labeled tools, while never auto-retrying `write`, `destructive`, or `external` actions to prevent duplicate side effects.
- **Full MCP Protocol Relay** — Propagates cancellation signals, streams real-time `notifications/progress` updates, emits `notifications/tools/list_changed`, and transparently relays reverse `Roots` and `Elicitation` requests.
- **1-Command Onboarding & Full Restore** — `npx agentic-mcp init` scans Claude Code, Codex, Antigravity, and Grok (JSONC & TOML), backs up configs, extracts plaintext secrets, normalizes paths, and consolidates everything. `agentic-mcp uninstall --restore` cleanly reverts every client.

---

## 🚀 Quick Start

> **Requires Node.js >= 20.0.0**

### 1. Auto-Migrate Your Existing MCP Setup

Preview what will be migrated without touching any files:

```bash
npx agentic-mcp init --dry-run
```

Run the migration (creates timestamped backups, extracts secrets, and wires your Tier-1 AI clients to `agentic-mcp`):

```bash
npx agentic-mcp init
```

### 2. Verify Everything with `doctor`

```bash
npx agentic-mcp doctor
```

Get an instant traffic-light health report (`green` / `yellow` / `red`) for the daemon, internal router, and every connected sub-MCP — complete with actionable fix commands.

### 3. Or Connect Manually to Any MCP Client

Point Claude Code, Codex, Antigravity, Grok, or any standard MCP client to a single stdio entrypoint:

```json
{
  "mcpServers": {
    "agentic-mcp": {
      "command": "npx",
      "args": ["-y", "agentic-mcp", "serve"]
    }
  }
}
```

### 4. Use It Naturally in Chat

Once connected, just talk to your agent as usual:

- *"Check the latest failing PR on GitHub and post a concise summary to Slack."* → routed via `agentic_ask`
- *"Install the Notion MCP and connect it."* → approval-gated hot-attach via `agentic_manage` (no session restart!)
- *"Turn off auto-updates for Postgres MCP and switch to read-only mode."* → enforced immediately via `agentic_manage`
- *"Which MCP tools did you just call?"* → inspect structured audit logs via `agentic_status`

---

## 🏗️ Architecture

```mermaid
flowchart LR
    subgraph Clients["External AI Clients (Tier 1)"]
        C1["Claude Code"]
        C2["Codex"]
        C3["Antigravity"]
        C4["Grok"]
    end

    subgraph Bridge["Lightweight Bridges"]
        B1["Stdio / Unix Socket (0600)<br/>or Loopback HTTP + Token"]
    end

    subgraph Daemon["Single Shared agentic-mcp Daemon"]
        MT["4 Meta-Tools<br/>ask · call · manage · status"]
        RT["Internal Router<br/>API / Local CLI / Pass-through"]
        SG["Security & Risk Guard<br/>Labels · Read-Only · Approvals"]
        UP["Zero-Downtime Auto-Updater<br/>Hot-Swap · Healthcheck · Rollback"]
        MT --> RT
        MT --> SG
        RT --> SG
        UP -.-> RT
    end

    subgraph Fleet["Sub-MCP Fleet (Lazy Start & Idle Sleep)"]
        M1["Local stdio MCPs<br/>(Git, FS, DB, ...)"]
        M2["Remote HTTP / SSE MCPs<br/>(Slack, Linear, ...)"]
        M3["Stateful per-session MCPs<br/>(Browser, Terminal, ...)"]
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

1. **Lightweight Bridges** keep external sessions alive even when the daemon self-updates (`agentic-mcp self-update`), automatically starting the shared daemon on demand.
2. **Single Shared Daemon** eliminates duplicate sub-MCP processes across concurrent AI clients via lockfile + `0600` Unix domain socket (with optional authenticated `127.0.0.1` HTTP bridge).
3. **Sub-MCP Pool** manages lazy startup, idle sleep, crash isolation, per-session stateful instances, and project-scoped `.agentic-mcp.json` overlays.

---

## 🧰 The 4 Meta-Tools

`agentic-mcp` exposes only four tools to your external agent session, regardless of how many sub-MCPs are registered:

| Meta-Tool | Purpose | Key Parameters |
| :--- | :--- | :--- |
| **`agentic_ask`** | Delegates a natural-language task to the internal routing agent to discover, orchestrate, and refine sub-MCP calls. | `query`, `context?`, `returnRaw?`, `cwd?` |
| **`agentic_call`** | Direct pass-through execution of a known sub-MCP tool with **zero internal LLM overhead**. | `mcp`, `tool`, `arguments?`, `cwd?` |
| **`agentic_manage`** | Installs/hot-attaches or removes MCPs, toggles `autoUpdate`, pins/unpins versions, enables read-only mode, overrides tool risk labels, or approves/rejects pending actions. | `action`, `mcp?`, `approvalId?`, `transport?`, `command?`, `url?`, `autoUpdate?`, `version?`, `readOnly?`, `preserveRawOutput?`, `riskLevel?` |
| **`agentic_status`** | Inspects registered sub-MCPs, versions, runtime states (`idle`/`running`/`error`), tool risk labels, pending approvals, and masked audit logs. | `mcp?`, `includeLogs?`, `logLimit?`, `cwd?` |

> **Tip:** External agents are explicitly instructed via tool descriptions to route all MCP install/config requests through `agentic_manage` instead of mutating client config files directly.

---

## 💻 CLI Reference

| Command | Description |
| :--- | :--- |
| `agentic-mcp init [--dry-run] [--cwd <dir>]` | Scan Tier-1 clients & project configs, back up originals, extract secrets, and migrate to `agentic-mcp`. |
| `agentic-mcp serve` | Start the lightweight stdio MCP bridge (auto-starts the shared daemon if needed). |
| `agentic-mcp daemon <start\|stop\|status\|run>` | Control or inspect the background shared daemon process. |
| `agentic-mcp status` | Show live daemon state, read-only flag, and connected sub-MCP summary (works offline too). |
| `agentic-mcp add <name> --command <cmd> [--args "a,b"]` | Register and hot-reload a local stdio sub-MCP (supports `--alias`, `--purpose`). |
| `agentic-mcp add <name> --url <url>` | Register and hot-reload a remote Streamable HTTP / SSE sub-MCP. |
| `agentic-mcp remove <name>` | Remove a sub-MCP and detach it from the running daemon. |
| `agentic-mcp pin <name> <version>` | Pin a sub-MCP to a specific version (exempt from auto-updates). |
| `agentic-mcp auth <mcp> [--key K --value V]` | Store API keys or tokens **out-of-band** (never in chat logs or plaintext config files). |
| `agentic-mcp doctor [--json]` | Run traffic-light diagnostics across daemon, router backend, and all sub-MCPs. |
| `agentic-mcp logs [--mcp <name>] [--limit N]` | Query structured, secret-masked routing, update, and rollback audit logs. |
| `agentic-mcp export [file]` | Export a portable, secret-free configuration snapshot for backup or another machine. |
| `agentic-mcp import <file>` | Restore a portable configuration snapshot. |
| `agentic-mcp self-update` | Restart the shared daemon in place while active client bridges reconnect transparently. |
| `agentic-mcp uninstall [--restore]` | Stop the daemon and optionally restore all original AI client config backups. |

---

## 🔐 Security Model

Security is built into every layer of the hub:

| Control | How It Works |
| :--- | :--- |
| **Out-of-Band Secrets** | Secrets are stored outside `config.json` (`.env` / OS keychain) via `agentic-mcp auth <mcp>` — never entered in chat or logged in plaintext. |
| **Minimal Env Isolation** | Each sub-MCP receives **only** its explicitly mapped environment variables; sibling MCP secrets are never exposed. |
| **Local Access Control** | Unix domain socket locked to `0600` (owner-only). Optional HTTP bridge binds strictly to `127.0.0.1` with random bearer token and `Origin` header validation. |
| **Automatic Risk Labeling** | Every discovered tool is classified as `read`, `write`, `destructive`, or `external` (respecting official MCP annotations + manual overrides). |
| **Read-Only Safety Mode** | One switch blocks all non-`read` tools across every sub-MCP so you can safely inspect production databases or live environments. |
| **Approval & Supply-Chain Gates** | Installing/removing MCPs, major version jumps (`1.x -> 2.x`), and sudden schema changes (rug-pull detection) require explicit approval. Supports stability grace periods before auto-updating newly published packages. |
| **Prompt-Injection Isolation** | Sub-MCP tool descriptions and outputs are isolated as untrusted data so malicious payloads cannot trigger unauthorized tool calls or config changes. |

---

## ⚙️ Configuration

Global configuration lives at `~/.agentic-mcp/config.json` (override with `--home` or `AGENTIC_MCP_HOME`). Project-specific overrides can be placed in `.agentic-mcp.json` at any repository root.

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
| `cli-claude` | Local CLI | Uses your locally authenticated Claude CLI |
| `cli-codex` | Local CLI | Uses your locally authenticated Codex CLI |
| `cli-custom` | Local CLI | Any custom CLI command (`cliCommand` + `cliArgs`) |
| `heuristic` | Local | Zero-dependency deterministic fallback router (always available offline) |

---

## 🛠️ Development & Testing

```bash
# Clone the repository
git clone https://github.com/gogoymh/agentic-mcp.git
cd agentic-mcp

# Install dev dependencies
npm install

# Build TypeScript
npm run build

# Run the full end-to-end test suite
npm test
```

The test suite verifies the shared daemon, 4 meta-tools, socket/HTTP security, lazy start & idle sleep, per-session isolation, cancellation & progress notifications, client migration (`JSONC`/`TOML`) & restore, pluggable routers, self-healing retries, and zero-downtime hot-swap with automatic rollback.

---

## 🗺️ Roadmap

- [x] **Phase 1** — Shared daemon, 4 meta-tools, local stdio & remote HTTP sub-MCPs, pluggable internal router, pass-through, zero-downtime auto-updates & rollback
- [x] **Phase 2** — `init` auto-migration (Claude Code, Codex, Antigravity, Grok), local CLI adapters, lazy start & idle sleep, `doctor`, masked audit logs, progress & cancellation propagation
- [x] **Phase 3** — Automatic tool risk labeling, read-only safety mode, project-scoped `.agentic-mcp.json`, supply-chain grace period & rug-pull detection, `export` / `import`, `uninstall --restore`
- [ ] **v2.0** — Natural-language MCP registry discovery & recommended installs
- [ ] **v2.1** — Unified MCP `Resources` and `Prompts` routing
- [ ] **v2.2** — Optional local web dashboard for visual status, logs, and update history

---

## 🤝 Contributing & License

Contributions, bug reports, and feature ideas are welcome! Feel free to open an issue or submit a pull request on [GitHub](https://github.com/gogoymh/agentic-mcp).

Released under the **MIT License**.
