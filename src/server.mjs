#!/usr/bin/env node
/**
 * KTCodexBridge MCP Server (v1.1.3, zero-dependency Node.js ESM)
 * Bridges Antigravity (Gemini) with Windows ChatGPT/Codex Desktop App.
 *
 * Dispatch channel : bundled `codex.exe queue --thread <uuid> --message <text>`
 * Observation      : local `~/.codex/session_index.jsonl` + `~/.codex/sessions/.../*.jsonl`
 * Persistence      : per-request JSON files under `~/.codex/kt-codex-bridge/dispatches/`
 *                    with safe resumable migration from v0.2.0 `kt-codex-bridge-state.json`
 *
 * Tools:
 *   1. codex_list_threads
 *   2. codex_dispatch
 *   3. codex_status
 *   4. codex_result
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import readline from "node:readline";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SERVER_NAME = "codex-desktop";
const SERVER_VERSION = "1.1.3";

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const SESSIONS_DIR = path.join(CODEX_HOME, "sessions");
const SESSION_INDEX_PATH = path.join(CODEX_HOME, "session_index.jsonl");

const STATE_DIR =
  process.env.CODEX_BRIDGE_STATE_DIR ||
  path.join(CODEX_HOME, "kt-codex-bridge", "dispatches");

const LEGACY_STATE_PATH =
  process.env.CODEX_BRIDGE_STATE_PATH ||
  path.join(CODEX_HOME, "kt-codex-bridge-state.json");

const STALL_NOTICE_SEC = 45;
const TERMINAL_STATUSES = new Set(["completed", "failed", "aborted"]);

const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const RETENTION_MS = (() => {
  if (process.env.CODEX_BRIDGE_RETENTION_MS !== undefined) {
    const v = Number(process.env.CODEX_BRIDGE_RETENTION_MS);
    if (!Number.isNaN(v) && v >= 0) return v;
  }
  if (process.env.CODEX_BRIDGE_RETENTION_DAYS !== undefined) {
    const d = Number(process.env.CODEX_BRIDGE_RETENTION_DAYS);
    if (!Number.isNaN(d) && d >= 0) return d * 24 * 60 * 60 * 1000;
  }
  return DEFAULT_RETENTION_MS;
})();

const ADVISORY_READONLY_HEADER =
  "[Advisory Readonly Review Mode] Inspect only. Do not modify files or run commands with write side effects.";

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(sleepBuf, 0, 0, ms);
}

// ---------------------------------------------------------------------------
// Per-Request Persistent Store + Safe v0.2.0 Migration + Retention Cleanup
// ---------------------------------------------------------------------------

function ensureStateDir() {
  if (!fs.existsSync(STATE_DIR)) {
    fs.mkdirSync(STATE_DIR, { recursive: true });
  }
}

function requestIdToFilename(requestId) {
  const safe = String(requestId).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  if (safe === requestId && safe !== "." && safe !== ".." && safe.length > 0) {
    return `${safe}.json`;
  }
  const hash = crypto.createHash("sha256").update(String(requestId)).digest("hex").slice(0, 12);
  return `${safe || "req"}_${hash}.json`;
}

function getRecordPath(requestId) {
  return path.join(STATE_DIR, requestIdToFilename(requestId));
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const payload = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmpPath, payload, "utf8");

  const delays = [15, 35, 70, 120, 200];
  let lastErr = null;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = err?.code;
      if (
        (code === "EBUSY" || code === "EPERM" || code === "EACCES") &&
        attempt < delays.length
      ) {
        sleepSync(delays[attempt]);
        continue;
      }
      // Last-resort copy fallback on Windows transient lock
      if (attempt === delays.length && (code === "EBUSY" || code === "EPERM" || code === "EACCES")) {
        try {
          fs.copyFileSync(tmpPath, filePath);
          try {
            fs.unlinkSync(tmpPath);
          } catch {
            // ignore
          }
          return;
        } catch (copyErr) {
          lastErr = copyErr;
        }
      }
      break;
    }
  }
  try {
    fs.unlinkSync(tmpPath);
  } catch {
    // ignore
  }
  throw lastErr;
}

/**
 * Atomic exclusive placeholder creation (O_CREAT | O_EXCL).
 * Returns true if created, false if a record for this request_id already exists.
 */
function createRecordExclusive(record) {
  ensureStateDir();
  const filePath = getRecordPath(record.request_id);
  const payload = JSON.stringify(record, null, 2);
  try {
    fs.writeFileSync(filePath, payload, { encoding: "utf8", flag: "wx" });
    return true;
  } catch (err) {
    if (err?.code === "EEXIST") {
      return false;
    }
    throw err;
  }
}

function saveRecord(record) {
  ensureStateDir();
  const filePath = getRecordPath(record.request_id);
  atomicWriteJson(filePath, record);
}

function readRecordByRequestId(requestId) {
  if (!requestId) return null;
  const filePath = getRecordPath(requestId);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function listAllRecords() {
  if (!fs.existsSync(STATE_DIR)) return [];
  const records = [];
  let entries;
  try {
    entries = fs.readdirSync(STATE_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const full = path.join(STATE_DIR, entry.name);
    try {
      const raw = fs.readFileSync(full, "utf8");
      if (!raw.trim()) continue;
      const rec = JSON.parse(raw);
      if (rec && rec.request_id) {
        records.push(rec);
      }
    } catch {
      // Ignore corrupt or transiently-written file
    }
  }
  return records;
}

function findRecordByDispatchId(dispatchId) {
  if (!dispatchId) return null;
  if (dispatchId.startsWith("pending:")) {
    const reqId = dispatchId.slice("pending:".length);
    const direct = readRecordByRequestId(reqId);
    if (direct && direct.dispatch_id === dispatchId) return direct;
  }
  const all = listAllRecords();
  return all.find((r) => r.dispatch_id === dispatchId) || null;
}

function findLatestRecordByThread(threadId) {
  if (!threadId) return null;
  const matching = listAllRecords().filter((r) => r.thread_id === threadId);
  if (matching.length === 0) return null;
  matching.sort((a, b) => (b.dispatched_at || "").localeCompare(a.dispatched_at || ""));
  return matching[0];
}

/**
 * Resumable migration from v0.2.0 single-file `kt-codex-bridge-state.json`
 * into per-request files under `STATE_DIR`.
 * Safe if interrupted mid-way: re-running skips already-migrated files and
 * only renames the legacy file once every record is safely persisted.
 */
function migrateLegacyStateIfNeeded() {
  if (!LEGACY_STATE_PATH || !fs.existsSync(LEGACY_STATE_PATH)) return;
  let parsed;
  try {
    const raw = fs.readFileSync(LEGACY_STATE_PATH, "utf8");
    if (!raw.trim()) return;
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error(`[${SERVER_NAME}] failed to read legacy state ${LEGACY_STATE_PATH}:`, err);
    return;
  }

  const legacyDispatches =
    parsed && parsed.dispatches && typeof parsed.dispatches === "object"
      ? Object.values(parsed.dispatches)
      : [];

  ensureStateDir();
  const migratedReqIds = [];

  for (const item of legacyDispatches) {
    if (!item || typeof item !== "object") continue;
    const reqId = item.request_id || item.dispatch_id;
    if (!reqId) continue;
    const targetPath = getRecordPath(reqId);
    if (!fs.existsSync(targetPath)) {
      const normalized = {
        ...item,
        request_id: reqId,
        schema_version: 2,
        migrated_from_v2_at: new Date().toISOString(),
      };
      atomicWriteJson(targetPath, normalized);
    }
    migratedReqIds.push(reqId);
  }

  // Verify every migrated record exists before retiring legacy file
  for (const reqId of migratedReqIds) {
    if (!fs.existsSync(getRecordPath(reqId))) {
      return;
    }
  }

  const migratedBackup = `${LEGACY_STATE_PATH}.migrated`;
  const finalBackup = fs.existsSync(migratedBackup)
    ? `${LEGACY_STATE_PATH}.migrated.${Date.now()}`
    : migratedBackup;
  try {
    fs.renameSync(LEGACY_STATE_PATH, finalBackup);
  } catch (err) {
    console.error(`[${SERVER_NAME}] failed to rename migrated legacy state:`, err);
  }
}

/**
 * Prune ONLY confirmed terminal records whose terminal_at exceeds RETENTION_MS.
 * Never deletes dispatching, delivery_unconfirmed, queued, running, or waiting_approval records.
 */
function pruneExpiredTerminalRecords() {
  if (!fs.existsSync(STATE_DIR) || RETENTION_MS === Infinity) return 0;
  const now = Date.now();
  let removed = 0;

  for (const rec of listAllRecords()) {
    if (rec.delivery_state !== "confirmed") continue;
    if (!TERMINAL_STATUSES.has(rec.last_known_status)) continue;
    const terminalTs = Date.parse(rec.terminal_at || rec.completed_at || "");
    if (Number.isNaN(terminalTs)) continue;
    if (now - terminalTs > RETENTION_MS) {
      try {
        fs.unlinkSync(getRecordPath(rec.request_id));
        removed += 1;
      } catch {
        // ignore transient delete errors
      }
    }
  }
  return removed;
}

function generateRequestId() {
  const rand = crypto.randomBytes(4).toString("hex");
  return `req_${Date.now().toString(36)}_${rand}`;
}

function makeTaskTag(requestId) {
  return `[kt-task:${requestId}]`;
}

// ---------------------------------------------------------------------------
// Helpers: Codex binary discovery, git workspace snapshot, session parsing
// ---------------------------------------------------------------------------

function findCodexExe() {
  if (process.env.CODEX_EXE && fs.existsSync(process.env.CODEX_EXE)) {
    return process.env.CODEX_EXE;
  }

  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const binRoot = path.join(localAppData, "OpenAI", "Codex", "bin");
    if (fs.existsSync(binRoot)) {
      const candidates = [];
      for (const entry of fs.readdirSync(binRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const exePath = path.join(binRoot, entry.name, "codex.exe");
        if (fs.existsSync(exePath)) {
          const stat = fs.statSync(exePath);
          candidates.push({ exePath, mtimeMs: stat.mtimeMs });
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (candidates.length > 0) {
        return candidates[0].exePath;
      }
    }
  }

  return "codex";
}

async function captureGitStatusSnapshot(cwd) {
  if (!cwd || !fs.existsSync(cwd)) {
    return { ok: false, reason: "Working directory unavailable" };
  }
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["status", "--porcelain", "-uall"],
      {
        cwd,
        timeout: 8000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      }
    );
    const normalized = (stdout || "").replace(/\r\n/g, "\n");
    const hash = crypto.createHash("sha256").update(normalized).digest("hex");
    return { ok: true, hash };
  } catch {
    return { ok: false, reason: "Not a git repository or git unavailable" };
  }
}

function readSessionIndex() {
  if (!fs.existsSync(SESSION_INDEX_PATH)) return [];
  const raw = fs.readFileSync(SESSION_INDEX_PATH, "utf8");
  const byId = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && obj.id) {
        byId.set(obj.id, {
          id: obj.id,
          thread_name: obj.thread_name || "",
          updated_at: obj.updated_at || "",
        });
      }
    } catch {
      // Ignore malformed/partial trailing line
    }
  }
  return Array.from(byId.values()).sort((a, b) =>
    (b.updated_at || "").localeCompare(a.updated_at || "")
  );
}

