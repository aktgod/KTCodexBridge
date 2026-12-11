# KTCodexBridge Protocol & Recovery Semantics (v1.1.3)

This document defines the stable tool contracts, state machine transitions, idempotency rules, and structured delivery schema (`kt-delivery-v1`) for **KTCodexBridge**.

---

## 1. Architecture Overview

KTCodexBridge is a zero-dependency Node.js MCP server (JSON-RPC 2.0 over stdio NDJSON) bridging an MCP client (such as Antigravity) with the native **Windows ChatGPT / Codex Desktop App**:

- **Dispatch channel**: Invokes the bundled native `codex.exe queue --thread <uuid> --message <tagged_text>` directly (`shell: false`; `.cmd`/`.bat` wrappers are explicitly rejected).
- **Observation channel**: Reads local Codex session metadata (`~/.codex/session_index.jsonl`) and per-thread JSONL rollout logs (`~/.codex/sessions/**/rollout-*-<thread_id>.jsonl`). `codex_list_threads` always reports `scope: "local_session_index"` and `filtered_out_without_session_file` (when `require_session_file: true`), and returns a targeted `hint` on empty results distinguishing "matched in local index but no local rollout log found" from "no match in local index (cloud/web ChatGPT conversations are not listed)".
- **Persistence**: Stores one atomic JSON file per `request_id` under `~/.codex/kt-codex-bridge/dispatches/<request_id>.json` using `O_CREAT | O_EXCL` exclusive creation and bounded Windows-safe atomic rename retries.

---

## 2. Task State Machine

```mermaid
stateDiagram-v2
    [*] --> dispatching: codex_dispatch (Phase 1 placeholder)
    dispatching --> queued: CLI receipt matches target thread UUID
    dispatching --> delivery_unconfirmed: CLI error / timeout / receipt mismatch
    delivery_unconfirmed --> running: Matching [kt-task:<request_id>] observed in log
    delivery_unconfirmed --> completed: Matching turn already completed in log
    queued --> running: Matching UserMessage turn observed
    running --> waiting_approval: Explicit approval request event
    waiting_approval --> running: Approval resolved / next item completed
    waiting_approval --> aborted: Approval denied / rejected
    running --> completed: task_complete event
    running --> failed: Explicit error / turn_failed event
    running --> aborted: Explicit turn_aborted / turn_cancelled event
```

### Status Definitions

| Status | Meaning | Recommended Client Action |
| :--- | :--- | :--- |
| `dispatching` | Placeholder persisted before invoking `codex queue`. | Wait briefly or poll `codex_status`. |
| `delivery_unconfirmed` | CLI failed, timed out, crashed before confirmation, or stdout did not confirm the target thread UUID. | **Do not auto-resend.** Poll `codex_status` / `codex_result` first—if Codex Desktop picked up the message, the bridge will claim it via `[kt-task:<request_id>]`. Only issue a new `request_id` after confirming it did not arrive. |
| `queued` | Queue receipt confirmed; waiting for Codex Desktop to start the turn. | Continue parallel work; poll `codex_status` periodically. |
| `running` | Matching turn is actively executing. | Continue parallel work; if `45s+` passes without new events, inspect `latest_update` or check Codex Desktop. |
| `waiting_approval` | Explicit approval request event observed in session log. | Notify the user to approve or reject in the Codex Desktop window. |
| `completed` | `task_complete` event observed for the bound `turn_id`. | Call `codex_result` to read `final_message`, `delivery`, and `observed`. |
| `failed` | Explicit error / `turn_failed` event observed. | Read `error_detail`, diagnose, and decide whether to retry with a new `request_id`. |
| `aborted` | Explicit cancellation, interruption, or approval denial observed. | Read `abort_reason` and report to the user. |

### Observation Health (`observation_status`)

Execution status is strictly separated from log readability:
- `observation_status: "ok"` — Session JSONL log was read and parsed normally.
- `observation_status: "degraded"` — Session log is temporarily missing or unreadable. The bridge retains and returns the last persisted `status` and `latest_update` rather than guessing success or failure.

---

## 3. Idempotency & Anti-Cross-Talk Rules

