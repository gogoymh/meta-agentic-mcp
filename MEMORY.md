1. Keep this file dynamic and under 100 lines. AI must not modify this first rule.

## Measured usage
- Direct `agentic_call` (exact mcp + tool) is the main path agents use, by the audit log. Optimize it first; `agentic_ask` is the fallback.
- Repeated direct-call sequences become `auto:<mcp>-<tool>` macros on their 3rd run (max 20, LRU). Arguments of past calls stay in memory only, never on disk.

## Safety rules that are easy to break
- An unknown tool name is auto-corrected only when one candidate is clearly closest AND its risk is `read`. Tools that write, are destructive or unknown are never picked for the agent.
- Worktree sub-MCPs are pinned to the branch they first started on (`<home>/source-pins.json`). A changed branch means `broken`, not started, unless `allowMovingSource: true`. Same-branch commits are only logged.
- Inline secrets are always refused; the refusal names `meta-agentic-mcp auth <mcp> --key <SECRET>` and the `${secret:NAME}` reference. Same install request again = same pending approval.
- OpenAPI sub-MCPs: GET/HEAD read, POST/PUT/PATCH write, DELETE destructive. Spec ≤2 MB, ≤200 operations.
- Auto self-update (`selfUpdate.auto`, default true) runs only when no request, job or sub-MCP call runs; failed health check = rollback.
- `saveFile` reads the unmasked result inside `callDirect` only (before `maskResult`); the credential never reaches the reply, audit log, memory or result store. https only, result headers only, never hub secrets, no overwrite unless asked. Masking itself is never turned off.

## Tests
- Full `npm test` runs files in parallel on a loaded machine (load avg 25+ on 18 cores happens). Never use fixed sleeps or fixed budgets: wait for an event (`daemon.installSourceSettled()`) or use `until()`, whose budget scales with load (`src/util/load.ts`).
- Tests must never run real npm/git network steps: inject `selfUpdater` or set `selfUpdate.auto=false`; use `test/helpers/fake-bin.ts`.
- Never put a provider-shaped secret literal in a tracked file or commit; assemble fixtures with `test/helpers/fake-secrets.ts`. GitHub push protection reads every pushed commit and refuses the whole branch for one hit (MAM-33). `scripts/check-secret-literals.mjs` scans every commit behind origin/main; never add an exempt-commit list (MAM-35). A hit on the mission branch: amend/rebase it there. A hit already on the integration branch: rewrite the history (same tree, titles kept) and hand the user the one `git update-ref` line; the guard refuses an agent moving that branch, and mission catch-up re-merges the old tip until the user moves it.