function buildSessionFileIndex(threadIds) {
  const index = new Map(); // threadId -> { full, mtimeMs }
  if (threadIds.size === 0 || !fs.existsSync(SESSIONS_DIR)) return index;

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const match = entry.name.match(/-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})\.jsonl$/i);
        const tid = match?.[1].toLowerCase();
        if (!threadIds.has(tid)) continue;
        try {
          const stat = fs.statSync(full);
          const prev = index.get(tid);
          if (!prev || stat.mtimeMs > prev.mtimeMs) {
            index.set(tid, { full, mtimeMs: stat.mtimeMs });
          }
        } catch {
          // ignore
        }
      }
    }
  }

  walk(SESSIONS_DIR);
  return index;
}

function findSessionFile(threadId) {
  if (!threadId) return null;
  const id = threadId.toLowerCase();
  return buildSessionFileIndex(new Set([id])).get(id)?.full ?? null;
}

function readSessionCwd(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(65536);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const lines = buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
    for (let i = 0; i < Math.min(lines.length, 10); i++) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (obj?.payload?.cwd) return obj.payload.cwd;
      } catch {
        // Line may be truncated by buffer boundary
      }
    }
    return null;
  } catch {
    return null;
  }
}

function resolveThread(threadQuery) {
  if (!threadQuery || typeof threadQuery !== "string") {
    throw new Error("`thread` must be a non-empty thread UUID or exact thread name.");
  }
  const q = threadQuery.trim();
  const threads = readSessionIndex();

  const byId = threads.find((t) => t.id === q);
  if (byId) return byId;

  const byName = threads.filter((t) => t.thread_name === q);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    const list = byName
      .map((t) => `${t.id} (updated_at: ${t.updated_at})`)
      .join(", ");
    throw new Error(
      `Multiple threads share the name "${q}". Please pass the exact UUID instead: ${list}`
    );
  }

  if (/^[0-9a-f-]{32,36}$/i.test(q) && findSessionFile(q)) {
    return { id: q, thread_name: "", updated_at: "" };
  }

  throw new Error(
    `Thread "${q}" not found in ${SESSION_INDEX_PATH}. Call codex_list_threads to see available threads.`
  );
}

function countLines(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return 0;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw) return 0;
    const lines = raw.split(/\r?\n/);
    return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
  } catch {
    return 0;
  }
}

function extractTextFromItemContent(content) {
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (typeof part?.text === "string" && part.text.length > 0) {
      parts.push(part.text);
    }
  }
  return parts.join("\n").trim();
}

function formatCommandText(rawCmd) {
  if (Array.isArray(rawCmd)) {
    const cmdIdx = rawCmd.findIndex((x) => /^-c(ommand)?$/i.test(String(x)));
    const text =
      cmdIdx >= 0 && rawCmd[cmdIdx + 1] ? String(rawCmd[cmdIdx + 1]) : rawCmd.join(" ");
    return text.replace(/\s+/g, " ").trim().slice(0, 200);
  }
  if (rawCmd) {
    return String(rawCmd).replace(/\s+/g, " ").trim().slice(0, 200);
  }
  return "";
}

const FILE_EDIT_ITEM_TYPES = new Set([
  "FileChange",
  "FileEdit",
  "ApplyPatch",
  "PatchApplication",
]);
const FILE_EDIT_TOOL_NAMES = new Set([
  "apply_patch",
  "edit_file",
  "write_file",
  "create_file",
  "str_replace",
]);

function parseSessionTurns(filePath) {
  if (!filePath) {
    return {
      ok: false,
      error: "Session log file not found for this thread.",
      totalLines: 0,
      cwd: null,
      turns: [],
      turnMap: new Map(),
    };
  }

  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return {
      ok: false,
      error: `Failed to read session log: ${err instanceof Error ? err.message : String(err)}`,
      totalLines: 0,
      cwd: null,
      turns: [],
      turnMap: new Map(),
    };
  }

  const lines = raw.split(/\r?\n/);
  let totalLines = lines.length;
  if (lines[lines.length - 1] === "") totalLines -= 1;

  let cwd = null;
  const turnOrder = [];
  const turnMap = new Map();

  function ensureTurn(turnId, lineIndex, timestamp) {
    if (!turnMap.has(turnId)) {
      const t = {
        turn_id: turnId,
        first_line: lineIndex,
        last_line: lineIndex,
        started_at: timestamp || null,
        last_event_at: timestamp || null,
        completed_at: null,
        duration_ms: null,
        status: "running",
        approval_detail: null,
        error_detail: null,
        abort_reason: null,
        user_message: "",
        commentary_steps: [],
        commands_run: [],
        seen_commentary_keys: new Set(),
        seen_command_keys: new Set(),
        seen_tool_keys: new Set(),
        explicit_file_edit_seen: false,
        final_answer: "",
      };
      turnMap.set(turnId, t);
      turnOrder.push(t);
    }
    const turn = turnMap.get(turnId);
    turn.last_line = lineIndex;
    if (timestamp) turn.last_event_at = timestamp;
    return turn;
  }

  for (let i = 0; i < totalLines; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (obj.type === "session_meta" && obj.payload?.cwd) {
      cwd = obj.payload.cwd;
      continue;
    }

    const ts = obj.timestamp || null;
    const ordinal = obj.ordinal !== undefined ? String(obj.ordinal) : null;

    if (obj.type === "event_msg" && obj.payload) {
      const p = obj.payload;
      const pType = String(p.type || "");
      const turnId = p.turn_id || p.root_turn_id;

      if (pType === "item_completed" && turnId && p.item) {
        const turn = ensureTurn(turnId, i, ts);
        if (turn.status === "waiting_approval") {
          turn.status = "running";
          turn.approval_detail = null;
        }
        const item = p.item;
        const itemKey = item.id ? `id:${item.id}` : ordinal ? `ord:${ordinal}` : `line:${i}`;

        if (item.type === "UserMessage") {
          const text = extractTextFromItemContent(item.content);
          if (text) turn.user_message = text;
        } else if (item.type === "AgentMessage") {
          const text = extractTextFromItemContent(item.content);
          if (item.phase === "final_answer") {
            if (text) turn.final_answer = text;
          } else if (text && !turn.seen_commentary_keys.has(itemKey)) {
            turn.seen_commentary_keys.add(itemKey);
            turn.commentary_steps.push(text);
          }
        } else if (item.type === "CommandExecution") {
          const cmdText = formatCommandText(item.command || item.cmd || item.parsed_cmd);
          const cmdKey = item.id
            ? `cmd:${item.id}`
            : ordinal
              ? `cmd_ord:${ordinal}`
              : `cmd:${ts || i}:${cmdText}`;
          if (!turn.seen_command_keys.has(cmdKey)) {
            turn.seen_command_keys.add(cmdKey);
            turn.seen_tool_keys.add(cmdKey);
            if (cmdText) turn.commands_run.push(cmdText);
          }
        } else if (item.type) {
          turn.seen_tool_keys.add(itemKey);
          if (FILE_EDIT_ITEM_TYPES.has(item.type)) {
            turn.explicit_file_edit_seen = true;
          }
        }
      } else if (pType === "task_complete" && turnId) {
        const turn = ensureTurn(turnId, i, ts);
        turn.status = "completed";
        turn.approval_detail = null;
        if (typeof p.last_agent_message === "string" && p.last_agent_message.trim()) {
          turn.final_answer = p.last_agent_message;
        }
        if (typeof p.duration_ms === "number") {
          turn.duration_ms = p.duration_ms;
        }
        if (p.completed_at) {
          turn.completed_at =
            typeof p.completed_at === "number"
              ? new Date(p.completed_at * 1000).toISOString()
              : String(p.completed_at);
        } else {
          turn.completed_at = ts;
        }
      } else if (
        turnId &&
        (pType === "exec_approval_request" ||
          pType === "apply_patch_approval_request" ||
          pType === "approval_requested" ||
          pType === "request_approval" ||
          (pType.includes("approval") && pType.includes("request")))
      ) {
        const turn = ensureTurn(turnId, i, ts);
        if (turn.status === "running" || turn.status === "waiting_approval") {
          turn.status = "waiting_approval";
          const detail = p.reason || p.command || p.message || pType;
          turn.approval_detail = Array.isArray(detail) ? detail.join(" ") : String(detail);
        }
      } else if (
        turnId &&
        (pType === "approval_resolved" ||
          pType === "approval_granted" ||
          pType === "approval_response")
      ) {
        const turn = ensureTurn(turnId, i, ts);
        if (turn.status === "waiting_approval") {
          turn.status = "running";
          turn.approval_detail = null;
        }
      } else if (
        turnId &&
        (pType === "approval_rejected" ||
          pType === "approval_denied" ||
          pType === "exec_approval_denied" ||
          pType === "apply_patch_approval_denied")
      ) {
        const turn = ensureTurn(turnId, i, ts);
        turn.status = "aborted";
        turn.approval_detail = null;
        turn.abort_reason = String(p.reason || p.message || "Approval denied");
      } else if (
        turnId &&
        (pType === "turn_aborted" ||
          pType === "task_aborted" ||
          pType === "turn_cancelled" ||
          pType === "interrupted")
      ) {
        const turn = ensureTurn(turnId, i, ts);
        turn.status = "aborted";
        turn.approval_detail = null;
        turn.abort_reason = String(p.reason || p.message || pType);
      } else if (
        turnId &&
        (pType === "error" ||
          pType === "turn_failed" ||
          pType === "task_failed" ||
          pType === "stream_error")
      ) {
        const turn = ensureTurn(turnId, i, ts);
        turn.status = "failed";
        turn.approval_detail = null;
        turn.error_detail = String(p.message || p.error || p.reason || pType);
      }
    } else if (obj.type === "response_item" && obj.payload) {
      const p = obj.payload;
      const turnId = p.internal_chat_message_metadata_passthrough?.turn_id;
      if (!turnId) continue;
      const turn = ensureTurn(turnId, i, ts);
      if (p.type === "message" && p.role === "user") {
        const text = extractTextFromItemContent(p.content);
        if (text && !turn.user_message) {
          turn.user_message = text;
        }
      } else if (p.type === "custom_tool_call") {
        const callKey = p.call_id
          ? `call:${p.call_id}`
          : p.id
            ? `id:${p.id}`
            : ordinal
              ? `ord:${ordinal}`
              : `line:${i}`;
        turn.seen_tool_keys.add(callKey);
        if (p.name && FILE_EDIT_TOOL_NAMES.has(String(p.name).toLowerCase())) {
          turn.explicit_file_edit_seen = true;
        }
      } else if (p.type === "message" && p.role === "assistant" && p.phase === "final_answer") {
        const text = extractTextFromItemContent(p.content);
        if (text && !turn.final_answer) {
          turn.final_answer = text;
        }
      }
    }
  }

  return { ok: true, error: null, totalLines, cwd, turns: turnOrder, turnMap };
}