1. **Task Tag Binding**: Every `codex_dispatch` appends `[kt-task:<request_id>]` to the queued message. The bridge only binds to a `turn_id` whose `UserMessage` contains that exact tag—manual messages typed by the user in Codex Desktop will never hijack the automated task's result.
2. **Same `request_id`, Same Task**: Retrying `codex_dispatch` with the same `request_id`, `thread`, `message`, and `advisory_mode` returns the original `dispatch_id` (`idempotent_replay: true`) without invoking `codex queue` again.
3. **Same `request_id`, Different Task**: Reusing an existing `request_id` with a different `thread`, `message`, or `advisory_mode` fails immediately with an `Idempotency conflict` error. Always allocate a fresh `request_id` for a new task or rework round.
4. **Pre-Queue Directory Guardrail (`expected_cwd`)**: When `expected_cwd` (an absolute Windows drive or UNC path) is passed to `codex_dispatch`, new dispatches strictly compare the normalized path against the thread's `cwd` **before** Phase 1 placeholder creation. Explicit null, blank or non-absolute values, mismatches, and unknown thread directories are rejected without consuming `request_id` or invoking the queue CLI. Idempotent replays return the original record without re-checking `expected_cwd`.
5. **Retention Pruning**: Only `confirmed` records in terminal states (`completed`, `failed`, `aborted`) older than the retention window (default: 7 days) are eligible for cleanup. `dispatching`, `delivery_unconfirmed`, `queued`, `running`, and `waiting_approval` records are never pruned automatically.
6. **Long Waits & `resume`**: `codex_result` supports `wait_seconds` up to `300` (defaults to `0` when omitted; recommended `60–120`, e.g. `90`, for Antigravity clients whose MCP tool timeout is ~180s). Polling returns **immediately** on `waiting_approval`, `observation_status: "degraded"`, or `delivery_unconfirmed` (never setting `wait_timed_out`). Non-terminal responses include `elapsed_sec`, `last_event_age_sec`, and `latest_update`; `wait_timed_out: true` is set only when `wait_seconds > 0` expires while still `queued` or `running`. `codex_dispatch` defaults `resume` to `false`; on Microsoft Store Codex Desktop it may emit a local daemon warning—inspect the original `request_id` rather than re-dispatching.

---

## 4. Advisory Review Mode

`codex_dispatch` accepts `advisory_mode`:
- `"implement"` (default): Normal implementation task under Codex Desktop's existing sandbox/approval settings.
- `"readonly_review"`: Prepends a standardized read-only review instruction. Because `codex queue` cannot dynamically tighten an already-open desktop session's OS sandbox, responses always declare `enforcement: "advisory"`.

Optional `check_workspace_status: true` compares `git status --porcelain -uall` before dispatch and upon `codex_result`:
- `"not_checked"`: Option disabled or thread `cwd` is not a readable git repo.
- `"unchanged"`: Porcelain status entries matched before and after (does not guarantee zero edits inside already-modified files).
- `"changed"`: Porcelain status entries differed (does not prove attribution to a specific `turn_id` if other processes edited the workspace concurrently).

---

## 5. Dual-Layer Structured Delivery (`delivery` + `observed`)

`codex_result` parses `delivery` from the full raw assistant answer and returns `final_message` (default cap `12,000` chars; sets `truncated: true` when truncated, adjustable via `max_chars` up to `50,000`) alongside two independent layers:

### Layer A: `delivery` (`source: "self_reported"`, format `kt-delivery-v1`)

Parsed from the last complete top-level ```` ```kt-delivery-v1 ```` JSON block in the full final reply, before `final_message` is truncated:

```json
{
  "plan_revision": "r2",
  "changed_files": ["src/routes/health.js", "test/health.test.js"],
  "checks": [
    { "name": "unit", "cmd": "npm test", "status": "passed", "summary": "12 passed" },
    { "name": "e2e", "status": "not_run", "summary": "No local DB configured" }
  ],
  "blockers": []
}
```

- `delivery.status`: `"parsed"` | `"missing"` | `"invalid"` (missing or invalid blocks never fail the turn or discard `final_message`).
- `delivery.matched_via`: `"fence"` when matched via the standard ```` ```kt-delivery-v1 ```` block (always preferred; if broken, returns `"invalid"` without falling back), or `"json_type_fallback"` when no standard block exists and a trailing complete ```` ```json ```` block explicitly contains `"type": "kt-delivery-v1"` or `"format": "kt-delivery-v1"` (plain trailing JSON blocks without markers return `"missing"`; conflicting `type`/`format` markers return `"invalid"`).
- `delivery.missing_keys` & `delivery.unknown_keys` (present when `status: "parsed"`): `missing_keys` lists any of `["changed_files", "checks", "blockers"]` omitted from the raw JSON object (explicit `[]` counts as provided; `plan_revision` is optional); `unknown_keys` lists extra top-level keys outside `plan_revision`, `changed_files`, `checks`, `blockers`, `type`, and `format`. Both are diagnostic only and do not change `status: "parsed"`.
- `plan_revision`: optional (`string | number`).
- `changed_files`: optional array of path strings (defaults to `[]`).
- `checks`: optional array of objects; `status` must be `"passed"`, `"failed"`, or `"not_run"`. A `passed` or `failed` check needs a non-blank string in `cmd` or `name`.
- `blockers`: optional array of strings (defaults to `[]`).

### Layer B: `observed` (Log-Derived Objective Metrics)

Computed strictly from deduplicated events within the bound `turn_id`:
- `observation_status`: `"ok"` | `"degraded"`
- `commands_executed_count`: deduplicated `CommandExecution` count
- `tool_calls_count`: deduplicated tool call count
- `file_edits_observed`: `true` (explicit file edit/patch event observed) | `false` (`ok` observation with zero edits and zero commands) | `"unknown"` (commands/tools ran or observation degraded, so indirect writes cannot be ruled out)
- `workspace_status_changed`: `"not_checked"` | `"unchanged"` | `"changed"`
