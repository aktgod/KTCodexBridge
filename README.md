# KTCodexBridge

English | [简体中文](README.zh-CN.md)

Zero-dependency MCP (Model Context Protocol) bridge connecting **Antigravity (Gemini)** with the native **Windows ChatGPT / Codex Desktop App**.

Put **Antigravity on the left** (planning, frontend, review & acceptance) and **Codex Desktop on the right** (backend implementation, code audits, scripts, or second-opinion debugging)—watch Codex work live in its native window while Antigravity dispatches tasks, tracks progress, and collects structured results automatically.

> **Protocol & Recovery Semantics**: See [docs/PROTOCOL.md](docs/PROTOCOL.md) for the full state machine, `delivery_unconfirmed` rules, idempotency guarantees, and `kt-delivery-v1` schema.

---

## How Dual-Window Collaboration Works

```mermaid
flowchart LR
    U[User in Antigravity] --> A[Antigravity / Gemini]
    A -- "codex_dispatch (codex.exe queue)" --> C[Windows Codex Desktop App]
    C -- "live execution visible in GUI" --> L["~/.codex/sessions/*.jsonl"]
    L -- "codex_status / codex_result" --> A
    A -- "review, tests & final report" --> U
```

---

## Verified Version Matrix

| Component | Verified Version | Notes |
| :--- | :--- | :--- |
| OS | Windows 11 (`win32 10.0.26200`) | Native Windows execution (`shell: false`) |
| Node.js | `v26.13.1` | Requires Node.js `>= 20.0.0`, zero npm dependencies |
| ChatGPT / Codex Desktop App | Microsoft Store `OpenAI.Codex` (`26.1201.5006.0`) | Uses bundled native `codex.exe` |
| Bundled Codex CLI | `codex-cli 0.174.0-alpha.17` | Must support `codex queue` |
| MCP Client | Antigravity Desktop | Configured via `%USERPROFILE%\.gemini\config\mcp_config.json` |

---

## Step-by-Step Setup & First Dual-Window Run

Someone who has never seen this codebase can follow Steps 1–6 to get dual-window collaboration working from scratch.

### Step 1: Prerequisites
1. Install and sign in to the **Microsoft Store ChatGPT / Codex Desktop App** on Windows.
2. Confirm **Node.js `>= 20`** and **Git** are installed:
   ```powershell
   node --version
   git --version
   ```

### Step 2: Clone & Run Local Self-Check
```powershell
git clone https://github.com/aktgod/KTCodexBridge.git
cd KTCodexBridge

# Run all 11 automated end-to-end verification suites
node test/verify.mjs

# Run 5 redacted environment checks (does NOT send any message)
node src/server.mjs --doctor
```
Expected `--doctor` result before MCP registration: `environment`, `queue_capability`, `event_observability` (or `unknown` if you have no chats yet), and `state_health` should be `OK`; `mcp_config` will report `WARN` until Step 3.

### Step 3: Register in Antigravity `mcp_config.json`
Open `%USERPROFILE%\.gemini\config\mcp_config.json` and add `"codex-desktop"` under `"mcpServers"` (replace `<path-to-KTCodexBridge>` with your actual clone path):

```json
{
  "mcpServers": {
    "codex-desktop": {
      "command": "node",
      "args": [
        "<path-to-KTCodexBridge>\\src\\server.mjs"
      ],
      "disabled": false
    }
  }
}
```

### Step 4: Reload MCP Servers & Verify
1. Refresh / reload MCP servers in Antigravity (or open a new conversation).
2. Run `node src/server.mjs --doctor` again and verify all 5 checks report `OK`:
   ```text
   KTCodexBridge v1.0.0 --doctor (redacted report)
   Overall: OK

   [OK] environment: ...
   [OK] queue_capability: CLI supports `codex queue`; ...
   [OK] event_observability: ...
   [OK] state_health: ...
   [OK] mcp_config: "codex-desktop" registered (node), entry script verified.
   ```

### Step 5: Prepare the Right-Hand Codex Desktop Window
1. Open your target Git repository in the **Codex Desktop App**.
2. Create a dedicated chat for collaboration (e.g. `my-project-backend`) and keep it open.
3. Tip: Use one dedicated chat per repository so `cwd` stays aligned and contexts do not mix.

### Step 6: Run Your First Dual-Window Smoke Test
In **Antigravity** (left window), send this prompt:

> Use `codex-desktop` to list available Codex threads, bind the UUID of `my-project-backend`, and dispatch a read-only test (`advisory_mode: "readonly_review"`, `check_workspace_status: true`): "Read-only test: tell me the current working directory and main backend entry point without modifying any files." Wait for completion and show me the result.

What you should observe:
1. Antigravity calls `codex_list_threads` and verifies the thread UUID and `cwd`.
2. Antigravity calls `codex_dispatch` and receives a `dispatch_id` + `request_id` immediately.
3. Within a few seconds, the **right-hand Codex Desktop window** automatically wakes up, displays the task (with `[kt-task:<request_id>]` appended), and executes it live.
4. Antigravity calls `codex_result` and receives `status: "completed"`, the full `final_message`, `delivery`, and `observed` (with `enforcement: "advisory"` and `workspace_status_changed: "unchanged"`).

