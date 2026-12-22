<div align="center">

<img src="./assets/banner.gif" alt="meta-agentic-mcp — Universal Single MCP Hub with Intelligent Routing and Zero-Downtime Hot-Swap" width="100%" />

<br />

# meta-agentic-mcp
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-gogoymh-meta-agentic-mcp-b8450c56/badge.svg)](https://www.tensorblock.co/mcp/servers/github-gogoymh-meta-agentic-mcp-b8450c56)


**One MCP hub for every AI client — no session restarts for new tools, a hard limit on context per reply, approvals kept out of chat.**  
Connect **any standard MCP client** to a single shared local daemon that exposes just **4 meta-tools**, routes requests through a pluggable lightweight AI, and protects every call with out-of-band secrets, per-MCP env isolation, approvals that are not given in chat, project trust, and quarantine of poisoned tools.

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
| **Installing New MCPs** | Hunt for a package, hand-edit JSON/TOML files and reboot your AI session | **Search the official MCP Registry** from chat, approve, and use it immediately |
| **Many Small Calls** | One round trip per tool call | **Batch** up to 50 calls in one round trip, and save the batch as a **macro** |
| **Huge Replies** | One list tool can put a megabyte into the context | Cut at **40,000 characters** per reply or batch, the rest is read in parts |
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
  Routed via `agentic_manage` → finds it in the MCP Registry → asks **you** (not the agent) to approve the exact command → guides secrets out-of-band via local OAuth or `meta-agentic-mcp auth notion` (never typed in chat) → runs healthcheck & risk labeling → **hot-attaches live** so you can use it in the very next message.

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
- **Learned Routes & Zero-LLM Pass-Through** — `agentic_call` runs the tool you named with **zero internal LLM overhead**. A learned route runs with no model only when the query and the context are exactly the same, the tool is a read, the ask that taught it finished in one step, the tool definition is unchanged, and every stored argument is written in the query or the context. A similar request is only a hint, and its arguments are from another request. A shortcut runs only when the query is exactly its name or a trigger, plus optional `key=value` arguments.
- **No "Telephone Game" (Rich Payload & Format Preservation)** — Structured context handoff prevents information loss between outer and inner agents. Images, audio, resource blocks, `structuredContent`, and MCP-defined **output formatting rules** (Markdown templates, tables, JSON schemas, citation rules) pass through intact. Enable `preserveRawOutput: true` on any MCP to bypass summarization completely.
- **Read-Only-Safe Self-Healing Retries** — Automatically diagnoses and corrects parameter errors or transient failures on `read`-labeled tools (with bounded retries), while **never** auto-retrying `write`, `destructive`, or `external` actions to prevent duplicate sends or writes.
- **Pluggable Router Backends + Fallbacks** — Swap freely between API providers (`anthropic`, `openai`, `xai`, `openrouter`, `gemini`), local/custom LLM servers (`ollama`, `openai-compatible`), locally authenticated CLIs (`cli-claude`, `cli-codex`, `cli-custom`), and a zero-dependency `heuristic` fallback. If the primary backend hits a rate limit, timeout, or auth expiry, fallback routing and direct pass-through keep working seamlessly.

- **Batch Calls** — `agentic_call` takes up to 50 steps at once, in parallel or in order. Steps can reference earlier results with `$from` (including fallback `default`), branch conditionally with `when` (`exists`, `nonEmpty`, `equals`, `notEquals`), and fan out over arrays up to 20 items with `forEach` (`$item`, `$index`), while every call passes the same safety gates as a single call.
- **Parallel Plans** — One planning step can name up to 8 independent calls. Reads run together. If any call is not a read, they run in order and stop at the first failure. Every call passes the same gates as a single call.
- **Background Jobs** — `agentic_call` with `background: true` (one call, a batch, or a macro) returns a job id at once. A single call that reaches its normal timeout while the sub-MCP is still alive becomes a job too: the reply says `still running, do not repeat it` and gives the id. Poll with `agentic_call(job)`, or `cancel: true` to stop it. The same gates run before the job starts. After a restart, a job that was still running is `outcome unknown` and is not repeated. `agentic_status` lists running and recent jobs, one line each. The terminal `call` command waits for the result.
- **Wait Until** — `until` repeats a read tool until its result matches, in one call instead of a polling loop. [How](#wait-until)
- **Macros** — Save a batch with parameters and run all its steps with one call. [How](#macros)
- **Result Budget** — A reply over the limit comes back as a useful beginning plus an id to read the rest by path, words or position. [How](#long-results)
- **Small Context Footprint** — The default `agentic_status` reply stays under 10,000 characters however many tools are connected. The internal router describes only the best matching tools to its model and lists the rest by name. Word search works in Korean too; English words match best. A query with no good match lists tool names per MCP.
- **Errors That Teach** — A call that fails because of its arguments comes back with the tool's input schema; a misspelled tool or MCP name comes back with the closest names. When a sub-MCP exits, the error carries the end of its stderr.

### 🔄 Zero-Downtime Updates & Smart Lifecycle
- **Automatic Updates with In-Flight Protection** — Versioned packages (`npx`, `uvx`, etc.) default to `autoUpdate: true` on a 6-hour background schedule (configurable, or opt-out/pin per MCP). Swaps only happen when `in-flight === 0`, after passing a full startup healthcheck; failures trigger **instant automatic rollback** with bad-version cooldown.
- **Supply-Chain & Rug-Pull Protection** — Major version jumps (`1.x → 2.x`) and suspicious tool changes in an update pause for your approval, and tool definitions are checked again every time they are read. Optional **stability grace period** (e.g., 24 hours after publish) shields against fresh malicious releases.
- **Daemon Handoff** — After `npm install -g meta-agentic-mcp` the running daemon checks the new build and hands over to it once idle. `meta-agentic-mcp self-update` does it now. Running calls finish first. [Details](#-survival--handoff)
- **Install From Source, Safely** — `self-update --from <repo-dir>` builds the branch head in a clean temp clone, runs `npm ci` and `npm test`, and installs only when both pass; `--rollback` brings back the previous build. A hub whose update source folder is gone, or that is behind its branch, says so in `status` and `doctor`.
- **Remote MCP Schema Refresh** — Periodically detects tool list and schema changes on remote Streamable HTTP servers and refreshes them without restarting clients.
- **Lazy Start & Idle Sleep** — Booting the daemon loads cached tool metadata only; sub-MCP processes spawn on first use and automatically sleep after idle timeout (e.g., 15–30m) to save RAM and battery.
- **Stateful `per-session` Isolation & Project Scoping** — Run stateful servers (browsers, terminals, canvases) as isolated per-session instances protected from idle sleep/updates while active. Each stdio sub-MCP runs in its own process group: stopping it closes stdin, then signals SIGTERM, then SIGKILL for the whole group (on Windows, the process tree), including a helper and a start that failed. A new daemon cleans up what a killed one left only when the pid, start time and command still match, and leaves anything it cannot verify alone. Respects caller `cwd` and repository-level `.meta-agentic-mcp.json` overlays, once you trust them, so different projects never collide.

### 🌐 Universal MCP Compatibility & Protocol Fidelity
- **Works with Any Standard MCP Client** — Any client speaking standard MCP (CLI agents, AI IDEs, desktop apps, custom SDK bots, or future tools) connects to the exact same `meta-agentic-mcp serve` entrypoint. Built-in auto-migration covers **Claude Code, Claude Desktop, Codex, Antigravity, Grok, Cursor, Windsurf, VS Code, Cline, Roo Code, and Zed**, powered by a declarative client adapter registry.
- **Graceful Degradation** — If a client does not support optional MCP capabilities (`notifications/progress`, `notifications/tools/list_changed`, `cancellation`, `Roots`, `Elicitation`), `meta-agentic-mcp` automatically falls back without breaking core routing or hot-swap.
- **Streamable HTTP** — Sessions, SSE replies, pagination, version negotiation and re-initialization after an expired session. A call that may already have run is never sent twice.
- **Resources & Prompts** — List them with `agentic_status(mcp, list)`, use them with `agentic_call(mcp, resource | prompt)`. Still only 4 tools.
- **Full Protocol Relay** — Propagates cancellation signals immediately to both the internal router and active sub-MCPs, relays a sub-MCP's progress under your client's own token (progress also keeps a long call from timing out), and relays reverse `Roots` and `Elicitation` requests between sub-MCPs and your external session.

### 🛡️ Reliability
- **Survives Its Own Crash** — The bridge restarts a dead daemon and answers every request that was in flight. [Details](#-survival--handoff)
- **Damaged Files Do Not Stop It** — An unreadable `config.json`, a full disk or a malformed sub-MCP reply is reported in `status` and `doctor` while calls keep working.
- **Broken Sub-MCPs Are Named, Not Hidden** — A local sub-MCP whose program, `cwd`, `--directory` or path argument is gone shows as `broken` with the reason, is left out of routing, and a call to it answers at once with the fix. One that fails or hangs at start shows as `failing` with the reason and the next try, is skipped by asks during a growing cooldown, is not green in `doctor`, and a direct call answers at once with the last reason. A config change or reload clears that memory. One that runs from a git worktree or a `.pool/` slot gets a warning, since other work may replace that folder.
- **Runtime Circuit Breaker & Telemetry** — Tracks per-MCP call latency, error rate, and transport failures in memory. Three consecutive transport, timeout, or HTTP 5xx failures open an exponential circuit breaker (30 s to 5 m) so `agentic_ask` automatically bypasses the degraded server while logical tool `isError` replies never trip it; one successful direct call closes the circuit immediately, and `agentic_status` and `doctor` surface open circuits, high latency, and error rates within the 10,000-character status budget.
- **Router Model Self-Heal & CLI Guardrails** — When a router backend says its model is retired or unknown, the same ask is retried once with the backend's built-in model (`haiku` for `cli-claude`), and `status` tells you how to set another: `meta-agentic-mcp config set router.primary.model <model>`. Local CLI router backends enforce a hard timeout (default 60 s) with `SIGTERM` → 2 s `SIGKILL` escalation so hung CLIs never linger.
- **Offline-First Resilience** — Update checks and remote MCPs run asynchronously with tight timeouts so local stdio MCPs work instantaneously even with no internet connection.
- **Laptop Sleep/Wake Recovery** — Detects stale half-open remote HTTP/SSE connections after system sleep and reconnects automatically before executing your request.
- **Noisy `stdout` Tolerance** — Third-party stdio MCPs that print startup banners or plain logs to `stdout` are safely filtered into debug logs without crashing JSON-RPC framing.
- **GUI `PATH` Capture** — Remembers the `PATH` of the shell you run `init` in so macOS/desktop AI apps can reliably launch `npx`, `uvx`, `node`, and `python` sub-MCPs.
- **Loop, Cost & Disk Guardrails** — Enforces per-request max tool-call steps, retry caps, timeouts, automatic log rotation, and old cache/backup cleanup.

---

## 🚀 Quick Start

**Requirements:** Node.js `>= 20.0.0` (preflight-checked automatically, with `HTTP_PROXY` / `HTTPS_PROXY` support).

### 1. Install & Run Auto-Migration (Safe & Idempotent)

Run directly from [npm](https://www.npmjs.com/package/meta-agentic-mcp) with `npx` (zero-install):

```bash
# Preview everything that will be discovered and migrated — without modifying any files
npx meta-agentic-mcp init --dry-run

# Migrate (originals are backed up first)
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
- Consolidates your clients onto `meta-agentic-mcp`. Run `doctor` afterwards to check the result.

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

1. **Lightweight Bridges** start the shared daemon on demand, start it again when it dies, and keep external sessions open meanwhile.
2. **Single Shared Daemon** uses an atomic lock that is verified by asking the running daemon, plus owner-only IPC (`0600` Unix socket) so concurrent AI clients share one pool without duplicate processes or update races.
3. **Extensible Sub-MCP Fleet** manages local stdio, remote HTTP/SSE, stateful `per-session` instances, lazy startup, idle sleep, crash isolation, and project-scoped `.meta-agentic-mcp.json` overlays.

---

## 🛟 Survival & Handoff

Every session depends on one daemon, so this is what happens when it goes away:

| Event | What your session sees |
| :--- | :--- |
| Daemon crashes or is killed | The bridge starts it again after about a second. Requests in flight are answered: harmless ones (`tools/list`, `agentic_status`) run again, all others return an error saying **the outcome is unknown**. A call that may have had an effect is never repeated for you. |
| `self-update`, `daemon stop`, SIGTERM | Running calls finish and their replies are delivered first (up to `daemon.drainTimeoutMs`, default 60 s). What is still running then is reported as unknown. |
| A new version is installed | Once the files have settled, the daemon runs `daemon check` on the new build in a separate process. If it passes, the daemon hands over when nothing is running and sub-MCPs have been unused for 15 minutes. If it fails, the old daemon stays, and `status` and `doctor` say why. |
| `config.json` is damaged | The last good copy is used, never with looser security. The broken text is kept beside it as `config.json.broken-*`. Fix the file by hand or run `meta-agentic-mcp config restore`; the next change made through chat or the CLI also writes a whole file again. |

Running and installed build are compared in `status` and `doctor`. Turn the automatic handoff off with `daemon.handoff.enabled: false`.

**Updates from a local checkout.** `meta-agentic-mcp self-update --from <repo-dir> [--branch <name>]` runs the same pipeline as Preconquer: `git clone --no-checkout` into a private temp folder, checkout of the branch head (default: the repo's current branch), a check that `package.json` is `meta-agentic-mcp`, `npm ci`, `npm test`, `npm pack`, a rollback package of the installed build in `~/.meta-agentic-mcp/backups/` (only the newest is kept), `npm install -g`, then the restart above. A failing step changes nothing installed and prints the step with its last output lines. `self-update --rollback` reinstalls the saved package.

The source of the installed build is kept in `installed-source.json` (`commit`, `branch`, `repo`). The daemon compares it with the repository at start and every 10 minutes, off the call path. A missing folder or a hub that is behind shows as one `WARNING:` line in `status` and as yellow in `doctor`, with the `self-update --from` command to run.

**Self-updating.** A hub that is behind its branch runs that same `self-update --from` pipeline by itself as soon as no request, job or sub-MCP call is running, checks that the installed build starts, and rolls back to the saved package when it does not. The handoff above then moves the daemon to the new build. An update that fails is tried again after 10 minutes, 1 hour and 6 hours; a build that was rolled back is not tried again. Every step is in the audit log. Turn it off with `"selfUpdate": { "auto": false }`.

**Folders and Node.js that go away.** The daemon runs in the hub home, so deleting the project it was started from breaks neither updates nor sub-MCPs. When the Node.js that ran the hub is gone (`brew upgrade node`), the next daemon starts with another Node.js 20+ from PATH; when there is none, the CLI and the client say so.

**Sub-MCPs in a worktree.** A sub-MCP whose command or folder lies in a git worktree is pinned to the branch it first started on (`source-pins.json`). When that worktree is on another branch before a restart, the sub-MCP is `broken` with the path, both branches and the fix, and is not started. A new commit on the same branch is only logged. Set `"allowMovingSource": true` on the sub-MCP to follow the worktree.

**Limits:** Work inside a sub-MCP is lost when the daemon is killed, and `per-session` MCPs lose their state on any restart. Clients that connect with a bridge of their own get the draining, but crash recovery only if that bridge implements it. The first update from a version without handoff needs `self-update` once.

---

## 🧰 The 4 Meta-Tools

No matter how many sub-MCPs you register (5 or 50), your external AI session only ever sees these four tools:

| Meta-Tool | Purpose | Key Parameters |
| :--- | :--- | :--- |
| **`agentic_ask`** | Delegates a natural-language task (with optional context & format preference) to the internal router to discover, orchestrate, and refine sub-MCP calls. | `query`, `context?`, `returnRaw?`, `cwd?` |
| **`agentic_call`** | Direct pass-through execution of a known sub-MCP tool with **zero internal LLM overhead**. Also runs batches, reads resources and gets prompts. | `mcp`, `tool`, `arguments?`, `calls?`, `memory?`, `select?`, `maxChars?`, `result?`, `resource?`, `prompt?`, `cwd?` |
| **`agentic_manage`** | Searches the MCP Registry, installs/hot-attaches or removes MCPs, toggles `autoUpdate`, pins/unpins versions, switches read-only mode, or overrides risk labels. You approve, not the agent. | `action`, `query?`, `registry?`, `mcp?`, `transport?`, `command?`, `url?`, `autoUpdate?`, `version?`, `readOnly?`, `preserveRawOutput?`, `riskLevel?` |
| **`agentic_status`** | Lists every sub-MCP with its state and tool names grouped by risk. `mcp` + `tool` returns one full input schema, `query` searches tools by words, `detail` shows more. Idle MCPs show their last known tools without being started. Secrets and past arguments are never included. | `mcp?`, `tool?`, `query?`, `detail?`, `list?`, `includeLogs?`, `cwd?` |

### Batch

```json
{
  "calls": [
    { "id": "prs", "mcp": "github", "tool": "list_pull_requests", "arguments": { "state": "open" } },
    { "id": "details", "mcp": "github", "tool": "get_pull_request",
      "when": { "$from": "prs", "path": "items", "nonEmpty": true },
      "forEach": { "$from": "prs", "path": "items", "limit": 10 },
      "arguments": { "number": { "$item": "number" }, "rank": { "$index": true } } },
    { "mcp": "work-slack", "tool": "send_message",
      "when": { "$from": "details", "nonEmpty": true },
      "arguments": { "text": { "$from": "details", "path": "[0].title", "default": "No title" } } }
  ]
}
```

Steps run in parallel (8 at a time, up to 16 with `concurrency`) unless they refer to each other. `"mode": "sequential"` keeps the order and stops at the first error (`"stopOnError": false` continues). `$from` accepts an optional `default` when a path resolves to `null` or `undefined` (without `path` it inserts the whole text). `when` skips a step with `status: "skipped"` (`reason: "Condition not met."`) without triggering `stopOnError`. `forEach` fans out up to 20 items within `concurrency`, substituting `{"$item": "sub.path"}` (`""` for the whole item) and `{"$index": true}` and aggregating results for later `$from` steps. Macros preserve and expand `when`, `forEach`, and `$from.default` as well. The reply lists status, duration and result per step.

### Wait until

`until` repeats a call to a `read` tool until its result matches, alone or as a batch step:

```json
{ "mcp": "ci", "tool": "get_build", "arguments": { "id": 7 },
  "until": { "path": "status", "in": ["passed", "failed"], "intervalMs": 5000, "timeoutMs": 300000 } }
```

Conditions are `equals`, `notEquals`, `in` and `exists`. The interval is 2 seconds by default and 500 ms at least, the limit 2 minutes by default and 10 minutes at most. An error of the tool ends the wait at once. When time runs out, the reply is an error with the last result and the number of attempts. Add `background: true` to get a job id instead of waiting. Tools that change anything are refused.

### Macros

Run the steps once as a batch, then save them. Values become parameters, and nothing is typed twice:

```json
{ "action": "remember", "memoryName": "release-note", "fromLast": true, "replace": { "pr": 42 } }
```

```json
{ "memory": "release-note", "arguments": { "pr": 43 } }
```

The first is `agentic_manage`, the second `agentic_call`. You can also pass `calls` yourself with `{"$param": "pr"}` for a value and `{"$template": "notes-{pr}.md"}` inside text, and set defaults in `parameters`. Wrong parameters stop the macro before its first step. Every step passes the same checks as a single call, including your approval for destructive ones. `agentic_status` points out sequences that keep coming back, by tool name only.

**Auto macros.** When the same sequence of direct calls comes back a third time, the hub saves it as `auto:<mcp>-<last tool>` by itself. An argument that came from the result of an earlier step in every run is taken from that step again (`$from`); every other argument that changed becomes a required parameter. The reply to the call that completed the third run says how to run it in one call. Calls from the terminal count per folder, as long as no more than 10 minutes pass between them. Auto macros are listed in `agentic_status` and in the hub instructions; at most 20 are kept, the least recently used one goes first. Arguments and results of past calls stay in memory only; a macro holds paths, not result values.

**Typos in tool names.** A tool name the sub-MCP does not have gets the closest names back, with the arguments of the closest one. Only when one name is clearly meant and that tool only reads does the hub run it, and the reply says which tool ran. A tool that changes anything is never picked for you.

### Long Results

A reply is limited to 40,000 characters of text and `structuredContent` together, for a whole batch too. Above that you get the beginning, the total size and a result id:

```json
{ "result": "r_0f3c…", "select": "items[0:20].name" }
```

Read on with `select` (JSON paths with `[*]`, slices, `[-1]`), `search` (words) or `offset`. This never runs the tool again. Ask for less up front with `select` or `maxChars` on the call itself; later batch steps still see the full result. Images, audio and resources are not touched, and MCPs with `preserveRawOutput: true` stay uncut unless the call asks. Full results are kept masked in owner-only files for 24 hours (64 MB at most), readable by the same session or the same `cwd`.

### Saving files behind redacted credentials

Some tools answer with a download instead of the file: a URL plus a short-lived credential, such as `pdfDownload: {url, headers: {Authorization: "Bearer …"}, curl, fileName, sizeBytes, sha256, expiresAt}`. The hub masks that credential in every reply, so the agent cannot use the URL itself. Masking stays on. Instead, let the hub fetch the file:

```json
{ "mcp": "scholar-monster", "tool": "get_compile_result", "arguments": { "project_id": "…", "job_id": "…" },
  "saveFile": { "from": "pdfDownload", "path": "./cv.pdf" } }
```

```bash
meta-agentic-mcp call scholar-monster get_compile_result --args-json '{"project_id":"…","job_id":"…"}' --save-file pdfDownload=./cv.pdf
```

The reply is the usual masked result plus one line: `Saved /abs/cv.pdf (48213 bytes, sha256 …). Matches the sizeBytes and sha256 of the result.` When a reply had values masked, its last line says which (`pdfDownload.headers.Authorization, pdfDownload.curl`) and how to save the file. The CLI prints these lines on stderr, so stdout stays the tool's data.

- `from` is a JSON path in the result (`structuredContent`, or text that is JSON). `path` is a file, or an existing folder where the result's `fileName` is used. A relative path needs `cwd` (the CLI sends its own).
- Only `https` is fetched, redirects too (at most 5). When a redirect leaves the first origin, the result's headers are dropped. Only the headers of the result are sent, as they are: no stored secret is added and `${secret:…}` is not resolved.
- An existing file is replaced only with `"overwrite": true` (`--overwrite`). Symbolic links and the hub home folder are refused.
- The file is written to a hidden `.part` file next to it, checked against `sizeBytes` and `sha256` when the result has them, then renamed. A non-2xx answer, a mismatch, an expired `expiresAt`, more than 512 MB without a `sizeBytes`, 120 seconds or a cancel leave no file.
- The credential is used in memory for this one call. The reply, the audit log (a `download` entry with origin, bytes, SHA-256 and redirects), memory and kept results never hold it.
- Limits: not with `background` or in a `forEach` step. A remote (http or OpenAPI) sub-MCP may point to a loopback, private or link-local IP address only when it is its own host; a DNS name that resolves to such an address is not checked.

### OpenAPI APIs as sub-MCPs

Any REST API with an OpenAPI 3.x JSON spec becomes a sub-MCP, with no server to write:

```json
{ "action": "add", "mcp": "pets", "type": "openapi", "spec": "https://api.example.com/openapi.json",
  "auth": { "type": "bearer", "secret": "PETS_TOKEN" } }
```

```bash
meta-agentic-mcp auth pets --key PETS_TOKEN        # store the token first, in the terminal
meta-agentic-mcp add pets --type openapi --spec ./openapi.json --base-url https://api.example.com/v1 --auth bearer --key PETS_TOKEN
```

Each operation is a tool named by its `operationId` (or `method_path`), with arguments from its parameters and a `body` for the request body. GET and HEAD are `read`, POST, PUT and PATCH `write`, DELETE `destructive`; change that per method with `openapi.methodRisk` or per tool with a risk override. Calls go through the same pool as any sub-MCP: batches, macros, result limits, approvals, read-only mode, secret references (`bearer`, `header` or `query` auth) and the circuit breaker all apply. A string body is sent as a JSON string when the operation takes JSON, and as it is for other content types. Specs above 2 MB are refused and only the first 200 operations are served.

### Discover

`agentic_manage(action="discover", query="calendar")` searches the [official MCP Registry](https://registry.modelcontextprotocol.io), and `action="install", registry="<name>"` resolves an entry to an exact npm/PyPI version or an `https` URL that you then approve. Only the search words (or the chosen name) leave your machine. Anyone can publish to the registry, so read the command before you approve. Use another registry with `discovery.registryUrl`.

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
| **Hostile repositories** | Project Trust | MCPs in a repo's `.meta-agentic-mcp.json` never start, connect or receive secrets until you run `meta-agentic-mcp trust`; any edit revokes it |
| **An agent approving its own requests** | Approvals Outside of Chat | Approve in a client prompt (MCP elicitation) or with `meta-agentic-mcp approve <id>` on an interactive terminal; a shell without one is refused |
| **Supply-chain & rug-pull changes** | Schema Diffs, Quarantine & Approval Gates | Definitions are checked on install, on update and on every refresh; poisoned tools are quarantined, major bumps (`1.x → 2.x`) wait for approval; optional grace period |
| **Local daemon hijacking / CSRF** | Locked-Down Local IPC | Owner-only `0600` Unix domain socket + single-instance file lock; optional `127.0.0.1` HTTP bridge requires random bearer token, an exact loopback `Host` & `Origin` validation |

### 1. Out-of-Band Secrets & Inline Secret Rejection

A refused install names the exact command for each value (`meta-agentic-mcp auth <name> --key <SECRET>`) and the reference to send instead (`"Bearer ${secret:<SECRET>}"`). Asking again with the same content keeps the one approval that waits; a changed request replaces it.
- **Active inline rejection in chat** — Plaintext API keys or tokens passed in `agentic_manage` arguments (`env`, `headers`, `command`, `args` or `url`) are actively intercepted and rejected by `detectInlineSecretsInManageArgs` (`src/security/approval.ts`), preventing credentials from ever entering external LLM chat logs.
- **Out-of-band storage** — Configs only store `${secret:KEY_NAME}` references. Secrets are collected exclusively out-of-band via `meta-agentic-mcp auth <mcp>` (persisted to an atomic `0600` `~/.meta-agentic-mcp/.env` file) or local OAuth flows (`src/config/secrets.ts`).
- **Automatic masking & hot-swap continuity** — Separate OS Keychain and stat-cached `.env` stores ensure keychain-only and file-backed secrets are redacted across all logs and replies, alongside extended secret patterns (`sk-`, `sk-ant-`, `sk_live_`/`rk_live_`, `ghp_`, `gho_`, `github_pat_`, `AKIA...`, `AIza...`, `hf_`, JWTs, Slack webhooks, PEM private keys, `xox*-`, `Bearer ...`, and `https://user:pass@host` URL credentials → `[REDACTED]`), while auth state and secret mappings remain intact across zero-downtime MCP hot-swaps.

### 2. Minimal-Privilege Per-MCP Environment Isolation
- **No parent shell inheritance** — Sub-MCP child processes never inherit the parent shell's full `process.env`.
- **Explicit allowlist + per-server mapping** — `buildIsolatedEnv` (`src/config/secrets.ts`) forwards only a minimal set of safe runtime variables (`PATH`, `HOME`, `TMPDIR`, proxy/CA settings) together with the specific `env` entries mapped to that sub-MCP, blocking lateral secret access across sibling MCPs or host shell tokens.

### 3. Prompt-Injection & Tool-Poisoning Isolation
- **Untrusted data boundary** — Sub-MCP tool descriptions and call results are wrapped in `<untrusted_data source="...">` delimiters (`wrapUntrustedData`) with embedded `</untrusted_data>` tags escaped before reaching the internal router (`src/security/prompt-guard.ts`).
- **Line-by-line directive & hidden-Unicode blocking** — `sanitizeToolResultForRouter` and `containsSuspiciousToolPoisoning` scan output and tool definitions for executable injection or poisoning payloads — including invisible zero-width/bidi/Unicode Tag Block characters, `agentic_call`/`agentic_ask`/`agentic_manage` invocations, Korean/English prompt-override directives, `~/.ssh` or `~/.env` exfiltration, and shell execution.
- **Zero-loss presentation & media fidelity** — Legitimate output-formatting guidance (Markdown tables, JSON schemas, citation links) and non-text / `structuredContent` blocks are preserved intact rather than mangled or dropped.

### 4. 4-Tier Automatic Risk Labeling & Fail-Safe Read-Only Mode
- **4-tier classification chain** — Every sub-MCP tool is classified into `read`, `write`, `destructive`, or `external` via `classifyTools` (`src/security/risk-labeler.ts`) in strict priority order:
  1. **Manual user override** (`toolRiskOverrides`)
  2. **Official MCP annotations** (`destructiveHint`, `readOnlyHint`, `openWorldHint`)
  3. **Internal AI classifier**
  4. **Deterministic heuristic classifier**
- **Primary-verb accuracy & fail-safe default for `readOnlyMode`** — Heuristic labeling prioritizes primary tool-name verbs over incidental nouns or benign idioms (`"drop shadow"`, `"reset zoom"`) in descriptions, honors explicit `destructiveHint: false`, upgrades stale `tools-cache.json` entries automatically via `RISK_CLASSIFIER_VERSION` (while preserving `toolRiskOverrides`), and defaults ambiguous tools to `write` (never `read`).
- **Side-effect-safe retries** — Self-healing auto-retries are strictly restricted to `read`-labeled tools so transient failures never trigger duplicate `write`, `destructive`, or `external` actions.

### 5. Project Trust
- **Nothing runs because you opened a folder** — MCPs in a project's `.meta-agentic-mcp.json` stay inert until you trust that file. They also cannot replace a global MCP of the same name.
- **`meta-agentic-mcp trust [path]`** prints the commands, URLs and secret names it would allow, then records the file's real path and SHA-256 in your home directory. Any later edit, including a `git pull`, revokes the trust. Undo it with `--revoke`.

### 6. Approvals, Rug-Pulls & Quarantine
- **Approvals come from you, not from chat** — Installing, removing, policy changes, major updates and quarantine releases show the exact command or URL. Clients with MCP elicitation ask you inside the same call. Otherwise the request waits for `meta-agentic-mcp approve <id>` and expires after `approvalTtlMinutes`. An agent calling `action="approve"` is refused.
- **Changed behaviour** — Earlier versions accepted approvals from chat. To get that back, set `security.approvalChannel` to `"chat"` in `config.json`; it cannot be changed from chat.
- **Destructive calls** — With `requireApprovalForDestructive: true`, every `destructive` tool call needs your approval for exactly these arguments, once. It is off by default and applies to direct calls, `agentic_ask`, shortcuts and batch steps.
- **Quarantine** — A tool whose description contains instructions aimed at the model cannot be called and is hidden from the router until you release that exact definition. New `destructive` or `external` tools without such text stay usable and are reported in status and logs.
- **Only on a terminal** — `approve` and `trust` refuse to run without an interactive terminal, also with `--yes`, because every coding agent has a shell. `reject`, `approvals` and `trust --revoke` work anywhere. For CI, set `security.allowNonInteractiveApproval: true` in `config.json` by hand; chat, the CLI and `import` cannot set it.
- **Limits** — This stops an agent that simply runs the command. It does not stop a program that runs as your user and means to get around it: it can edit the same files or fake a terminal. Keep an agent's shell permissions tight. Poisoning detection is pattern based and can miss a well-disguised description.
- **Pre-swap diffing** — Before hot-swapping an update, `AutoUpdater` stages the candidate and runs `detectSchemaChanges` (`src/updater/updater.ts`, `src/security/risk-labeler.ts`) to flag rug-pull indicators:
  - Newly added `destructive` or `external` tools
  - Mass tool removals (`>= 50%` of existing tools)
  - Suspicious or poisoned tool descriptions
- **Stability grace period** — Setting `stabilityGraceHours` (e.g., `24`) delays automatic updates for newly published npm/PyPI releases, reducing exposure to freshly published malicious packages.

### 7. Locked-Down Local Daemon IPC
- **Owner-only Unix domain socket** — By default, client bridges talk to the shared daemon over a Unix domain socket restricted to `0600` (owner read/write only), protected by a single-instance lock. A lock left by a crash or reboot is recognized by asking the socket, not by its PID.
- **Hardened optional HTTP bridge** — When the local HTTP bridge is enabled, it binds strictly to `127.0.0.1`, requires a cryptographically random bearer token on every request, and checks `Origin` and an exact loopback `Host` to block cross-origin and DNS-rebinding attacks. Message sizes are limited on both channels.

---

## 💻 CLI Reference

| Command | Description |
| :--- | :--- |
| `meta-agentic-mcp init [--dry-run] [--cwd <dir>]` | Scan existing AI client & project configs, back up originals, extract secrets, and migrate to `meta-agentic-mcp`. |
| `meta-agentic-mcp serve` | Start the lightweight stdio MCP bridge (auto-starts the shared daemon if needed). |
| `meta-agentic-mcp tools [words]` | List or search every connected tool. `tools <mcp> <tool>` prints its schema. |
| `meta-agentic-mcp call <mcp> <tool> [--args-json <json>\|-]` | Run a tool from a shell, see [Terminal Use](#terminal-use). |
| `meta-agentic-mcp call <mcp> <tool> --save-file <from>=<file> [--overwrite]` | Let the hub download the file the result describes, see [Saving files](#saving-files-behind-redacted-credentials). |
| `meta-agentic-mcp call <mcp> <tool> --until-json <json>` | Repeat a read tool until its result matches, see [Wait until](#wait-until). |
| `meta-agentic-mcp call --calls-json <json>\|- [--mode parallel\|sequential] [--concurrency <n>]` | Send a whole [batch](#batch). |
| `meta-agentic-mcp daemon <start\|stop\|status\|run\|check>` | Control or inspect the background shared daemon process. |
| `meta-agentic-mcp status` | Show live daemon state, read-only mode, and sub-MCP summary (works offline too). |
| `meta-agentic-mcp add <name> --command <cmd> [--args "a,b"]` | Register and hot-attach a local stdio sub-MCP (supports `--alias`, `--purpose`). |
| `meta-agentic-mcp add <name> --url <url>` | Register and hot-attach a remote Streamable HTTP / SSE sub-MCP. |
| `meta-agentic-mcp remove <name>` | Remove a sub-MCP and detach it from the running daemon. |
| `meta-agentic-mcp trust [path] [--dry-run\|--revoke\|--list]` | Review and allow the MCPs of a project file, or take it back. |
| `meta-agentic-mcp approvals` | List what is waiting for your approval, with the exact command or URL. |
| `meta-agentic-mcp approve <id>` / `reject <id>` | Decide on a waiting request. `approve` needs an interactive terminal. |
| `meta-agentic-mcp pin <name> <version>` | Pin a sub-MCP to a specific version (exempt from auto-updates). |
| `meta-agentic-mcp auth <mcp> [--key K --value V]` | Store API keys or tokens **out-of-band** (never in chat logs or plaintext config). |
| `meta-agentic-mcp doctor [--json]` | Run traffic-light health diagnostics with actionable fix commands. |
| `meta-agentic-mcp logs [--mcp <name>] [--limit N]` | Query structured, secret-masked routing, update, and rollback audit logs. |
| `meta-agentic-mcp export [file]` | Export a portable, secret-free configuration snapshot. |
| `meta-agentic-mcp import <file>` | Restore a portable configuration snapshot on any machine. |
| `meta-agentic-mcp config restore` | Replace an unreadable `config.json` with the last good copy. |
| `meta-agentic-mcp self-update` | Check the installed build, let running calls finish, and restart the daemon with it. |
| `meta-agentic-mcp self-update --from <repo-dir> [--branch <name>]` | Build, test and install a local checkout, then restart. Nothing changes when a step fails. |
| `meta-agentic-mcp self-update --rollback` | Reinstall the build saved by the last `self-update --from`. |
| `meta-agentic-mcp config set router.primary.model <model\|default>` | Set the router model (also `router.fallbacks.<n>.model`). |
| `meta-agentic-mcp --help` / `--version` | Print usage or version and exit; nothing is started. |
| `meta-agentic-mcp uninstall [--restore]` | Stop the daemon and optionally restore all backed-up original client configs. |

### Terminal Use

Scripts, cron jobs and agents without MCP support can use every connected tool:

```bash
meta-agentic-mcp tools "pull request"
meta-agentic-mcp call github get_pull_request --args-json '{"number": 42}' --select title
echo '{"pr": 43}' | meta-agentic-mcp call --memory release-note --args-json -
meta-agentic-mcp call scholar-monster download_pdf --args-json '{"project_id":"…","job_id":"…"}' --save-file pdfDownload=./cv.pdf
meta-agentic-mcp call ci get_build --args-json '{"id": 7}' --until-json '{"path":"status","equals":"passed"}'
meta-agentic-mcp call --calls-json '[{"mcp":"fs","tool":"read_file","arguments":{"path":"/a"}},{"mcp":"fs","tool":"read_file","arguments":{"path":"/b"}}]'
meta-agentic-mcp call --calls-json - --mode sequential < steps.json
```

The result goes to stdout and messages to stderr. The exit status is 0 only when everything succeeded. These calls pass the same checks as calls from chat. Output is complete unless you give `--max-chars`; `--json` prints the raw result.

---

## ⚙️ Configuration

Global config lives at `~/.meta-agentic-mcp/config.json` (override via `--home` or `META_AGENTIC_MCP_HOME`; legacy `~/.agentic-mcp`, `AGENTIC_MCP_HOME` and `.agentic-mcp.json` are still honored). Add `.meta-agentic-mcp.json` to any repository root for project-scoped MCPs and overrides, and allow it with `meta-agentic-mcp trust`.

### Example `config.json`

```json
{
  "version": 2,
  "router": {
    "primary": {
      "type": "anthropic",
      "model": "claude-haiku-5-5",
      "apiKeySecret": "ANTHROPIC_API_KEY"
    },
    "fallbacks": [
      { "type": "cli-claude" },
      { "type": "heuristic" }
    ],
    "maxSteps": 10,
    "maxRetries": 2,
    "timeoutMs": 30000,
    "backendCooldownMs": 120000
  },
  "security": {
    "readOnlyMode": false,
    "requireApprovalForManage": true,
    "requireApprovalForMajorUpdate": true,
    "requireApprovalForDestructive": false,
    "approvalChannel": "user",
    "approvalTtlMinutes": 60,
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

A `shared` sub-MCP is one process for everybody and runs in the folder of whoever called it first. When a call from another folder passes a relative path, the reply names the folder it was resolved in. Use absolute paths, or `"sessionMode": "per-session"` for one process per session in the caller's own folder.

The daemon picks up valid edits of this file within seconds. The CLI, chat and the updater change only their own entry, so your edits are kept.

| Key | Default | Meaning |
| :--- | :--- | :--- |
| `results.maxChars` | `40000` | Limit per reply, `0` = none. Also `keepHours` (24) and `maxStoreMb` (64) for kept results. |
| `daemon.drainTimeoutMs` | `60000` | How long a stopping daemon waits for running calls. |
| `daemon.maxCallDurationMs` | `1800000` | Upper limit for a call that keeps reporting progress. Per MCP: `maxCallDurationMs`, `callTimeoutMs`. |
| `daemon.handoff` | on | `enabled`, `checkIntervalMs` (30000), `settleMs` (20000), `idleMs` (900000). |
| `security.allowNonInteractiveApproval` | `false` | For CI only: `approve` and `trust` without a terminal. |

### Supported Internal Router Backends

| Backend Type | Mode | Description |
| :--- | :--- | :--- |
| `anthropic` | API | Direct Anthropic Messages API (default model `claude-haiku-5-5`) |
| `openai` | API | Direct OpenAI API |
| `xai` | API | Direct xAI / Grok API |
| `openrouter` | API | OpenRouter OpenAI-compatible API (`OPENROUTER_API_KEY`, default model `anthropic/claude-haiku-4.5`) |
| `gemini` | API | Google Gemini API (`GEMINI_API_KEY`, default model `gemini-2.5-flash-lite`) |
| `ollama` | Local HTTP | Local Ollama server (default `http://127.0.0.1:11434`, default model `llama3.2`, no API key required) |
| `openai-compatible` | Local / Custom HTTP | Any OpenAI-compatible Chat Completions endpoint (LM Studio, vLLM, LiteLLM, etc.) with configurable `baseUrl` and optional `apiKeySecret` |
| `cli-claude` | Local CLI | Uses your locally authenticated Claude CLI (default model `haiku`), without your MCP servers or tools |
| `cli-codex` | Local CLI | Uses your locally authenticated Codex CLI in a read-only sandbox, without your Codex config |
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
      "model": "anthropic/claude-haiku-4.5",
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

The end-to-end test suite verifies the shared daemon, 4 meta-tools, socket/HTTP security, lazy start & idle sleep, per-session isolation, crash recovery and draining, single instance, config durability, result budget, macros, cancellation & progress relay, client migration (`JSONC`/`TOML`) & restore, pluggable routers, self-healing retries, and zero-downtime hot-swap with automatic rollback.

---

## 🗺️ Roadmap

- [x] **Phase 1** — Shared daemon, 4 meta-tools, local stdio & remote HTTP sub-MCPs, pluggable internal router, pass-through, zero-downtime auto-updates & rollback
- [x] **Phase 2** — `init` auto-migration (Claude Code, Claude Desktop, Codex, Antigravity, Grok, Cursor, Windsurf, VS Code, Cline, Roo Code, Zed), local CLI adapters, lazy start & idle sleep, `doctor`, masked audit logs, progress & cancellation propagation
- [x] **Phase 3** — AI automatic tool risk labeling, read-only safety mode, project-scoped `.meta-agentic-mcp.json`, supply-chain grace period & rug-pull detection, `export` / `import`, `uninstall --restore`
- [x] **v1.0 (GA & Ecosystem)** — Expanded `init` auto-migration adapters (Cursor, Claude Desktop, Windsurf, VS Code, Cline/Roo Code, Zed), standard remote MCP OAuth 2.1 (PKCE, Dynamic Client Registration, token refresh), local/custom LLM router backends (Ollama, LM Studio, OpenAI-compatible `baseUrl`, Gemini), and cross-platform Linux (`libsecret`) & Windows (Named Pipes, Credential Manager) parity
- [x] **Trust & Scale** — Project trust, user-only approvals, quarantine, batch calls, MCP Registry discovery, `Resources` & `Prompts`, complete Streamable HTTP, local tool shortlist for the router
- [x] **Survival & Macros** — Crash recovery, draining, verified handoff to new builds, config fallback, result budget, macros, progress relay, `tools` / `call` on the terminal, terminal-only approval
- [ ] **v1.5 (Routing Scale & Profiles)** — Semantic tool search and one-command `work` / `personal` / `prod-readonly` profile switching
- [ ] **v2.0 (Full Protocol)** — Publisher verification for discovered MCPs and `Sampling` routing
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