// ---------------------------------------------------------------------------
// Structured Delivery Parser (`kt-delivery-v1`) & Observed Summary Builder
// ---------------------------------------------------------------------------

const VALID_CHECK_STATUSES = new Set(["passed", "failed", "not_run"]);
const DELIVERY_EXPECTED_KEYS = ["changed_files", "checks", "blockers"];
const DELIVERY_KNOWN_KEYS = new Set([
  "plan_revision",
  "changed_files",
  "checks",
  "blockers",
  "type",
  "format",
]);

function validateDeliveryObject(rawObj, matchedVia) {
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
    return {
      status: "invalid",
      source: "self_reported",
      format: "kt-delivery-v1",
      matched_via: matchedVia,
      error: "kt-delivery-v1 block must be a JSON object.",
    };
  }

  let planRevision;
  if (rawObj.plan_revision !== undefined && rawObj.plan_revision !== null) {
    if (typeof rawObj.plan_revision !== "string" && typeof rawObj.plan_revision !== "number") {
      return {
        status: "invalid",
        source: "self_reported",
        format: "kt-delivery-v1",
        matched_via: matchedVia,
        error: "`plan_revision` must be a string or number when provided.",
      };
    }
    planRevision = rawObj.plan_revision;
  }

  const changedFiles = rawObj.changed_files === undefined ? [] : rawObj.changed_files;
  if (!Array.isArray(changedFiles) || !changedFiles.every((f) => typeof f === "string")) {
    return {
      status: "invalid",
      source: "self_reported",
      format: "kt-delivery-v1",
      matched_via: matchedVia,
      error: "`changed_files` must be an array of file path strings.",
    };
  }

  const rawChecks = rawObj.checks === undefined ? [] : rawObj.checks;
  if (!Array.isArray(rawChecks)) {
    return {
      status: "invalid",
      source: "self_reported",
      format: "kt-delivery-v1",
      matched_via: matchedVia,
      error: "`checks` must be an array.",
    };
  }
  const checks = [];
  for (let i = 0; i < rawChecks.length; i++) {
    const c = rawChecks[i];
    if (!c || typeof c !== "object" || Array.isArray(c)) {
      return {
        status: "invalid",
        source: "self_reported",
        format: "kt-delivery-v1",
        matched_via: matchedVia,
        error: `checks[${i}] must be an object.`,
      };
    }
    if (!VALID_CHECK_STATUSES.has(c.status)) {
      return {
        status: "invalid",
        source: "self_reported",
        format: "kt-delivery-v1",
        matched_via: matchedVia,
        error: `checks[${i}].status must be one of "passed", "failed", or "not_run".`,
      };
    }
    if (c.cmd !== undefined && typeof c.cmd !== "string") {
      return {
        status: "invalid",
        source: "self_reported",
        format: "kt-delivery-v1",
        matched_via: matchedVia,
        error: `checks[${i}].cmd must be a string when provided.`,
      };
    }
    const name = typeof c.name === "string" ? c.name.trim() : "";
    const cmd = c.cmd?.trim();
    if (c.status !== "not_run" && !cmd && !name) {
      return {
        status: "invalid",
        source: "self_reported",
        format: "kt-delivery-v1",
        matched_via: matchedVia,
        error: `checks[${i}] with status "${c.status}" must include \`cmd\` or \`name\`.`,
      };
    }
    const normalizedCheck = { status: c.status };
    if (name) normalizedCheck.name = name;
    if (cmd) normalizedCheck.cmd = cmd;
    if (typeof c.summary === "string" && c.summary.trim()) normalizedCheck.summary = c.summary.trim();
    checks.push(normalizedCheck);
  }

  const blockers = rawObj.blockers === undefined ? [] : rawObj.blockers;
  if (!Array.isArray(blockers) || !blockers.every((b) => typeof b === "string")) {
    return {
      status: "invalid",
      source: "self_reported",
      format: "kt-delivery-v1",
      matched_via: matchedVia,
      error: "`blockers` must be an array of strings.",
    };
  }

  const data = {
    ...(planRevision !== undefined ? { plan_revision: planRevision } : {}),
    changed_files: changedFiles,
    checks,
    blockers,
  };

  const missingKeys = DELIVERY_EXPECTED_KEYS.filter(
    (k) => !Object.prototype.hasOwnProperty.call(rawObj, k) || rawObj[k] === undefined
  );
  const unknownKeys = Object.keys(rawObj).filter((k) => !DELIVERY_KNOWN_KEYS.has(k));

  return {
    status: "parsed",
    source: "self_reported",
    format: "kt-delivery-v1",
    matched_via: matchedVia,
    missing_keys: missingKeys,
    unknown_keys: unknownKeys,
    data,
  };
}

function extractFencedBlocks(text) {
  const blocks = [];
  const lines = text.split(/\r?\n/);
  let fence = null;

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!match) continue;
    const [, marker, suffix] = match;
    if (fence) {
      if (marker[0] === fence.marker[0] && marker.length >= fence.marker.length && !suffix.trim()) {
        // Tilde fences provide Markdown context but are not delivery blocks.
        if (fence.marker[0] === "`") {
          blocks.push({
            lang: fence.lang,
            content: lines.slice(fence.start + 1, i).join("\n"),
            endLine: i,
          });
        }
        fence = null;
      }
    } else if (marker[0] !== "`" || !suffix.includes("`")) {
      fence = { marker, lang: suffix.trim().toLowerCase(), start: i };
    }
  }

  return { blocks, lines };
}