### Step 7 (Optional): Install the `codex-collab` Skill
The MCP server works standalone. If you also want ready-made multi-role collaboration templates (full-stack split, read-only code audit, standalone script/test generation, and second-opinion debugging), copy the bundled skill into your Antigravity global skills directory:

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini\config\skills\codex-collab" | Out-Null
Copy-Item ".\skills\codex-collab\SKILL.md" "$env:USERPROFILE\.gemini\config\skills\codex-collab\SKILL.md" -Force
```
The skill is **mention-triggered only**—it activates only when you explicitly ask Antigravity to collaborate with Codex and stays out of the way during normal coding.

---

## MCP Tools Reference

| Tool | Purpose |
| :--- | :--- |
| `codex_list_threads` | List recent Codex Desktop threads (`thread_id`, `thread_name`, `cwd`, `updated_at`). Supports `require_session_file: true` (filters by local session file before `limit`) for initial binding; verify the returned `cwd`. |
| `codex_dispatch` | Queue a task to a thread UUID (`request_id` idempotency + conflict detection, optional pre-queue `expected_cwd` guardrail, `[kt-task:<request_id>]` anti-cross-talk tag, `advisory_mode: "implement" \| "readonly_review"`, optional `check_workspace_status`). Returns immediately. |
| `codex_status` | Lightweight status snapshot (`dispatching`, `delivery_unconfirmed`, `queued`, `running`, `waiting_approval`, `completed`, `failed`, `aborted`) separated from `observation_status` (`ok`, `degraded`). |
| `codex_result` | Collect `final_message` (which can be truncated), self-reported `delivery` (`kt-delivery-v1` with narrow trailing `json` fallback), and objective `observed` metrics. Supports `wait_seconds` polling (recommended `60–120` for Antigravity; returns early on `waiting_approval`/degraded/unconfirmed) and optional `include_trace: true`. |

### Structured Delivery (`kt-delivery-v1`)
Ask Codex to append a fenced `kt-delivery-v1` JSON block at the end of its final answer:

````markdown
```kt-delivery-v1
{
  "plan_revision": "r1",
  "changed_files": ["src/routes/health.js", "test/health.test.js"],
  "checks": [
    { "name": "unit", "cmd": "npm test", "status": "passed", "summary": "12 passed" },
    { "name": "e2e", "status": "not_run", "summary": "No local DB configured" }
  ],
  "blockers": []
}
```
````
- Missing or invalid blocks only set `delivery.status` to `"missing"` / `"invalid"` and **never** discard `final_message`.
- `observed` deduplicates replayed events in the bound `turn_id` and reports `commands_executed_count`, `tool_calls_count`, tri-state `file_edits_observed` (`true` | `false` | `"unknown"`), and `workspace_status_changed` (`not_checked` | `unchanged` | `changed`).
- Note: `workspace_status_changed: "unchanged"` only means the `git status --porcelain` entry list is identical (additional edits to an already-modified file may keep the same status entry).

---

## Migration Guide (v0.2.0 → v1.0.0)

If you previously ran **v0.2.0** (which stored all dispatches in a single `~/.codex/kt-codex-bridge-state.json` file):

1. **Zero manual steps required**: On startup (`initialize`) or the first tool call, v1.0.0 automatically migrates every record from `kt-codex-bridge-state.json` into individual files under `~/.codex/kt-codex-bridge/dispatches/<request_id>.json`.
2. **Safe if interrupted**: Each record is written atomically. If the process exits mid-migration, restarting skips already-migrated files and finishes the remaining records.
3. **Preserves idempotency & unconfirmed dispatches**: Existing `dispatch_id`, `request_id`, `turn_id`, and `delivery_unconfirmed` states are preserved intact.
4. **Backup retained**: Only after every record is verified on disk does the bridge rename the legacy file to `kt-codex-bridge-state.json.migrated`.
5. **Retention cleanup**: Only **confirmed terminal** records (`completed`, `failed`, `aborted`) older than `CODEX_BRIDGE_RETENTION_DAYS` (default `7`) are pruned automatically. In-flight and `delivery_unconfirmed` records are never pruned.

---

## Troubleshooting

- **`Refusing to execute Windows batch wrapper (.cmd/.bat)`**: Point `CODEX_EXE` to the native `codex.exe` (auto-discovered from `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe` by default). Batch wrappers are rejected to prevent shell argument expansion of prompt text.
- **Task stays in `delivery_unconfirmed`**: Do not auto-resend with a new `request_id` immediately. Poll `codex_status` / `codex_result` first—if Codex Desktop picked up the task, KTCodexBridge will automatically claim it via `[kt-task:<request_id>]`.
- **Task shows `waiting_approval` or 45s+ without new events**: Check the right-hand Codex Desktop window in case an approval dialog is waiting for your click.
- **Long-running tasks & 180s MCP timeout**: Antigravity's MCP client times out around 180s per tool call. Pass `wait_seconds: 90` (at most `120`) in `codex_result` and poll in segments if `wait_timed_out: true` is returned. Leave `resume` at its default `false` on Microsoft Store Codex Desktop to avoid local daemon warnings. If one occurs, inspect the original `request_id` before considering another dispatch.
- **Filing a bug report**: Run `node src/server.mjs --doctor --json` and paste the redacted output into a GitHub Issue.

---

## Optional Environment Variables

| Variable | Description |
| :--- | :--- |
| `CODEX_EXE` | Explicit path to native `codex.exe` (auto-discovered by default; `.cmd`/`.bat` rejected) |
| `CODEX_HOME` | Override Codex home directory (default: `~/.codex`) |
| `CODEX_BRIDGE_STATE_DIR` | Override per-request state directory (default: `~/.codex/kt-codex-bridge/dispatches`) |
| `CODEX_BRIDGE_STATE_PATH` | Override legacy v0.2.0 state file path for migration |
| `CODEX_BRIDGE_RETENTION_DAYS` | Retention window in days for confirmed terminal records (default: `7`) |
| `MCP_CONFIG_PATH` | Override `mcp_config.json` path checked by `--doctor` |

---

## License

[MIT](LICENSE)