function parseDeliveryBlock(finalMessage) {
  if (!finalMessage || typeof finalMessage !== "string") {
    return {
      status: "missing",
      source: "self_reported",
      format: "kt-delivery-v1",
    };
  }

  const { blocks, lines } = extractFencedBlocks(finalMessage);

  // 1. Standard fenced ```kt-delivery-v1 block always takes precedence (take last complete block)
  let lastFence = null;
  for (const b of blocks) {
    if (b.lang === "kt-delivery-v1") {
      lastFence = b;
    }
  }

  if (lastFence) {
    let rawObj;
    try {
      rawObj = JSON.parse(lastFence.content.trim());
    } catch (err) {
      return {
        status: "invalid",
        source: "self_reported",
        format: "kt-delivery-v1",
        matched_via: "fence",
        error: `Invalid JSON in kt-delivery-v1 block: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return validateDeliveryObject(rawObj, "fence");
  }

  // 2. Narrow fallback: ONLY inspect the last complete block if it is ```json at the very end (trailing whitespace only)
  if (blocks.length === 0) {
    return {
      status: "missing",
      source: "self_reported",
      format: "kt-delivery-v1",
    };
  }

  const lastBlock = blocks[blocks.length - 1];
  if (lastBlock.lang !== "json") {
    return {
      status: "missing",
      source: "self_reported",
      format: "kt-delivery-v1",
    };
  }

  const trailingText = lines.slice(lastBlock.endLine + 1).join("\n");
  if (trailingText.trim() !== "") {
    return {
      status: "missing",
      source: "self_reported",
      format: "kt-delivery-v1",
    };
  }

  let fallbackObj;
  try {
    fallbackObj = JSON.parse(lastBlock.content.trim());
  } catch {
    return {
      status: "missing",
      source: "self_reported",
      format: "kt-delivery-v1",
    };
  }

  if (!fallbackObj || typeof fallbackObj !== "object" || Array.isArray(fallbackObj)) {
    return {
      status: "missing",
      source: "self_reported",
      format: "kt-delivery-v1",
    };
  }

  const typeExact = fallbackObj.type === "kt-delivery-v1";
  const formatExact = fallbackObj.format === "kt-delivery-v1";
  if (!typeExact && !formatExact) {
    return {
      status: "missing",
      source: "self_reported",
      format: "kt-delivery-v1",
    };
  }

  if (
    (typeExact && fallbackObj.format !== undefined && !formatExact) ||
    (formatExact && fallbackObj.type !== undefined && !typeExact)
  ) {
    return {
      status: "invalid",
      source: "self_reported",
      format: "kt-delivery-v1",
      matched_via: "json_type_fallback",
      error: "Conflicting `type` and `format` markers in trailing json block.",
    };
  }

  return validateDeliveryObject(fallbackObj, "json_type_fallback");
}

function buildObservedSummary(parsed, targetTurn, workspaceStatusChanged) {
  const observationStatus = parsed.ok ? "ok" : "degraded";
  if (!parsed.ok || !targetTurn) {
    return {
      observation_status: observationStatus,
      commands_executed_count: 0,
      tool_calls_count: 0,
      file_edits_observed: "unknown",
      workspace_status_changed: workspaceStatusChanged,
    };
  }

  const commandsCount = targetTurn.seen_command_keys.size;
  const toolCallsCount = targetTurn.seen_tool_keys.size;

  let fileEditsObserved;
  if (targetTurn.explicit_file_edit_seen) {
    fileEditsObserved = true;
  } else if (commandsCount > 0 || toolCallsCount > 0) {
    // Commands or custom tool calls may have indirect write side effects not separately logged
    fileEditsObserved = "unknown";
  } else {
    fileEditsObserved = false;
  }

  return {
    observation_status: observationStatus,
    commands_executed_count: commandsCount,
    tool_calls_count: toolCallsCount,
    file_edits_observed: fileEditsObserved,
    workspace_status_changed: workspaceStatusChanged,
  };
}

// ---------------------------------------------------------------------------
// Matching & Target Resolution
// ---------------------------------------------------------------------------

function findMatchingTurnForDispatch(parsed, record) {
  if (!parsed.ok) return null;

  if (record.turn_id && parsed.turnMap.has(record.turn_id)) {
    return parsed.turnMap.get(record.turn_id);
  }

  const baseline = Number(record.baseline_line) || 0;
  const candidates = parsed.turns.filter((t) => t.first_line >= baseline);
  if (candidates.length === 0) return null;

  if (record.task_tag) {
    const tagged = candidates.find(
      (t) => typeof t.user_message === "string" && t.user_message.includes(record.task_tag)
    );
    return tagged || null;
  }

  if (record.message) {
    const exact = candidates.find(
      (t) => t.user_message.trim() === record.message.trim()
    );
    return exact || null;
  }

  return null;
}

function secondsSince(isoTimestamp) {
  if (!isoTimestamp) return null;
  const ms = Date.parse(isoTimestamp);
  if (Number.isNaN(ms)) return null;
  return Math.max(0, Math.round((Date.now() - ms) / 1000));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function summarizeTurnProgress(turn) {
  if (!turn) return "";
  if (turn.status === "completed") {
    return "Turn completed. Call codex_result to read the final response.";
  }
  if (turn.status === "waiting_approval") {
    return `Waiting for Codex Desktop approval: ${turn.approval_detail || "approval required"}`;
  }
  if (turn.status === "failed") {
    return `Turn failed: ${turn.error_detail || "unknown error"}`;
  }
  if (turn.status === "aborted") {
    return `Turn aborted: ${turn.abort_reason || "aborted"}`;
  }
  if (turn.commentary_steps.length > 0) {
    return turn.commentary_steps[turn.commentary_steps.length - 1];
  }
  if (turn.commands_run.length > 0) {
    return `Running: ${turn.commands_run[turn.commands_run.length - 1]}`;
  }
  return "Turn started; waiting for agent output.";
}

function resolveTarget({ thread, dispatch_id, request_id, turn_id }) {
  migrateLegacyStateIfNeeded();

  let record = null;
  let recordDirty = false;

  if (request_id) {
    record = readRecordByRequestId(request_id);
  }
  if (!record && dispatch_id) {
    record = findRecordByDispatchId(dispatch_id);
  }

  if ((dispatch_id || request_id) && !record && !thread) {
    throw new Error(
      `No persisted dispatch found for ${
        dispatch_id ? `dispatch_id="${dispatch_id}"` : `request_id="${request_id}"`
      }. Pass \`thread\` to inspect the latest turn directly.`
    );
  }

  let resolvedThread;
  if (record) {
    resolvedThread = {
      id: record.thread_id,
      thread_name: record.thread_name || "",
    };
  } else if (thread) {
    resolvedThread = resolveThread(thread);
    if (!turn_id) {
      record = findLatestRecordByThread(resolvedThread.id);
    }
  } else {
    throw new Error("Provide at least one of `dispatch_id`, `request_id`, or `thread`.");
  }

  const sessionFile = findSessionFile(resolvedThread.id);
  const parsed = parseSessionTurns(sessionFile);

  let targetTurn = null;
  if (parsed.ok) {
    if (turn_id) {
      targetTurn = parsed.turnMap.get(turn_id) || null;
    } else if (record) {
      targetTurn = findMatchingTurnForDispatch(parsed, record);
      if (targetTurn) {
        if (record.turn_id !== targetTurn.turn_id) {
          record.turn_id = targetTurn.turn_id;
          recordDirty = true;
        }
        if (record.delivery_state !== "confirmed") {
          record.delivery_state = "confirmed";
          recordDirty = true;
        }
        if (record.last_known_status !== targetTurn.status) {
          record.last_known_status = targetTurn.status;
          recordDirty = true;
        }
        if (TERMINAL_STATUSES.has(targetTurn.status) && !record.terminal_at) {
          record.terminal_at = targetTurn.completed_at || targetTurn.last_event_at || new Date().toISOString();
          recordDirty = true;
        }
        const summary = summarizeTurnProgress(targetTurn);
        if (record.last_known_update !== summary) {
          record.last_known_update = summary;
          recordDirty = true;
        }
        if (targetTurn.last_event_at && record.last_event_at !== targetTurn.last_event_at) {
          record.last_event_at = targetTurn.last_event_at;
          recordDirty = true;
        }
      }
    } else if (parsed.turns.length > 0) {
      targetTurn = parsed.turns[parsed.turns.length - 1];
    }
  }

  if (record && recordDirty) {
    saveRecord(record);
  }

  return { resolvedThread, record, sessionFile, parsed, targetTurn };
}

// ---------------------------------------------------------------------------
// Tool Implementations
// ---------------------------------------------------------------------------

async function toolListThreads(args = {}) {
  migrateLegacyStateIfNeeded();

  const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
  const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
  const requireSessionFile = Boolean(args.require_session_file);

  let threads = readSessionIndex();
  if (query) {
    threads = threads.filter(
      (t) =>
        t.thread_name.toLowerCase().includes(query) ||
        t.id.toLowerCase().includes(query)
    );
  }

  // Only stat logs for candidate threads. Filtering needs all candidates to report total_matched.
  const candidates = requireSessionFile ? threads : threads.slice(0, limit);
  const fileIndex = buildSessionFileIndex(new Set(candidates.map((t) => t.id.toLowerCase())));
  const matched = requireSessionFile
    ? candidates.filter((t) => fileIndex.has(t.id.toLowerCase()))
    : candidates;

  const sliced = matched.slice(0, limit).map((t) => {
    const file = fileIndex.get(t.id.toLowerCase())?.full;
    return {
      thread_id: t.id,
      thread_name: t.thread_name,
      updated_at: t.updated_at,
      cwd: file ? readSessionCwd(file) : null,
      has_session_file: Boolean(file),
    };
  });

  const filteredOutWithoutSessionFile = requireSessionFile
    ? threads.length - matched.length
    : 0;

  let hint;
  if (sliced.length === 0) {
    if (requireSessionFile && filteredOutWithoutSessionFile > 0) {
      hint =
        "Matching thread(s) exist in the local session index, but no local rollout log file was found (not yet created, cleaned up, or inaccessible). Open the thread or send a message in Codex Desktop and retry.";
    } else {
      hint =
        "This list only reads the local Codex session index (excluding cloud/web ChatGPT conversations). Check the thread name or use a local thread / exported markdown file.";
    }
  }

  return {
    scope: "local_session_index",
    total_matched: requireSessionFile ? matched.length : threads.length,
    returned: sliced.length,
    filtered_out_without_session_file: filteredOutWithoutSessionFile,
    ...(hint ? { hint } : {}),
    codex_exe: findCodexExe(),
    threads: sliced,
  };
}

async function handleExistingRequestId(existing) {
  if (existing.delivery_state === "confirmed") {
    const sessionFile = findSessionFile(existing.thread_id);
    const parsed = parseSessionTurns(sessionFile);
    const turn = findMatchingTurnForDispatch(parsed, existing);
    if (turn) {
      existing.turn_id = turn.turn_id;
      existing.last_known_status = turn.status;
      if (TERMINAL_STATUSES.has(turn.status) && !existing.terminal_at) {
        existing.terminal_at = turn.completed_at || turn.last_event_at || new Date().toISOString();
      }
      saveRecord(existing);
    }
    return {
      ok: true,
      idempotent_replay: true,
      dispatch_id: existing.dispatch_id,
      request_id: existing.request_id,
      thread_id: existing.thread_id,
      thread_name: existing.thread_name,
      advisory_mode: existing.advisory_mode || "implement",
      enforcement: "advisory",
      status: existing.last_known_status || "queued",
      ...(existing.turn_id ? { turn_id: existing.turn_id } : {}),
      dispatched_at: existing.dispatched_at,
    };
  }

  // Previous attempt crashed/timed out before confirmation: check logs first
  const sessionFile = findSessionFile(existing.thread_id);
  const parsed = parseSessionTurns(sessionFile);
  const foundTurn = findMatchingTurnForDispatch(parsed, existing);
  if (foundTurn) {
    existing.delivery_state = "confirmed";
    existing.turn_id = foundTurn.turn_id;
    existing.last_known_status = foundTurn.status;
    if (TERMINAL_STATUSES.has(foundTurn.status) && !existing.terminal_at) {
      existing.terminal_at = foundTurn.completed_at || foundTurn.last_event_at || new Date().toISOString();
    }
    saveRecord(existing);
    return {
      ok: true,
      idempotent_replay: true,
      recovered: true,
      dispatch_id: existing.dispatch_id,
      request_id: existing.request_id,
      thread_id: existing.thread_id,
      thread_name: existing.thread_name,
      advisory_mode: existing.advisory_mode || "implement",
      enforcement: "advisory",
      turn_id: foundTurn.turn_id,
      status: foundTurn.status,
      dispatched_at: existing.dispatched_at,
    };
  }

  existing.delivery_state = "unconfirmed";
  existing.last_known_status = "delivery_unconfirmed";
  saveRecord(existing);
  return {
    ok: false,
    idempotent_replay: true,
    dispatch_id: existing.dispatch_id,
    request_id: existing.request_id,
    thread_id: existing.thread_id,
    thread_name: existing.thread_name,
    advisory_mode: existing.advisory_mode || "implement",
    enforcement: "advisory",
    status: "delivery_unconfirmed",
    dispatched_at: existing.dispatched_at,
    note:
      "Previous dispatch with this request_id did not complete confirmation and no matching turn was found in session logs yet. Not auto-resending to avoid duplicate execution; inspect Codex Desktop or use a new request_id to force a fresh dispatch.",
  };
}

function assertIdempotentMatch(existing, threadInput, message, advisoryMode) {
  let incomingThreadId = null;
  try {
    incomingThreadId = resolveThread(threadInput).id;
  } catch {
    incomingThreadId = String(threadInput || "").trim();
  }

  const sameThread =
    incomingThreadId.toLowerCase() === String(existing.thread_id || "").toLowerCase() ||
    (existing.thread_name && String(threadInput || "").trim() === existing.thread_name);
  const sameMessage = String(message || "").trim() === String(existing.message || "").trim();
  const sameMode = (advisoryMode || "implement") === (existing.advisory_mode || "implement");

  if (!sameThread || !sameMessage || !sameMode) {
    const diffs = [];
    if (!sameThread) diffs.push("thread");
    if (!sameMessage) diffs.push("message");
    if (!sameMode) diffs.push("advisory_mode");
    throw new Error(
      `Idempotency conflict for request_id "${existing.request_id}": existing dispatch differs in ${diffs.join(", ")} (existing thread=${existing.thread_id}, mode=${existing.advisory_mode || "implement"}). Use a new request_id for a different task.`
    );
  }
}

function normalizeWindowsAbsolutePath(inputPath) {
  if (typeof inputPath !== "string" || !inputPath.trim()) {
    throw new Error("`expected_cwd` must be a non-empty absolute path string.");
  }
  const trimmed = inputPath.trim();
  const isDriveAbs = /^[a-zA-Z]:[\\/]/.test(trimmed);
  const isUncAbs = /^(\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(trimmed);
  if (!isDriveAbs && !isUncAbs) {
    throw new Error(
      `\`expected_cwd\` must be an absolute Windows path (drive or UNC), got "${trimmed}".`
    );
  }
  let norm = path.win32.normalize(trimmed);
  const root = path.win32.parse(norm).root;
  if (norm.length > root.length) {
    norm = norm.replace(/[\\]+$/, "");
  } else if (isUncAbs && !norm.endsWith("\\")) {
    norm = norm + "\\";
  }
  return norm.toLowerCase();
}

async function toolDispatch(args = {}) {
  migrateLegacyStateIfNeeded();
  pruneExpiredTerminalRecords();

  const {
    thread,
    message,
    resume = false,
    advisory_mode = "implement",
    check_workspace_status = false,
    expected_cwd,
  } = args;

  if (!thread || typeof thread !== "string") {
    throw new Error("`thread` (thread UUID preferred, or exact thread name) is required.");
  }
  if (!message || typeof message !== "string" || !message.trim()) {
    throw new Error("`message` must be a non-empty string.");
  }
  if (advisory_mode !== "implement" && advisory_mode !== "readonly_review") {
    throw new Error('`advisory_mode` must be "implement" or "readonly_review".');
  }

  const requestId =
    typeof args.request_id === "string" && args.request_id.trim()
      ? args.request_id.trim()
      : generateRequestId();

  // Fast idempotency check first (replays return existing record without re-checking expected_cwd)
  const existingBefore = readRecordByRequestId(requestId);
  if (existingBefore) {
    assertIdempotentMatch(existingBefore, thread, message, advisory_mode);
    return handleExistingRequestId(existingBefore);
  }

  const codexExe = findCodexExe();
  if (/\.(cmd|bat)$/i.test(codexExe)) {
    throw new Error(
      `Refusing to execute Windows batch wrapper "${codexExe}" because it requires shell expansion. Point CODEX_EXE to native codex.exe (or a .mjs/.js script for tests).`
    );
  }

  const resolved = resolveThread(thread);
  const sessionFile = findSessionFile(resolved.id);
  const baselineLine = countLines(sessionFile);
  const cwd = readSessionCwd(sessionFile);

  // Pre-queue directory guardrail (runs before Phase 1 placeholder so rejected calls do not pollute request_id)
  // Only omitted `expected_cwd` skips validation; explicit empty string, whitespace, or null must be rejected.
  if (Object.prototype.hasOwnProperty.call(args, "expected_cwd") && expected_cwd !== undefined) {
    const expectedNorm = normalizeWindowsAbsolutePath(expected_cwd);
    if (!cwd) {
      throw new Error(
        `Cannot verify expected_cwd ("${expected_cwd}") for thread ${resolved.id}: thread cwd is null or session log is unavailable.`
      );
    }
    const actualNorm = normalizeWindowsAbsolutePath(cwd);
    if (expectedNorm !== actualNorm) {
      throw new Error(
        `CWD mismatch for thread ${resolved.id}: expected "${expected_cwd}", but thread cwd is "${cwd}". Open or bind a Codex Desktop thread rooted at the target directory.`
      );
    }
  }

  const taskTag = makeTaskTag(requestId);

  let workspaceSnapshotBefore = null;
  if (check_workspace_status) {
    const snap = await captureGitStatusSnapshot(cwd);
    if (snap.ok) {
      workspaceSnapshotBefore = snap.hash;
    }
  }

  const bodyWithAdvisory =
    advisory_mode === "readonly_review"
      ? `${ADVISORY_READONLY_HEADER}\n\n${message.trimEnd()}`
      : message.trimEnd();
  const taggedMessage = bodyWithAdvisory.includes(taskTag)
    ? bodyWithAdvisory
    : `${bodyWithAdvisory}\n\n${taskTag}`;

  // Phase 1: atomic exclusive placeholder creation (prevents concurrent duplicate dispatch)
  const pendingId = `pending:${requestId}`;
  const nowIso = new Date().toISOString();
  const pendingRecord = {
    schema_version: 2,
    dispatch_id: pendingId,
    request_id: requestId,
    thread_id: resolved.id,
    thread_name: resolved.thread_name,
    advisory_mode,
    enforcement: "advisory",
    check_workspace_status: Boolean(check_workspace_status),
    workspace_snapshot_before: workspaceSnapshotBefore,
    task_tag: taskTag,
    message,
    baseline_line: baselineLine,
    dispatched_at: nowIso,
    delivery_state: "dispatching",
    last_known_status: "dispatching",
    last_known_update: "Dispatching message to Codex Desktop queue.",
    last_event_at: nowIso,
    turn_id: null,
    terminal_at: null,
  };

  const created = createRecordExclusive(pendingRecord);
  if (!created) {
    // Lost race to another concurrent process with the same request_id
    const raced = readRecordByRequestId(requestId);
    if (raced) {
      assertIdempotentMatch(raced, thread, message, advisory_mode);
      return handleExistingRequestId(raced);
    }
  }

  const cliArgs = ["queue", "--thread", resolved.id, "--message", taggedMessage];
  if (resume) {
    cliArgs.push("--resume");
  }

  const isJsScript = /\.(mjs|cjs|js)$/i.test(codexExe);
  const execBin = isJsScript ? process.execPath : codexExe;
  const execArgs = isJsScript ? [codexExe, ...cliArgs] : cliArgs;

  let stdout = "";
  let stderr = "";
  try {
    const res = await execFileAsync(execBin, execArgs, {
      timeout: 30000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      shell: false,
    });
    stdout = res.stdout || "";
    stderr = res.stderr || "";
  } catch (err) {
    const rec = readRecordByRequestId(requestId) || pendingRecord;
    const parsedAfter = parseSessionTurns(findSessionFile(resolved.id));
    const landedTurn = findMatchingTurnForDispatch(parsedAfter, rec);
    if (landedTurn) {
      rec.delivery_state = "confirmed";
      rec.turn_id = landedTurn.turn_id;
      rec.last_known_status = landedTurn.status;
      if (TERMINAL_STATUSES.has(landedTurn.status) && !rec.terminal_at) {
        rec.terminal_at = landedTurn.completed_at || landedTurn.last_event_at || new Date().toISOString();
      }
      saveRecord(rec);
      return {
        ok: true,
        recovered: true,
        dispatch_id: rec.dispatch_id,
        request_id: requestId,
        thread_id: resolved.id,
        thread_name: resolved.thread_name,
        advisory_mode,
        enforcement: "advisory",
        turn_id: landedTurn.turn_id,
        status: landedTurn.status,
        dispatched_at: nowIso,
      };
    }

    rec.delivery_state = "unconfirmed";
    rec.last_known_status = "delivery_unconfirmed";
    rec.delivery_error = err instanceof Error ? err.message : String(err);
    saveRecord(rec);
    throw new Error(
      `codex queue failed (request_id=${requestId}, status=delivery_unconfirmed): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  // Phase 2: promote to confirmed ONLY when CLI receipt matches AND thread UUID matches target
  const outText = stdout.trim();
  const match = outText.match(/Queued message\s+([0-9a-f-]+)\s+for thread\s+([0-9a-f-]+)/i);
  const receiptThreadMatches =
    Boolean(match) && match[2].toLowerCase() === resolved.id.toLowerCase();

  if (!receiptThreadMatches) {
    // Process exited 0 but queue receipt did not confirm target thread; check logs before marking unconfirmed
    const parsedAfter = parseSessionTurns(findSessionFile(resolved.id));
    const landedTurn = findMatchingTurnForDispatch(parsedAfter, pendingRecord);
    if (landedTurn) {
      const recoveredRecord = {
        ...pendingRecord,
        delivery_state: "confirmed",
        turn_id: landedTurn.turn_id,
        last_known_status: landedTurn.status,
        last_known_update: summarizeTurnProgress(landedTurn),
        ...(TERMINAL_STATUSES.has(landedTurn.status)
          ? {
              terminal_at:
                landedTurn.completed_at || landedTurn.last_event_at || new Date().toISOString(),
            }
          : {}),
      };
      saveRecord(recoveredRecord);
      return {
        ok: true,
        recovered: true,
        dispatch_id: pendingId,
        request_id: requestId,
        thread_id: resolved.id,
        thread_name: resolved.thread_name,
        advisory_mode,
        enforcement: "advisory",
        turn_id: landedTurn.turn_id,
        status: landedTurn.status,
        dispatched_at: nowIso,
      };
    }

    const reason = match
      ? `Queue receipt returned mismatched thread UUID (${match[2]} !== ${resolved.id}).`
      : "CLI exited 0 but stdout did not match expected `Queued message <id> for thread <uuid>` receipt.";

    const unconfirmedRecord = {
      ...pendingRecord,
      delivery_state: "unconfirmed",
      last_known_status: "delivery_unconfirmed",
      last_known_update: reason,
      delivery_error: reason,
    };
    saveRecord(unconfirmedRecord);

    return {
      ok: false,
      dispatch_id: pendingId,
      request_id: requestId,
      thread_id: resolved.id,
      thread_name: resolved.thread_name,
      advisory_mode,
      enforcement: "advisory",
      status: "delivery_unconfirmed",
      dispatched_at: nowIso,
      cli_output: outText,
      note: `${reason} Kept as delivery_unconfirmed; poll codex_status/codex_result to claim via task tag if Codex Desktop picks it up.`,
      ...(stderr && stderr.trim() ? { cli_stderr: stderr.trim() } : {}),
    };
  }

  const dispatchId = match[1];
  const threadId = match[2];

  const confirmedRecord = {
    ...pendingRecord,
    dispatch_id: dispatchId,
    thread_id: threadId,
    delivery_state: "confirmed",
    last_known_status: "queued",
    last_known_update: "Message queued; waiting for Codex Desktop to start the turn.",
  };
  saveRecord(confirmedRecord);

  return {
    ok: true,
    dispatch_id: dispatchId,
    request_id: requestId,
    thread_id: threadId,
    thread_name: resolved.thread_name,
    advisory_mode,
    enforcement: "advisory",
    status: "queued",
    dispatched_at: nowIso,
    ...(stderr && stderr.trim() ? { cli_stderr: stderr.trim() } : {}),
  };
}

function summarizeProgress(record, parsed, targetTurn, status) {
  if (!parsed.ok) {
    return {
      elapsed_sec: secondsSince(record?.dispatched_at),
      last_event_age_sec: secondsSince(record?.last_event_at),
      latest_update:
        record?.last_known_update ||
        "Session log temporarily unavailable; retaining last known task status.",
    };
  }

  if (targetTurn) {
    return {
      elapsed_sec:
        targetTurn.duration_ms != null
          ? Math.round(targetTurn.duration_ms / 1000)
          : secondsSince(targetTurn.started_at || record?.dispatched_at),
      last_event_age_sec: secondsSince(targetTurn.last_event_at),
      latest_update: summarizeTurnProgress(targetTurn).slice(0, 300),
    };
  }

  const elapsed = secondsSince(record?.dispatched_at);
  const latestUpdate = {
    dispatching: "Dispatching message to Codex Desktop queue.",
    delivery_unconfirmed: "Delivery unconfirmed and no matching turn observed in session log yet.",
    queued: "Message queued; waiting for Codex Desktop to start the matching turn.",
    idle: "No turns recorded in this thread yet.",
  }[status];
  return { elapsed_sec: elapsed, last_event_age_sec: elapsed, latest_update: latestUpdate };
}

async function toolStatus(args = {}) {
  const { resolvedThread, record, parsed, targetTurn } = resolveTarget(args);

  if (!parsed.ok) {
    const fallbackStatus = record?.last_known_status || "unknown";
    return {
      thread_id: resolvedThread.id,
      thread_name: resolvedThread.thread_name,
      ...(record
        ? {
            dispatch_id: record.dispatch_id,
            request_id: record.request_id,
            advisory_mode: record.advisory_mode || "implement",
            enforcement: "advisory",
          }
        : {}),
      ...(record?.turn_id ? { turn_id: record.turn_id } : {}),
      status: fallbackStatus,
      observation_status: "degraded",
      observation_error: parsed.error,
      ...summarizeProgress(record, parsed, targetTurn),
    };
  }

  if (!targetTurn) {
    if (record) {
      const status =
        record.delivery_state === "dispatching"
          ? "dispatching"
          : record.delivery_state === "unconfirmed"
            ? "delivery_unconfirmed"
            : "queued";
      const progress = summarizeProgress(record, parsed, targetTurn, status);
      return {
        thread_id: resolvedThread.id,
        thread_name: resolvedThread.thread_name,
        dispatch_id: record.dispatch_id,
        request_id: record.request_id,
        advisory_mode: record.advisory_mode || "implement",
        enforcement: "advisory",
        turn_id: null,
        cwd: parsed.cwd,
        status,
        observation_status: "ok",
        ...progress,
        step_count: 0,
        ...(status === "queued" && progress.elapsed_sec !== null && progress.elapsed_sec >= 20
          ? {
              note: "Still queued after 20s. Ensure the thread is active in Codex Desktop.",
            }
          : {}),
      };
    }

    return {
      thread_id: resolvedThread.id,
      thread_name: resolvedThread.thread_name,
      cwd: parsed.cwd,
      status: "idle",
      observation_status: "ok",
      ...summarizeProgress(record, parsed, targetTurn, "idle"),
    };
  }

  const progress = summarizeProgress(record, parsed, targetTurn);

  const result = {
    thread_id: resolvedThread.id,
    thread_name: resolvedThread.thread_name,
    ...(record
      ? {
          dispatch_id: record.dispatch_id,
          request_id: record.request_id,
          advisory_mode: record.advisory_mode || "implement",
          enforcement: "advisory",
        }
      : {}),
    turn_id: targetTurn.turn_id,
    cwd: parsed.cwd,
    status: targetTurn.status,
    observation_status: "ok",
    ...progress,
    step_count: targetTurn.seen_tool_keys.size,
  };

  if (
    targetTurn.status === "running" &&
    progress.last_event_age_sec !== null &&
    progress.last_event_age_sec >= STALL_NOTICE_SEC
  ) {
    result.note = `No new session events for ${progress.last_event_age_sec}s (>=${STALL_NOTICE_SEC}s). Last progress preserved above.`;
  }

  return result;
}

async function toolResult(args = {}) {
  const waitSeconds = Math.min(Math.max(Number(args.wait_seconds) || 0, 0), 300);
  const maxChars = Math.min(Math.max(Number(args.max_chars) || 12000, 500), 50000);
  const includeTrace = Boolean(args.include_trace);
  const deadline = performance.now() + waitSeconds * 1000;

  let snapshot = resolveTarget(args);
  while (
    waitSeconds > 0 &&
    performance.now() < deadline &&
    snapshot.parsed.ok &&
    (!snapshot.targetTurn || snapshot.targetTurn.status === "running")
  ) {
    if (
      snapshot.record &&
      snapshot.record.delivery_state === "unconfirmed" &&
      !snapshot.targetTurn
    ) {
      break;
    }
    await sleep(Math.max(0, Math.min(1000, deadline - performance.now())));
    snapshot = resolveTarget(args);
  }

  const { resolvedThread, record, parsed, targetTurn } = snapshot;
  const hitWaitDeadline = waitSeconds > 0 && performance.now() >= deadline;

  // Optional workspace git status comparison (never attributes changes to a specific turn)
  let workspaceStatusChanged = "not_checked";
  if (record?.check_workspace_status && record.workspace_snapshot_before && parsed.cwd) {
    const snapAfter = await captureGitStatusSnapshot(parsed.cwd);
    if (snapAfter.ok) {
      workspaceStatusChanged =
        snapAfter.hash === record.workspace_snapshot_before ? "unchanged" : "changed";
    }
  }

  if (!parsed.ok) {
    return {
      thread_id: resolvedThread.id,
      thread_name: resolvedThread.thread_name,
      ...(record
        ? {
            dispatch_id: record.dispatch_id,
            request_id: record.request_id,
            advisory_mode: record.advisory_mode || "implement",
            enforcement: "advisory",
          }
        : {}),
      ...(record?.turn_id ? { turn_id: record.turn_id } : {}),
      status: record?.last_known_status || "unknown",
      observation_status: "degraded",
      observation_error: parsed.error,
      ...summarizeProgress(record, parsed, targetTurn),
      final_message: "",
      delivery: parseDeliveryBlock(""),
      observed: buildObservedSummary(parsed, null, workspaceStatusChanged),
    };
  }

  if (!targetTurn) {
    const status = record
      ? record.delivery_state === "unconfirmed"
        ? "delivery_unconfirmed"
        : record.delivery_state === "dispatching"
          ? "dispatching"
          : "queued"
      : "idle";
    const progress = summarizeProgress(record, parsed, targetTurn, status);
    const waitTimedOut = hitWaitDeadline && status === "queued";
    return {
      thread_id: resolvedThread.id,
      thread_name: resolvedThread.thread_name,
      ...(record
        ? {
            dispatch_id: record.dispatch_id,
            request_id: record.request_id,
            advisory_mode: record.advisory_mode || "implement",
            enforcement: "advisory",
          }
        : {}),
      turn_id: null,
      cwd: parsed.cwd,
      status,
      observation_status: "ok",
      ...progress,
      ...(waitTimedOut ? { wait_timed_out: true } : {}),
      final_message: "",
      delivery: parseDeliveryBlock(""),
      observed: buildObservedSummary(parsed, null, workspaceStatusChanged),
      note: progress.latest_update,
    };
  }

  const rawFinalMessage = targetTurn.final_answer || "";
  const delivery = parseDeliveryBlock(rawFinalMessage);
  const observed = buildObservedSummary(parsed, targetTurn, workspaceStatusChanged);

  let finalMessage = rawFinalMessage;
  let truncated = false;
  if (finalMessage.length > maxChars) {
    finalMessage = finalMessage.slice(0, maxChars) + "\n...[truncated]";
    truncated = true;
  }

  const isNonTerminal = !TERMINAL_STATUSES.has(targetTurn.status);
  const waitTimedOut = hitWaitDeadline && targetTurn.status === "running";

  const response = {
    thread_id: resolvedThread.id,
    thread_name: resolvedThread.thread_name,
    ...(record
      ? {
          dispatch_id: record.dispatch_id,
          request_id: record.request_id,
          advisory_mode: record.advisory_mode || "implement",
          enforcement: "advisory",
        }
      : {}),
    turn_id: targetTurn.turn_id,
    cwd: parsed.cwd,
    status: targetTurn.status,
    observation_status: "ok",
    started_at: targetTurn.started_at,
    completed_at: targetTurn.completed_at,
    duration_ms: targetTurn.duration_ms,
    ...(isNonTerminal ? summarizeProgress(record, parsed, targetTurn) : {}),
    ...(waitTimedOut ? { wait_timed_out: true } : {}),
    final_message: finalMessage,
    delivery,
    observed,
    ...(targetTurn.error_detail ? { error_detail: targetTurn.error_detail } : {}),
    ...(targetTurn.abort_reason ? { abort_reason: targetTurn.abort_reason } : {}),
    ...(targetTurn.approval_detail ? { approval_detail: targetTurn.approval_detail } : {}),
    ...(truncated ? { truncated: true } : {}),
  };

  if (includeTrace) {
    response.commentary_steps = targetTurn.commentary_steps.slice(-10);
    response.commands_run = targetTurn.commands_run.slice(-20);
  }

  return response;
}

// ---------------------------------------------------------------------------
// MCP Tool Definitions
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: "codex_list_threads",
    description:
      "List recent local ChatGPT/Codex Desktop App threads from the local session index (excluding cloud/web conversations). Returns chat names, UUIDs, working directories, last updated timestamps, and scope/empty-result hints. Use for initial binding, switching projects, or recovery; prefer passing thread UUID to codex_dispatch afterwards.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Optional case-insensitive filter matching thread name or UUID.",
        },
        limit: {
          type: "integer",
          description: "Maximum number of threads to return (default 20, max 100).",
          minimum: 1,
          maximum: 100,
        },
        require_session_file: {
          type: "boolean",
          description:
            "Optional: when true, filter out threads without a local session file BEFORE applying limit (recommended for initial binding). A matching file can still have an unknown cwd.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "codex_dispatch",
    description:
      "Dispatch a task/message to an existing Codex Desktop App thread via `codex queue`. Embeds a task tag for strict turn binding, persists per-request state atomically across restarts, enforces idempotency via request_id, and supports advisory_mode ('implement' | 'readonly_review').",
    inputSchema: {
      type: "object",
      properties: {
        thread: {
          type: "string",
          description: "Thread UUID (recommended after binding) or exact thread name.",
        },
        message: {
          type: "string",
          description: "Instruction or prompt to send to the Codex Desktop thread.",
        },
        request_id: {
          type: "string",
          description:
            "Optional caller-generated idempotency key. Reusing the same request_id on retry returns the original dispatch_id without sending a duplicate message.",
        },
        advisory_mode: {
          type: "string",
          enum: ["implement", "readonly_review"],
          description:
            "Advisory execution intent (default 'implement'). 'readonly_review' prepends a standardized read-only review instruction; enforcement is always reported as 'advisory'.",
        },
        check_workspace_status: {
          type: "boolean",
          description:
            "Optional: snapshot `git status --porcelain` before dispatch and compare on codex_result (reports 'not_checked' | 'unchanged' | 'changed'). Default false.",
        },
        expected_cwd: {
          type: "string",
          description:
            "Optional: absolute Windows path (drive or UNC). On new dispatches, strictly verified against the thread's cwd before queueing; mismatches or missing cwd are rejected without consuming request_id. Not re-checked on idempotent replays.",
        },
        resume: {
          type: "boolean",
          description:
            "Optional: pass --resume to attempt waking an inactive thread on the local daemon (default false). Note: on Microsoft Store Codex Desktop, resume=true may emit a local daemon warning; if warned, inspect the original request_id rather than re-dispatching.",
        },
      },
      required: ["thread", "message"],
      additionalProperties: false,
    },
  },
  {
    name: "codex_status",
    description:
      "Lightweight status snapshot for a Codex Desktop task. Distinguishes execution status (dispatching, delivery_unconfirmed, queued, running, waiting_approval, completed, failed, aborted) from observation health (ok, degraded).",
    inputSchema: {
      type: "object",
      properties: {
        dispatch_id: {
          type: "string",
          description: "The dispatch_id returned by codex_dispatch (preferred).",
        },
        request_id: {
          type: "string",
          description: "Alternative: caller-provided request_id from codex_dispatch.",
        },
        thread: {
          type: "string",
          description: "Thread UUID or exact name (if inspecting latest turn without dispatch_id).",
        },
        turn_id: {
          type: "string",
          description: "Optional specific turn_id to inspect.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "codex_result",
    description:
      "Retrieve final_message, self-reported structured delivery (`kt-delivery-v1` block), and objective log-derived `observed` summary from a Codex Desktop turn. Supports optional wait_seconds polling and include_trace=true for step/command logs.",
    inputSchema: {
      type: "object",
      properties: {
        dispatch_id: {
          type: "string",
          description: "The dispatch_id returned by codex_dispatch (preferred).",
        },
        request_id: {
          type: "string",
          description: "Alternative: caller-provided request_id from codex_dispatch.",
        },
        thread: {
          type: "string",
          description: "Thread UUID or exact name.",
        },
        turn_id: {
          type: "string",
          description: "Optional specific turn_id to read.",
        },
        wait_seconds: {
          type: "integer",
          description:
            "Optional seconds to wait for completion before returning current status (default 0, max 300). Recommended 60-120 (default 90) for Antigravity clients whose MCP tool timeout is ~180s. Returns early on waiting_approval, degraded observation, or delivery_unconfirmed.",
          minimum: 0,
          maximum: 300,
        },
        include_trace: {
          type: "boolean",
          description:
            "Optional: include commentary_steps and commands_run trace arrays (default false).",
        },
        max_chars: {
          type: "integer",
          description: "Maximum characters of final_message to return (default 12000).",
          minimum: 500,
          maximum: 50000,
        },
      },
      additionalProperties: false,
    },
  },
];

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 over stdio (NDJSON)
// ---------------------------------------------------------------------------

function sendMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendMessage({ jsonrpc: "2.0", id, error: err });
}

async function handleRequest(req) {
  const { id, method, params } = req;

  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === "initialize") {
      migrateLegacyStateIfNeeded();
      const clientVersion = params?.protocolVersion || "2024-11-05";
      sendResult(id, {
        protocolVersion: clientVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: SERVER_NAME,
          version: SERVER_VERSION,
        },
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};

      let data;
      if (toolName === "codex_list_threads") {
        data = await toolListThreads(toolArgs);
      } else if (toolName === "codex_dispatch") {
        data = await toolDispatch(toolArgs);
      } else if (toolName === "codex_status") {
        data = await toolStatus(toolArgs);
      } else if (toolName === "codex_result") {
        data = await toolResult(toolArgs);
      } else {
        sendError(id, -32601, `Unknown tool: ${toolName}`);
        return;
      }

      sendResult(id, {
        content: [
          {
            type: "text",
            text: JSON.stringify(data, null, 2),
          },
        ],
      });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (method === "tools/call") {
      sendResult(id, {
        isError: true,
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
      });
    } else {
      sendError(id, -32603, err instanceof Error ? err.message : String(err));
    }
  }
}

// ---------------------------------------------------------------------------
// Redacted Diagnostics (`--doctor` / `--doctor --json`)
// ---------------------------------------------------------------------------

async function probeCodexCli(codexExe, args) {
  if (/\.(cmd|bat)$/i.test(codexExe)) {
    return { ok: false, error: "Batch wrapper (.cmd/.bat) is rejected for security." };
  }
  const isJsScript = /\.(mjs|cjs|js)$/i.test(codexExe);
  const execBin = isJsScript ? process.execPath : codexExe;
  const execArgs = isJsScript ? [codexExe, ...args] : args;
  try {
    const { stdout } = await execFileAsync(execBin, execArgs, {
      timeout: 8000,
      windowsHide: true,
      maxBuffer: 512 * 1024,
      shell: false,
    });
    return { ok: true, stdout: (stdout || "").trim() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function detectDesktopPackageVersion() {
  if (process.platform !== "win32") return null;
  const winApps = path.join(process.env.ProgramFiles || "C:\\Program Files", "WindowsApps");
  try {
    const entries = fs.readdirSync(winApps);
    const match = entries
      .map((name) => name.match(/^OpenAI\.Codex_([0-9.]+)_/i))
      .filter(Boolean)
      .map((m) => m[1])
      .sort()
      .pop();
    return match || null;
  } catch {
    return null;
  }
}

function listRecentSessionFiles(limit = 5) {
  if (!fs.existsSync(SESSIONS_DIR)) return [];
  const files = [];
  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const stat = fs.statSync(full);
          files.push({ full, mtimeMs: stat.mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  }
  walk(SESSIONS_DIR);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.slice(0, limit).map((f) => f.full);
}

async function runDoctor() {
  const codexExe = findCodexExe();
  const checks = {};

  // 1. Environment
  const cliVerRes = await probeCodexCli(codexExe, ["--version"]);
  const desktopVersion = detectDesktopPackageVersion();
  checks.environment = {
    status: cliVerRes.ok ? "ok" : "warn",
    summary: cliVerRes.ok
      ? `Bridge v${SERVER_VERSION}, Node ${process.version}, ${process.platform} ${os.release()}, CLI ${cliVerRes.stdout.split(/\r?\n/)[0]}`
      : `Bridge v${SERVER_VERSION}, Node ${process.version}, ${process.platform} ${os.release()}; Codex CLI version unavailable`,
    details: {
      bridge_version: SERVER_VERSION,
      node_version: process.version,
      os_platform: process.platform,
      os_release: os.release(),
      codex_cli_version: cliVerRes.ok ? cliVerRes.stdout.split(/\r?\n/)[0] : null,
      desktop_package_version: desktopVersion,
    },
  };

  // 2. Queue capability (never sends a real message)
  const isBatchWrapper = /\.(cmd|bat)$/i.test(codexExe);
  const cliFound = codexExe === "codex" ? cliVerRes.ok : fs.existsSync(codexExe);
  const queueHelp = !isBatchWrapper && cliFound ? await probeCodexCli(codexExe, ["queue", "--help"]) : { ok: false };
  const indexedThreads = readSessionIndex();
  let queueStatus = "ok";
  let queueSummary = `CLI supports \`codex queue\`; ${indexedThreads.length} thread(s) indexed.`;
  if (isBatchWrapper) {
    queueStatus = "fail";
    queueSummary = "Configured Codex binary is a .cmd/.bat wrapper (rejected); use native codex.exe.";
  } else if (!cliFound) {
    queueStatus = "fail";
    queueSummary = "Codex CLI executable not found.";
  } else if (!queueHelp.ok) {
    queueStatus = "fail";
    queueSummary = "Codex CLI does not support `codex queue` subcommand.";
  } else if (indexedThreads.length === 0) {
    queueStatus = "warn";
    queueSummary = "CLI supports `codex queue`, but 0 threads are indexed yet.";
  }
  checks.queue_capability = {
    status: queueStatus,
    summary: queueSummary,
    details: {
      cli_discovered: cliFound,
      native_executable: !isBatchWrapper,
      queue_subcommand_supported: Boolean(queueHelp.ok),
      indexed_thread_count: indexedThreads.length,
    },
  };

  // 3. Event observability (redacted; never leaks content or paths)
  const sampleFiles = listRecentSessionFiles(5);
  if (sampleFiles.length === 0) {
    checks.event_observability = {
      status: "unknown",
      summary: "No session JSONL logs found yet to inspect event coverage.",
      details: {
        sessions_dir_readable: fs.existsSync(SESSIONS_DIR),
        sampled_files: 0,
        parsed_files: 0,
        observed_event_kinds: [],
      },
    };
  } else {
    let parsedFiles = 0;
    const observedKinds = new Set();
    for (const sf of sampleFiles) {
      const parsed = parseSessionTurns(sf);
      if (parsed.ok) {
        parsedFiles += 1;
        for (const t of parsed.turns) {
          if (t.user_message) observedKinds.add("UserMessage");
          if (t.commentary_steps.length > 0) observedKinds.add("AgentMessage:commentary");
          if (t.final_answer) observedKinds.add("AgentMessage:final_answer");
          if (t.seen_command_keys.size > 0) observedKinds.add("CommandExecution");
          if (t.status === "completed") observedKinds.add("task_complete");
          if (t.status === "waiting_approval") observedKinds.add("approval_request");
          if (t.status === "aborted") observedKinds.add("aborted");
          if (t.status === "failed") observedKinds.add("failed");
        }
      }
    }
    const kindsArr = Array.from(observedKinds).sort();
    const obsStatus =
      parsedFiles === 0 ? "fail" : parsedFiles < sampleFiles.length ? "warn" : "ok";
    checks.event_observability = {
      status: obsStatus,
      summary: `Parsed ${parsedFiles}/${sampleFiles.length} recent session log(s); observed ${kindsArr.length} event kind(s).`,
      details: {
        sessions_dir_readable: true,
        sampled_files: sampleFiles.length,
        parsed_files: parsedFiles,
        observed_event_kinds: kindsArr,
      },
    };
  }

  // 4. State health
  const legacyPending = Boolean(LEGACY_STATE_PATH && fs.existsSync(LEGACY_STATE_PATH));
  const stateDirExists = fs.existsSync(STATE_DIR);
  const records = listAllRecords();
  let inFlight = 0;
  let unconfirmed = 0;
  let compatible = 0;
  let oldestTs = null;
  for (const r of records) {
    if (r.request_id && r.thread_id) compatible += 1;
    const st = r.last_known_status || "unknown";
    if (st === "delivery_unconfirmed" || r.delivery_state === "unconfirmed") {
      unconfirmed += 1;
      inFlight += 1;
    } else if (!TERMINAL_STATUSES.has(st)) {
      inFlight += 1;
    }
    const ts = Date.parse(r.dispatched_at || "");
    if (!Number.isNaN(ts) && (oldestTs === null || ts < oldestTs)) {
      oldestTs = ts;
    }
  }
  const oldestAgeHours =
    oldestTs !== null ? Math.round(((Date.now() - oldestTs) / (1000 * 60 * 60)) * 10) / 10 : null;
  let stateStatus = "ok";
  let stateSummary = `${records.length} record(s), ${inFlight} in-flight, ${unconfirmed} delivery_unconfirmed.`;
  if (unconfirmed > 0) {
    stateStatus = "warn";
    stateSummary = `${unconfirmed} delivery_unconfirmed record(s) present (${records.length} total).`;
  } else if (legacyPending) {
    stateStatus = "warn";
    stateSummary = `Legacy v0.2.0 state.json pending migration (${records.length} v0.3+ record(s)).`;
  } else if (records.length > 0 && compatible < records.length) {
    stateStatus = "warn";
    stateSummary = `${records.length - compatible} record(s) missing expected schema fields.`;
  }
  checks.state_health = {
    status: stateStatus,
    summary: stateSummary,
    details: {
      state_dir_exists: stateDirExists,
      legacy_v2_state_pending: legacyPending,
      total_records: records.length,
      schema_compatible_records: compatible,
      in_flight_count: inFlight,
      delivery_unconfirmed_count: unconfirmed,
      oldest_record_age_hours: oldestAgeHours,
    },
  };

  // 5. MCP launch configuration (strictly redacted: no paths or env values)
  const mcpConfigPath =
    process.env.MCP_CONFIG_PATH ||
    path.join(os.homedir(), ".gemini", "config", "mcp_config.json");
  if (!fs.existsSync(mcpConfigPath)) {
    checks.mcp_config = {
      status: "unknown",
      summary: "Antigravity mcp_config.json not found at default location.",
      details: {
        config_present: false,
        entry_found: false,
      },
    };
  } else {
    try {
      const cfg = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
      const entry = cfg?.mcpServers?.[SERVER_NAME];
      if (!entry) {
        checks.mcp_config = {
          status: "warn",
          summary: `mcp_config.json readable, but "${SERVER_NAME}" entry is not registered.`,
          details: {
            config_present: true,
            entry_found: false,
          },
        };
      } else {
        const cmdBasename = entry.command ? path.basename(String(entry.command)) : "";
        const scriptArg = Array.isArray(entry.args) ? entry.args[0] : null;
        const scriptExists = typeof scriptArg === "string" && fs.existsSync(scriptArg);
        const disabled = Boolean(entry.disabled);
        const envKeyCount =
          entry.env && typeof entry.env === "object" ? Object.keys(entry.env).length : 0;

        let mcpStatus = "ok";
        let mcpSummary = `"${SERVER_NAME}" registered (${cmdBasename}), entry script verified.`;
        if (disabled) {
          mcpStatus = "warn";
          mcpSummary = `"${SERVER_NAME}" is registered but disabled.`;
        } else if (!scriptExists) {
          mcpStatus = "fail";
          mcpSummary = `"${SERVER_NAME}" entry script could not be resolved on disk.`;
        }
        checks.mcp_config = {
          status: mcpStatus,
          summary: mcpSummary,
          details: {
            config_present: true,
            entry_found: true,
            disabled,
            command_basename: cmdBasename,
            entry_script_exists: scriptExists,
            env_vars_configured_count: envKeyCount,
          },
        };
      }
    } catch {
      checks.mcp_config = {
        status: "fail",
        summary: "mcp_config.json exists but could not be parsed as valid JSON.",
        details: {
          config_present: true,
          entry_found: false,
        },
      };
    }
  }

  const statuses = Object.values(checks).map((c) => c.status);
  const overall = statuses.includes("fail")
    ? "fail"
    : statuses.includes("warn")
      ? "warn"
      : statuses.includes("unknown")
        ? "unknown"
        : "ok";

  return {
    tool: "KTCodexBridge",
    version: SERVER_VERSION,
    redacted: true,
    overall_status: overall,
    checks,
  };
}

function startMcpStdioServer() {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch (err) {
      sendError(null, -32700, "Parse error", String(err));
      return;
    }
    handleRequest(req);
  });

  process.stdin.on("error", (err) => {
    console.error(`[${SERVER_NAME}] stdin error:`, err);
  });
}

if (process.argv.includes("--doctor")) {
  const jsonMode = process.argv.includes("--json");
  runDoctor()
    .then((report) => {
      if (jsonMode) {
        process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      } else {
        console.log(`KTCodexBridge v${report.version} --doctor (redacted report)`);
        console.log(`Overall: ${report.overall_status.toUpperCase()}\n`);
        for (const [name, item] of Object.entries(report.checks)) {
          console.log(`[${item.status.toUpperCase()}] ${name}: ${item.summary}`);
        }
      }
      process.exit(report.overall_status === "fail" ? 1 : 0);
    })
    .catch((err) => {
      console.error("Doctor check failed:", err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
} else {
  startMcpStdioServer();
}
