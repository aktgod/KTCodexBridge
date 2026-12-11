#!/usr/bin/env node
/**
 * Automated end-to-end verification suite for KTCodexBridge v0.3.0
 *
 * Covered suites:
 *   0. Handshake (0.3.0) & codex_list_threads
 *   1. Resumable v0.2.0 state.json migration (interrupted half-migration + delivery_unconfirmed preserved)
 *   2. Sanitized real-event replay: crash-before-confirm recovery + event replay dedupe + manual interjection + kt-delivery-v1 + observed
 *   3. Advisory readonly_review mode + enforcement="advisory" + real git workspace_status_changed (unchanged -> changed)
 *   4. Dual-layer delivery/observed edge cases (missing / invalid JSON / not_run without cmd / tri-state file_edits_observed)
 *   5. Idempotent retries + concurrent dispatch safety + MCP restart recovery
 *   6. Status taxonomy (waiting_approval, failed, aborted) & observation_status="degraded"
 *   7. Terminal-only retention pruning (expired terminal pruned; unconfirmed & running NEVER pruned)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "..", "src", "server.mjs");
const REPLAY_FIXTURE = path.resolve(__dirname, "fixtures", "real_replay_sanitized.jsonl");
const EDGE_FIXTURE = path.resolve(__dirname, "fixtures", "edge_cases_sanitized.jsonl");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kt-codex-bridge-v03-"));
const codexHome = path.join(tmpRoot, ".codex");
const sessionsDir = path.join(codexHome, "sessions", "2026", "12", "07");
const stateDir = path.join(codexHome, "kt-codex-bridge", "dispatches");
const legacyStatePath = path.join(codexHome, "kt-codex-bridge-state.json");
const gitRepoDir = path.join(tmpRoot, "demo-git-repo");

const mockCountFile = path.join(tmpRoot, "mock-call-count.txt");
const mockLastArgsFile = path.join(tmpRoot, "mock-last-args.json");
const mockJsPath = path.join(tmpRoot, "mock-codex.mjs");

fs.mkdirSync(sessionsDir, { recursive: true });
fs.mkdirSync(gitRepoDir, { recursive: true });
fs.writeFileSync(mockCountFile, "0", "utf8");

// Initialize a tiny real git repo for workspace_status_changed testing
execFileSync("git", ["init", "-q"], { cwd: gitRepoDir });
execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepoDir });
execFileSync("git", ["config", "user.name", "Test"], { cwd: gitRepoDir });
fs.writeFileSync(path.join(gitRepoDir, "README.md"), "hello\n", "utf8");
execFileSync("git", ["add", "README.md"], { cwd: gitRepoDir });
execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: gitRepoDir });

// Create mock codex executable (JS script executed directly by server.mjs via process.execPath)
fs.writeFileSync(
  mockJsPath,
  `import fs from "node:fs";
const countFile = ${JSON.stringify(mockCountFile)};
const argsFile = ${JSON.stringify(mockLastArgsFile)};
const prev = Number(fs.readFileSync(countFile, "utf8").trim() || "0");
const next = prev + 1;
fs.writeFileSync(countFile, String(next), "utf8");
const args = process.argv.slice(2);
fs.writeFileSync(argsFile, JSON.stringify(args), "utf8");
const tIdx = args.indexOf("--thread");
const threadId = tIdx >= 0 ? args[tIdx + 1] : "unknown";
const msgId = \`01a24f99-0000-7000-8000-\${String(next).padStart(12, "0")}\`;
console.log(\`Queued message \${msgId} for thread \${threadId}.\`);
`,
  "utf8"
);

const THREAD_REPLAY = "01a24f00-0000-7000-8000-000000000001";
const THREAD_GIT = "01a24f00-0000-7000-8000-000000000002";

const SESSION_REPLAY = path.join(sessionsDir, `rollout-2026-12-07T14-00-00-${THREAD_REPLAY}.jsonl`);
const SESSION_GIT = path.join(sessionsDir, `rollout-2026-12-07T14-05-00-${THREAD_GIT}.jsonl`);

fs.copyFileSync(REPLAY_FIXTURE, SESSION_REPLAY);

fs.writeFileSync(
  SESSION_GIT,
  JSON.stringify({
    timestamp: "2026-12-07T06:05:00.000Z",
    ordinal: 1,
    type: "session_meta",
    payload: { id: THREAD_GIT, cwd: gitRepoDir },
  }) + "\n",
  "utf8"
);

fs.writeFileSync(
  path.join(codexHome, "session_index.jsonl"),
  [
    JSON.stringify({
      id: THREAD_REPLAY,
      thread_name: "回放测试线程",
      updated_at: "2026-12-07T06:00:00.000Z",
    }),
    JSON.stringify({
      id: THREAD_GIT,
      thread_name: "Git审阅线程",
      updated_at: "2026-12-07T06:05:00.000Z",
    }),
  ].join("\n") + "\n",
  "utf8"
);

function appendEvents(filePath, events) {
  fs.appendFileSync(filePath, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
}

function readMockCalls() {
  return Number(fs.readFileSync(mockCountFile, "utf8").trim() || "0");
}

function readLastMockArgs() {
  return JSON.parse(fs.readFileSync(mockLastArgsFile, "utf8"));
}

class McpClient {
  constructor(extraEnv = {}, nodeArgs = []) {
    this.proc = spawn("node", [...nodeArgs, SERVER_PATH], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        CODEX_HOME: codexHome,
        CODEX_EXE: mockJsPath,
        CODEX_BRIDGE_STATE_DIR: stateDir,
        CODEX_BRIDGE_STATE_PATH: legacyStatePath,
        ...extraEnv,
      },
    });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";

    this.proc.stdout.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8");
      let idx;
      while ((idx = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const resolver = this.pending.get(msg.id);
        if (resolver) {
          this.pending.delete(msg.id);
          resolver(msg);
        }
      }
    });

    this.proc.stderr.on("data", (d) => {
      process.stderr.write(`[server stderr] ${d.toString("utf8")}`);
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async callTool(name, args = {}) {
    const res = await this.request("tools/call", { name, arguments: args });
    assert.ok(res.result, `Expected result for ${name}, got: ${JSON.stringify(res)}`);
    const text = res.result.content[0].text;
    if (res.result.isError) {
      throw new Error(text);
    }
    return JSON.parse(text);
  }

  async close() {
    this.proc.stdin.end();
    await new Promise((resolve) => this.proc.on("close", resolve));
  }
}

async function run() {
  let client = null;
  try {
    // -----------------------------------------------------------------------
    // Suite 1 (pre-seed): Resumable v0.2.0 state.json migration (half-migrated)
    // -----------------------------------------------------------------------
    fs.mkdirSync(stateDir, { recursive: true });
    // Pre-create one already-migrated file to simulate an interrupted migration
    fs.writeFileSync(
      path.join(stateDir, "req_legacy_ok.json"),
      JSON.stringify({
        schema_version: 2,
        dispatch_id: "01a24f11-0000-7000-8000-000000000001",
        request_id: "req_legacy_ok",
        thread_id: THREAD_REPLAY,
        thread_name: "回放测试线程",
        task_tag: "[kt-task:req_legacy_ok]",
        message: "legacy completed",
        baseline_line: 0,
        dispatched_at: "2026-12-07T05:00:00.000Z",
        delivery_state: "confirmed",
        last_known_status: "completed",
        turn_id: "turn_manual_interject",
      }),
      "utf8"
    );

    // Seed legacy v0.2.0 state.json with:
    //  - req_legacy_ok (already partially migrated)
    //  - req_legacy_unconfirmed (delivery_unconfirmed, must be preserved)
    //  - req_replay_001 (dispatching before crash -> will be recovered from replay fixture!)
    fs.writeFileSync(
      legacyStatePath,
      JSON.stringify(
        {
          version: 1,
          dispatches: {
            "01a24f11-0000-7000-8000-000000000001": {
              dispatch_id: "01a24f11-0000-7000-8000-000000000001",
              request_id: "req_legacy_ok",
              thread_id: THREAD_REPLAY,
              thread_name: "回放测试线程",
              task_tag: "[kt-task:req_legacy_ok]",
              message: "legacy completed",
              baseline_line: 0,
              dispatched_at: "2026-12-07T05:00:00.000Z",
              delivery_state: "confirmed",
              last_known_status: "completed",
              turn_id: "turn_manual_interject",
            },
            "pending:req_legacy_unconfirmed": {
              dispatch_id: "pending:req_legacy_unconfirmed",
              request_id: "req_legacy_unconfirmed",
              thread_id: THREAD_REPLAY,
              thread_name: "回放测试线程",
              task_tag: "[kt-task:req_legacy_unconfirmed]",
              message: "never landed",
              baseline_line: 0,
              dispatched_at: "2026-12-07T05:05:00.000Z",
              delivery_state: "unconfirmed",
              last_known_status: "delivery_unconfirmed",
              turn_id: null,
            },
            "pending:req_replay_001": {
              dispatch_id: "pending:req_replay_001",
              request_id: "req_replay_001",
              thread_id: THREAD_REPLAY,
              thread_name: "回放测试线程",
              task_tag: "[kt-task:req_replay_001]",
              message: "请实现健康检查接口并跑单测",
              baseline_line: 1,
              dispatched_at: "2026-12-07T06:00:05.000Z",
              delivery_state: "dispatching",
              last_known_status: "dispatching",
              turn_id: null,
            },
          },
          by_request_id: {
            req_legacy_ok: "01a24f11-0000-7000-8000-000000000001",
            req_legacy_unconfirmed: "pending:req_legacy_unconfirmed",
            req_replay_001: "pending:req_replay_001",
          },
          latest_by_thread: {},
        },
        null,
        2
      ),
      "utf8"
    );

    client = new McpClient();
    const init = await client.request("initialize", { protocolVersion: "2024-11-05" });
    assert.equal(init.result.serverInfo.version, "1.1.3");

    const listed = await client.callTool("codex_list_threads", { limit: 10 });
    assert.equal(listed.threads.length, 2);
    console.log("[PASS] 0. Handshake (v1.1.3) & codex_list_threads");

    // Verify migration finished cleanly and retired legacy file
    assert.equal(fs.existsSync(legacyStatePath), false, "Legacy state.json should be renamed to .migrated");
    assert.equal(fs.existsSync(`${legacyStatePath}.migrated`), true);
    assert.equal(fs.existsSync(path.join(stateDir, "req_legacy_unconfirmed.json")), true);
    assert.equal(fs.existsSync(path.join(stateDir, "req_replay_001.json")), true);

    const unconfirmedStatus = await client.callTool("codex_status", {
      request_id: "req_legacy_unconfirmed",
    });
    assert.equal(unconfirmedStatus.status, "delivery_unconfirmed");
    console.log("[PASS] 1. Resumable v0.2.0 state.json migration preserved idempotency & delivery_unconfirmed");

    // -----------------------------------------------------------------------
    // Suite 2: Sanitized real-event replay (crash recovery + dedupe + manual interjection + kt-delivery-v1)
    // -----------------------------------------------------------------------
    // Retrying req_replay_001 after crash must recover turn_replay_auto without re-dispatching
    const replayRetry = await client.callTool("codex_dispatch", {
      thread: THREAD_REPLAY,
      message: "请实现健康检查接口并跑单测",
      request_id: "req_replay_001",
    });
    assert.equal(replayRetry.ok, true);
    assert.equal(replayRetry.recovered, true);
    assert.equal(replayRetry.turn_id, "turn_replay_auto");
    assert.equal(readMockCalls(), 0, "Crash recovery from replay fixture must NOT call codex queue");

    const replayResult = await client.callTool("codex_result", {
      request_id: "req_replay_001",
      include_trace: true,
    });
    assert.equal(replayResult.status, "completed");
    assert.equal(replayResult.turn_id, "turn_replay_auto", "Must NOT hijack manual interjection turn");
    assert.equal(replayResult.delivery.status, "parsed");
    assert.equal(replayResult.delivery.source, "self_reported");
    assert.equal(replayResult.delivery.data.plan_revision, "r2");
    assert.deepEqual(replayResult.delivery.data.changed_files, [
      "src/routes/health.js",
      "test/health.test.js",
    ]);
    assert.equal(replayResult.delivery.data.checks.length, 2);
    assert.equal(replayResult.delivery.data.checks[0].status, "passed");
    assert.equal(replayResult.delivery.data.checks[1].status, "not_run");
    assert.equal(replayResult.delivery.data.checks[1].cmd, undefined, "not_run check may omit cmd");

    // Dedupe check: replay fixture duplicated commentary, CommandExecution, and apply_patch
    assert.equal(replayResult.commentary_steps.length, 1, "Duplicate commentary must be deduped");
    assert.equal(replayResult.commands_run.length, 1, "Duplicate CommandExecution must be deduped");
    assert.equal(replayResult.observed.commands_executed_count, 1);
    assert.equal(replayResult.observed.tool_calls_count, 2, "1 command + 1 apply_patch deduped");
    assert.equal(replayResult.observed.file_edits_observed, true);
    assert.equal(replayResult.observed.observation_status, "ok");
    console.log("[PASS] 2. Real-event replay: crash recovery + dedupe + manual interjection + kt-delivery-v1");

    // -----------------------------------------------------------------------
    // Suite 3: advisory_mode="readonly_review" + enforcement="advisory" + git workspace_status_changed
    // -----------------------------------------------------------------------
    const dReview = await client.callTool("codex_dispatch", {
      thread: THREAD_GIT,
      message: "请只读审查仓库安全风险",
      request_id: "req_review_1",
      advisory_mode: "readonly_review",
      check_workspace_status: true,
    });
    assert.equal(dReview.advisory_mode, "readonly_review");
    assert.equal(dReview.enforcement, "advisory");
    assert.equal(readMockCalls(), 1);
    const sentArgs = readLastMockArgs();
    const sentMsg = sentArgs[sentArgs.indexOf("--message") + 1];
    assert.ok(sentMsg.includes("[Advisory Readonly Review Mode]"));
    assert.ok(sentMsg.includes("[kt-task:req_review_1]"));

    // Complete review turn with zero commands / zero edits -> file_edits_observed === false
    appendEvents(SESSION_GIT, [
      {
        timestamp: new Date().toISOString(),
        ordinal: 10,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "turn_review_1",
          item: {
            type: "UserMessage",
            id: "u_rev_1",
            content: [{ type: "text", text: sentMsg }],
          },
        },
      },
      {
        timestamp: new Date().toISOString(),
        ordinal: 11,
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn_review_1",
          last_agent_message: "未发现高危安全问题。",
          duration_ms: 1500,
        },
      },
    ]);

    const rReviewUnchanged = await client.callTool("codex_result", {
      dispatch_id: dReview.dispatch_id,
    });
    assert.equal(rReviewUnchanged.advisory_mode, "readonly_review");
    assert.equal(rReviewUnchanged.enforcement, "advisory");
    assert.equal(rReviewUnchanged.observed.workspace_status_changed, "unchanged");
    assert.equal(rReviewUnchanged.observed.file_edits_observed, false);
    assert.equal(rReviewUnchanged.delivery.status, "missing");

    // Mutate workspace and re-check -> workspace_status_changed === "changed"
    fs.writeFileSync(path.join(gitRepoDir, "README.md"), "modified!\n", "utf8");
    const rReviewChanged = await client.callTool("codex_result", {
      dispatch_id: dReview.dispatch_id,
    });
    assert.equal(rReviewChanged.observed.workspace_status_changed, "changed");
    console.log("[PASS] 3. advisory_mode=readonly_review + enforcement=advisory + workspace_status_changed");

    // -----------------------------------------------------------------------
    // Suite 4: Invalid kt-delivery-v1 preserves final_message + unknown file_edits_observed
    // -----------------------------------------------------------------------
    appendEvents(SESSION_GIT, [
      {
        timestamp: new Date().toISOString(),
        ordinal: 20,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "turn_invalid_delivery",
          item: {
            type: "CommandExecution",
            id: "cmd_only_1",
            command: ["pwsh.exe", "-Command", "node script.js"],
          },
        },
      },
      {
        timestamp: new Date().toISOString(),
        ordinal: 21,
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn_invalid_delivery",
          last_agent_message: "已完成。\n\n```kt-delivery-v1\n{not valid json\n```",
          duration_ms: 900,
        },
      },
    ]);

    const rInvalid = await client.callTool("codex_result", {
      thread: THREAD_GIT,
      turn_id: "turn_invalid_delivery",
    });
    assert.equal(rInvalid.status, "completed");
    assert.equal(rInvalid.delivery.status, "invalid");
    assert.ok(rInvalid.final_message.includes("已完成。"), "Must preserve raw final_message");
    assert.equal(
      rInvalid.observed.file_edits_observed,
      "unknown",
      "Shell command without explicit FileEdit must report unknown, not false"
    );
    console.log("[PASS] 4. Dual-layer delivery/observed edge cases (missing, invalid, tri-state)");

    // -----------------------------------------------------------------------
    // Suite 5: Idempotent retry + MCP restart recovery
    // -----------------------------------------------------------------------
    const dRetry = await client.callTool("codex_dispatch", {
      thread: THREAD_GIT,
      message: "请只读审查仓库安全风险",
      request_id: "req_review_1",
      advisory_mode: "readonly_review",
    });
    assert.equal(dRetry.idempotent_replay, true);
    assert.equal(dRetry.dispatch_id, dReview.dispatch_id);
    assert.equal(readMockCalls(), 1, "Idempotent retry must not invoke codex queue");

    await client.close();
    client = new McpClient();
    await client.request("initialize", { protocolVersion: "2024-11-05" });

    const rAfterRestart = await client.callTool("codex_result", {
      dispatch_id: dReview.dispatch_id,
    });
    assert.equal(rAfterRestart.status, "completed");
    assert.equal(rAfterRestart.final_message, "未发现高危安全问题。");
    console.log("[PASS] 5. Idempotent retry & MCP restart recovery");

    // -----------------------------------------------------------------------
    // Suite 6: Status taxonomy & observation_status="degraded"
    // -----------------------------------------------------------------------
    appendEvents(SESSION_GIT, [
      {
        timestamp: new Date().toISOString(),
        ordinal: 30,
        type: "event_msg",
        payload: {
          type: "exec_approval_request",
          turn_id: "turn_status_test",
          reason: "Run migration",
        },
      },
    ]);
    const sWait = await client.callTool("codex_status", {
      thread: THREAD_GIT,
      turn_id: "turn_status_test",
    });
    assert.equal(sWait.status, "waiting_approval");

    appendEvents(SESSION_GIT, [
      {
        timestamp: new Date().toISOString(),
        ordinal: 31,
        type: "event_msg",
        payload: {
          type: "turn_failed",
          turn_id: "turn_status_test",
          message: "Model error",
        },
      },
      {
        timestamp: new Date().toISOString(),
        ordinal: 32,
        type: "event_msg",
        payload: {
          type: "turn_aborted",
          turn_id: "turn_abort_test",
          reason: "User cancelled",
        },
      },
    ]);
    const sFail = await client.callTool("codex_status", {
      thread: THREAD_GIT,
      turn_id: "turn_status_test",
    });
    assert.equal(sFail.status, "failed");

    const sAbort = await client.callTool("codex_status", {
      thread: THREAD_GIT,
      turn_id: "turn_abort_test",
    });
    assert.equal(sAbort.status, "aborted");

    // Observation degraded preserves last known status
    const bak = SESSION_GIT + ".bak";
    fs.renameSync(SESSION_GIT, bak);
    const sDegraded = await client.callTool("codex_status", {
      dispatch_id: dReview.dispatch_id,
    });
    assert.equal(sDegraded.observation_status, "degraded");
    assert.equal(sDegraded.status, "completed");
    fs.renameSync(bak, SESSION_GIT);
    console.log("[PASS] 6. Status taxonomy (waiting_approval, failed, aborted) & observation degraded");

    // -----------------------------------------------------------------------
    // Suite 7: Terminal-only retention pruning
    // -----------------------------------------------------------------------
    await client.close();
    // Seed an expired completed record and an expired delivery_unconfirmed record
    const oldIso = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(
      path.join(stateDir, "req_old_done.json"),
      JSON.stringify({
        schema_version: 2,
        dispatch_id: "01a24f01-0000-7000-8000-000000000001",
        request_id: "req_old_done",
        thread_id: THREAD_GIT,
        delivery_state: "confirmed",
        last_known_status: "completed",
        dispatched_at: oldIso,
        terminal_at: oldIso,
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(stateDir, "req_old_unconfirmed.json"),
      JSON.stringify({
        schema_version: 2,
        dispatch_id: "pending:req_old_unconfirmed",
        request_id: "req_old_unconfirmed",
        thread_id: THREAD_GIT,
        delivery_state: "unconfirmed",
        last_known_status: "delivery_unconfirmed",
        dispatched_at: oldIso,
        terminal_at: null,
      }),
      "utf8"
    );

    client = new McpClient({ CODEX_BRIDGE_RETENTION_MS: "1000" });
    await client.request("initialize", { protocolVersion: "2024-11-05" });
    // Trigger a fresh dispatch to run retention pruning
    await client.callTool("codex_dispatch", {
      thread: THREAD_GIT,
      message: "trigger cleanup",
      request_id: "req_cleanup_trigger",
    });

    assert.equal(
      fs.existsSync(path.join(stateDir, "req_old_done.json")),
      false,
      "Expired confirmed terminal record should be pruned"
    );
    assert.equal(
      fs.existsSync(path.join(stateDir, "req_old_unconfirmed.json")),
      true,
      "delivery_unconfirmed record must NEVER be pruned"
    );
    console.log("[PASS] 7. Terminal-only retention pruning preserves delivery_unconfirmed");

    // -----------------------------------------------------------------------
    // Suite 8 (v0.3.1): Idempotency conflict, batch wrapper rejection, unconfirmed exit-0 receipt
    // -----------------------------------------------------------------------
    // 8a. Same request_id with different message / thread / advisory_mode must fail with conflict
    await assert.rejects(
      () =>
        client.callTool("codex_dispatch", {
          thread: THREAD_GIT,
          message: "完全不同的新任务",
          request_id: "req_review_1",
          advisory_mode: "readonly_review",
        }),
      /Idempotency conflict/i
    );
    await assert.rejects(
      () =>
        client.callTool("codex_dispatch", {
          thread: THREAD_REPLAY,
          message: "请只读审查仓库安全风险",
          request_id: "req_review_1",
          advisory_mode: "readonly_review",
        }),
      /Idempotency conflict/i
    );
    await assert.rejects(
      () =>
        client.callTool("codex_dispatch", {
          thread: THREAD_GIT,
          message: "请只读审查仓库安全风险",
          request_id: "req_review_1",
          advisory_mode: "implement",
        }),
      /Idempotency conflict/i
    );

    // 8b. Reject .cmd / .bat CODEX_EXE (no shell: true execution)
    const fakeBatch = path.join(tmpRoot, "bad-codex.cmd");
    fs.writeFileSync(fakeBatch, "@echo off\r\necho should never run\r\n", "utf8");
    const batchClient = new McpClient({ CODEX_EXE: fakeBatch });
    try {
      await batchClient.request("initialize", { protocolVersion: "2024-11-05" });
      await assert.rejects(
        () =>
          batchClient.callTool("codex_dispatch", {
            thread: THREAD_GIT,
            message: "test & whoami",
            request_id: "req_batch_reject",
          }),
        /Refusing to execute Windows batch wrapper/i
      );
      assert.equal(
        fs.existsSync(path.join(stateDir, "req_batch_reject.json")),
        false,
        "Rejected batch wrapper must not leave pending state"
      );
    } finally {
      await batchClient.close();
    }

    // 8c. Exit 0 with unrecognized stdout or mismatched thread UUID -> delivery_unconfirmed, claimable via task tag
    const badReceiptJs = path.join(tmpRoot, "mock-bad-receipt.mjs");
    fs.writeFileSync(
      badReceiptJs,
      `console.log("Queued message 01a24f88-0000-7000-8000-000000000001 for thread 00000000-0000-0000-0000-000000000000.");\n`,
      "utf8"
    );
    const badReceiptClient = new McpClient({ CODEX_EXE: badReceiptJs });
    try {
      await badReceiptClient.request("initialize", { protocolVersion: "2024-11-05" });
      const dBad = await badReceiptClient.callTool("codex_dispatch", {
        thread: THREAD_GIT,
        message: "测试不匹配回执",
        request_id: "req_bad_receipt_1",
      });
      assert.equal(dBad.ok, false);
      assert.equal(dBad.status, "delivery_unconfirmed");

      // If Codex Desktop still runs it, session log with task tag claims & completes it
      appendEvents(SESSION_GIT, [
        {
          timestamp: new Date().toISOString(),
          ordinal: 90,
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: "turn_bad_receipt_claimed",
            item: {
              type: "UserMessage",
              id: "u_bad_1",
              content: [{ type: "text", text: "测试不匹配回执\n\n[kt-task:req_bad_receipt_1]" }],
            },
          },
        },
        {
          timestamp: new Date().toISOString(),
          ordinal: 91,
          type: "event_msg",
          payload: {
            type: "task_complete",
            turn_id: "turn_bad_receipt_claimed",
            last_agent_message: "已通过任务标签认领完成。",
            duration_ms: 800,
          },
        },
      ]);

      const rClaimed = await badReceiptClient.callTool("codex_result", {
        request_id: "req_bad_receipt_1",
      });
      assert.equal(rClaimed.status, "completed");
      assert.equal(rClaimed.turn_id, "turn_bad_receipt_claimed");
      assert.equal(rClaimed.final_message, "已通过任务标签认领完成。");
    } finally {
      await badReceiptClient.close();
    }
    console.log("[PASS] 8. v0.3.1 idempotency conflict, batch wrapper rejection, and receipt verification");

    // -----------------------------------------------------------------------
    // Suite 9 (v0.4.0): Edge-case replay fixture (approval_denied, turn_cancelled, reconnect, log rotation)
    // -----------------------------------------------------------------------
    const THREAD_EDGE = "01a24f00-0000-7000-8000-000000000003";
    const edgeDirOld = path.join(codexHome, "sessions", "2026", "12", "07");
    const edgeFileOld = path.join(edgeDirOld, `rollout-2026-12-07T15-00-00-${THREAD_EDGE}.jsonl`);
    fs.copyFileSync(EDGE_FIXTURE, edgeFileOld);

    fs.appendFileSync(
      path.join(codexHome, "session_index.jsonl"),
      JSON.stringify({
        id: THREAD_EDGE,
        thread_name: "边界回放线程",
        updated_at: "2026-12-07T07:02:05.000Z",
      }) + "\n",
      "utf8"
    );

    const sEdgeReject = await client.callTool("codex_status", {
      thread: THREAD_EDGE,
      turn_id: "turn_approval_rejected",
    });
    assert.equal(sEdgeReject.status, "aborted");
    assert.ok(sEdgeReject.latest_update.includes("rejected"));

    const sEdgeCancel = await client.callTool("codex_status", {
      thread: THREAD_EDGE,
      turn_id: "turn_user_cancelled",
    });
    assert.equal(sEdgeCancel.status, "aborted");

    const rEdgeReconnect = await client.callTool("codex_result", {
      thread: THREAD_EDGE,
      turn_id: "turn_reconnect_ok",
    });
    assert.equal(rEdgeReconnect.status, "completed");
    assert.equal(rEdgeReconnect.observed.commands_executed_count, 1, "Reconnected duplicate cmd must dedupe");
    assert.equal(rEdgeReconnect.delivery.status, "parsed");

    // Simulate log rotation: newer rollout file for same THREAD_EDGE in next day's folder
    const edgeDirNew = path.join(codexHome, "sessions", "2026", "12", "08");
    fs.mkdirSync(edgeDirNew, { recursive: true });
    const edgeFileNew = path.join(edgeDirNew, `rollout-2026-12-08T00-01-00-${THREAD_EDGE}.jsonl`);
    const futureTime = new Date(Date.now() + 5000);
    fs.writeFileSync(
      edgeFileNew,
      [
        JSON.stringify({
          timestamp: "2026-12-08T00:01:00.000Z",
          ordinal: 1,
          type: "session_meta",
          payload: { id: THREAD_EDGE, cwd: "C:\\workspace\\edge-demo" },
        }),
        JSON.stringify({
          timestamp: "2026-12-08T00:01:05.000Z",
          ordinal: 2,
          type: "event_msg",
          payload: {
            type: "task_complete",
            turn_id: "turn_after_rotation",
            last_agent_message: "日志轮转后的最新结果。",
            duration_ms: 500,
          },
        }),
      ].join("\n") + "\n",
      "utf8"
    );
    fs.utimesSync(edgeFileNew, futureTime, futureTime);

    const rRotated = await client.callTool("codex_result", { thread: THREAD_EDGE });
    assert.equal(rRotated.turn_id, "turn_after_rotation");
    assert.equal(rRotated.final_message, "日志轮转后的最新结果。");
    console.log("[PASS] 9. v0.4.0 edge-case replay (approval_denied, cancel, reconnect, log rotation)");

    // -----------------------------------------------------------------------
    // Suite 10 (v0.4.0): --doctor --json five redacted checks
    // -----------------------------------------------------------------------
    const mockMcpCfgPath = path.join(tmpRoot, "mcp_config.json");
    fs.writeFileSync(
      mockMcpCfgPath,
      JSON.stringify({
        mcpServers: {
          "codex-desktop": {
            command: "node",
            args: [SERVER_PATH],
            env: { SECRET_TOKEN: "super-secret-value-123" },
            disabled: false,
          },
        },
      }),
      "utf8"
    );
    const doctorMockCli = path.join(tmpRoot, "doctor-mock-cli.mjs");
    fs.writeFileSync(
      doctorMockCli,
      `const a = process.argv.slice(2);
if (a.includes("--version")) { console.log("codex-cli 0.174.0-mock"); process.exit(0); }
if (a[0] === "queue" && a.includes("--help")) { console.log("Usage: codex queue"); process.exit(0); }
process.exit(1);
`,
      "utf8"
    );

    const doctorRaw = execFileSync(process.execPath, [SERVER_PATH, "--doctor", "--json"], {
      encoding: "utf8",
      env: {
        ...process.env,
        CODEX_HOME: codexHome,
        CODEX_EXE: doctorMockCli,
        CODEX_BRIDGE_STATE_DIR: stateDir,
        CODEX_BRIDGE_STATE_PATH: legacyStatePath,
        MCP_CONFIG_PATH: mockMcpCfgPath,
      },
    });
    const doctor = JSON.parse(doctorRaw);
    assert.equal(doctor.version, "1.1.3");
    assert.equal(doctor.redacted, true);
    assert.ok(doctor.checks.environment);
    assert.ok(doctor.checks.queue_capability);
    assert.ok(doctor.checks.event_observability);
    assert.ok(doctor.checks.state_health);
    assert.ok(doctor.checks.mcp_config);
    assert.equal(doctor.checks.environment.status, "ok");
    assert.equal(doctor.checks.queue_capability.status, "ok");
    assert.equal(doctor.checks.event_observability.status, "ok");
    assert.equal(doctor.checks.mcp_config.status, "ok");
    assert.equal(doctor.checks.mcp_config.details.env_vars_configured_count, 1);

    // Strict redaction assertions: NO paths, NO secret env values, NO thread names
    assert.equal(doctorRaw.includes(tmpRoot), false, "Doctor output must NOT leak tmpRoot path");
    assert.equal(doctorRaw.includes("super-secret-value-123"), false, "Doctor output must NOT leak env values");
    assert.equal(doctorRaw.includes("边界回放线程"), false, "Doctor output must NOT leak thread names");
    console.log("[PASS] 10. v0.4.0 --doctor --json five redacted checks");

    // -----------------------------------------------------------------------
    // Suite 11 (v1.1.0): kt-delivery-v1 narrow trailing json fallback & precedence
    // -----------------------------------------------------------------------
    appendEvents(SESSION_GIT, [
      {
        timestamp: new Date().toISOString(),
        ordinal: 110,
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn_v11_fallback_ok",
          last_agent_message:
            '已完成修改。\n\n```json\n{\n  "type": "kt-delivery-v1",\n  "plan_revision": "r3",\n  "changed_files": ["a.js"],\n  "checks": [{"name": "build", "cmd": "npm run build", "status": "passed"}],\n  "blockers": []\n}\n```\n  ',
          duration_ms: 500,
        },
      },
      {
        timestamp: new Date().toISOString(),
        ordinal: 111,
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn_v11_plain_json",
          last_agent_message: '示例配置如下：\n\n```json\n{"port": 8080, "debug": true}\n```',
          duration_ms: 400,
        },
      },
      {
        timestamp: new Date().toISOString(),
        ordinal: 112,
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn_v11_conflict_markers",
          last_agent_message:
            '```json\n{"type": "kt-delivery-v1", "format": "other-v2", "changed_files": []}\n```',
          duration_ms: 400,
        },
      },
      {
        timestamp: new Date().toISOString(),
        ordinal: 113,
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn_v11_fence_precedence",
          last_agent_message:
            '```kt-delivery-v1\n{broken\n```\n\n```json\n{"type": "kt-delivery-v1", "changed_files": []}\n```',
          duration_ms: 400,
        },
      },
      {
        timestamp: new Date().toISOString(),
        ordinal: 114,
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn_v11_two_json_blocks",
          last_agent_message:
            '示例配置：\n```json\n{"example": 1}\n```\n\n最终交付：\n```json\n{"type": "kt-delivery-v1", "changed_files": ["x.js"], "checks": [], "blockers": []}\n```\n',
          duration_ms: 400,
        },
      },
      {
        timestamp: new Date().toISOString(),
        ordinal: 115,
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn_v11_inline_backticks",
          last_agent_message:
            '提示：请不要写成行内 ```json\n{"type": "kt-delivery-v1", "changed_files": []}\n```',
          duration_ms: 400,
        },
      },
    ]);

    const rFallbackOk = await client.callTool("codex_result", {
      thread: THREAD_GIT,
      turn_id: "turn_v11_fallback_ok",
    });
    assert.equal(rFallbackOk.delivery.status, "parsed");
    assert.equal(rFallbackOk.delivery.matched_via, "json_type_fallback");
    assert.equal(rFallbackOk.delivery.data.plan_revision, "r3");
    assert.deepEqual(rFallbackOk.delivery.missing_keys, []);
    assert.deepEqual(
      rFallbackOk.delivery.unknown_keys,
      [],
      "Fallback marker keys (type/format) must not appear in unknown_keys"
    );

    const rPlainJson = await client.callTool("codex_result", {
      thread: THREAD_GIT,
      turn_id: "turn_v11_plain_json",
    });
    assert.equal(rPlainJson.delivery.status, "missing", "Plain trailing json must not be invalid");

    const rConflictMarkers = await client.callTool("codex_result", {
      thread: THREAD_GIT,
      turn_id: "turn_v11_conflict_markers",
    });
    assert.equal(rConflictMarkers.delivery.status, "invalid");
    assert.equal(rConflictMarkers.delivery.matched_via, "json_type_fallback");

    const rFencePrecedence = await client.callTool("codex_result", {
      thread: THREAD_GIT,
      turn_id: "turn_v11_fence_precedence",
    });
    assert.equal(rFencePrecedence.delivery.status, "invalid");
    assert.equal(
      rFencePrecedence.delivery.matched_via,
      "fence",
      "Broken standard kt-delivery-v1 fence must NOT fall back to json block"
    );

    const rTwoJson = await client.callTool("codex_result", {
      thread: THREAD_GIT,
      turn_id: "turn_v11_two_json_blocks",
    });
    assert.equal(rTwoJson.delivery.status, "parsed", "Earlier plain json block must not break trailing delivery json block");
    assert.equal(rTwoJson.delivery.matched_via, "json_type_fallback");
    assert.deepEqual(rTwoJson.delivery.data.changed_files, ["x.js"]);

    const rInlineBackticks = await client.callTool("codex_result", {
      thread: THREAD_GIT,
      turn_id: "turn_v11_inline_backticks",
    });
    assert.equal(rInlineBackticks.delivery.status, "missing", "Inline ```json must NOT be parsed as fenced block");
    const backticks = "```";
    const trailingDelivery = [backticks + "json", '{"type":"kt-delivery-v1","plan_revision":"actual"}', backticks];
    const deliveryCases = [
      ...["````", "~~~"].map((outer) => ({
        message: [
          outer + "markdown example",
          backticks + "kt-delivery-v1",
          '{"plan_revision":"example"}',
          backticks,
          outer,
          ...trailingDelivery,
        ].join("\n"),
        status: "parsed",
      })),
      ...["   ", true].map((name) => ({
        message: [
          backticks + "kt-delivery-v1",
          JSON.stringify({ checks: [{ status: "passed", name, cmd: " " }] }),
          backticks,
        ].join("\n"),
        status: "invalid",
      })),
    ];
    for (const [i, fixture] of deliveryCases.entries()) {
      const turnId = "turn_delivery_boundary_" + i;
      appendEvents(SESSION_GIT, [{
        timestamp: new Date().toISOString(),
        type: "event_msg",
        payload: { type: "task_complete", turn_id: turnId, last_agent_message: fixture.message },
      }]);
      const result = await client.callTool("codex_result", { thread: THREAD_GIT, turn_id: turnId });
      assert.equal(result.delivery.status, fixture.status);
      if (fixture.status === "parsed") {
        assert.equal(result.delivery.data.plan_revision, "actual");
        assert.equal(result.delivery.matched_via, "json_type_fallback");
        assert.deepEqual(result.delivery.missing_keys, ["changed_files", "checks", "blockers"]);
        assert.deepEqual(result.delivery.unknown_keys, []);
      }
    }

    // v1.1.3 delivery schema drift diagnostics (missing_keys / unknown_keys)
    appendEvents(SESSION_GIT, [
      {
        timestamp: new Date().toISOString(),
        ordinal: 116,
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn_v113_delivery_drift",
          last_agent_message:
            '```kt-delivery-v1\n{"plan_revision":"r4","loopback_suites_passed":4,"cooldown_stage":"RateLimitCooldown"}\n```',
          duration_ms: 300,
        },
      },
      {
        timestamp: new Date().toISOString(),
        ordinal: 117,
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn_v113_delivery_explicit_empty",
          last_agent_message:
            '```kt-delivery-v1\n{"changed_files":[],"checks":[],"blockers":[]}\n```',
          duration_ms: 300,
        },
      },
    ]);
    const rDrift = await client.callTool("codex_result", {
      thread: THREAD_GIT,
      turn_id: "turn_v113_delivery_drift",
    });
    assert.equal(rDrift.delivery.status, "parsed");
    assert.deepEqual(rDrift.delivery.missing_keys, ["changed_files", "checks", "blockers"]);
    assert.deepEqual(rDrift.delivery.unknown_keys, ["loopback_suites_passed", "cooldown_stage"]);

    const rExplicitEmpty = await client.callTool("codex_result", {
      thread: THREAD_GIT,
      turn_id: "turn_v113_delivery_explicit_empty",
    });
    assert.equal(rExplicitEmpty.delivery.status, "parsed");
    assert.deepEqual(rExplicitEmpty.delivery.missing_keys, []);
    assert.deepEqual(rExplicitEmpty.delivery.unknown_keys, []);
    console.log("[PASS] 11. Delivery fallback, nested examples, check validation, and key diagnostics");

    // -----------------------------------------------------------------------
    // Suite 12 (v1.1.0): expected_cwd pre-queue guardrail & idempotency interaction
    // -----------------------------------------------------------------------
    const THREAD_NO_LOG = "01a24f00-0000-7000-8000-000000000099";
    fs.appendFileSync(
      path.join(codexHome, "session_index.jsonl"),
      JSON.stringify({
        id: THREAD_NO_LOG,
        thread_name: "最新无日志线程",
        updated_at: "2026-12-08T09:00:00.000Z",
      }) + "\n",
      "utf8"
    );

    const callsBeforeGuardRejections = readMockCalls();
    // Mismatched expected_cwd must reject BEFORE Phase 1 without polluting request_id
    await assert.rejects(
      () =>
        client.callTool("codex_dispatch", {
          thread: THREAD_GIT,
          message: "验证目录护栏",
          request_id: "req_cwd_guard_1",
          expected_cwd: "C:\\wrong\\directory",
        }),
      /CWD mismatch/i
    );
    assert.equal(
      fs.existsSync(path.join(stateDir, "req_cwd_guard_1.json")),
      false,
      "Rejected expected_cwd must not persist request_id"
    );

    // Missing cwd (has_session_file: false) must reject without polluting request_id
    await assert.rejects(
      () =>
        client.callTool("codex_dispatch", {
          thread: THREAD_NO_LOG,
          message: "验证无日志目录",
          request_id: "req_cwd_guard_1",
          expected_cwd: gitRepoDir,
        }),
      /Cannot verify expected_cwd/i
    );
    assert.equal(fs.existsSync(path.join(stateDir, "req_cwd_guard_1.json")), false);

    // Relative path must reject
    await assert.rejects(
      () =>
        client.callTool("codex_dispatch", {
          thread: THREAD_GIT,
          message: "相对路径测试",
          request_id: "req_cwd_guard_1",
          expected_cwd: "relative\\path",
        }),
      /must be an absolute Windows path/i
    );

    // Explicit empty string, whitespace, or null expected_cwd MUST be rejected (not bypassed)
    for (const badVal of ["", "   ", null]) {
      await assert.rejects(
        () =>
          client.callTool("codex_dispatch", {
            thread: THREAD_GIT,
            message: "空目录测试",
            request_id: "req_cwd_guard_1",
            expected_cwd: badVal,
          }),
        /non-empty absolute path/i
      );
      assert.equal(fs.existsSync(path.join(stateDir, "req_cwd_guard_1.json")), false);
    }

    assert.equal(readMockCalls(), callsBeforeGuardRejections, "Rejected directory guards must not invoke the CLI");

    // Drive root & UNC root normalization checks
    const THREAD_DRIVE_ROOT = "01a24f00-0000-7000-8000-0000000000a1";
    const THREAD_UNC_ROOT = "01a24f00-0000-7000-8000-000000000092";
    fs.writeFileSync(
      path.join(sessionsDir, `rollout-2026-12-07T14-06-00-${THREAD_DRIVE_ROOT.toUpperCase()}.jsonl`),
      JSON.stringify({ timestamp: "2026-12-07T06:06:00.000Z", ordinal: 1, type: "session_meta", payload: { id: THREAD_DRIVE_ROOT, cwd: "E:\\" } }) + "\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(sessionsDir, `rollout-2026-12-07T14-07-00-${THREAD_UNC_ROOT}.jsonl`),
      JSON.stringify({ timestamp: "2026-12-07T06:07:00.000Z", ordinal: 1, type: "session_meta", payload: { id: THREAD_UNC_ROOT, cwd: "\\\\FileServer\\Projects\\" } }) + "\n",
      "utf8"
    );
    fs.appendFileSync(
      path.join(codexHome, "session_index.jsonl"),
      [
        JSON.stringify({ id: THREAD_DRIVE_ROOT, thread_name: "盘符根线程", updated_at: "2026-12-07T06:06:00.000Z" }),
        JSON.stringify({ id: THREAD_UNC_ROOT, thread_name: "UNC根线程", updated_at: "2026-12-07T06:07:00.000Z" }),
      ].join("\n") + "\n",
      "utf8"
    );
    const dDriveOk = await client.callTool("codex_dispatch", {
      thread: THREAD_DRIVE_ROOT,
      message: "盘符根匹配",
      request_id: "req_cwd_drive_root",
      expected_cwd: "e:/",
    });
    assert.equal(dDriveOk.ok, true);
    const driveListed = await client.callTool("codex_list_threads", {
      query: THREAD_DRIVE_ROOT,
      require_session_file: true,
    });
    assert.equal(driveListed.threads[0].cwd, "E:\\");
    const dUncOk = await client.callTool("codex_dispatch", {
      thread: THREAD_UNC_ROOT,
      message: "UNC根匹配",
      request_id: "req_cwd_unc_root",
      expected_cwd: "//fileserver/projects",
    });
    assert.equal(dUncOk.ok, true);

    // Reuse same request_id with normalized case + trailing slash -> succeeds
    const dCwdOk = await client.callTool("codex_dispatch", {
      thread: THREAD_GIT,
      message: "验证目录护栏",
      request_id: "req_cwd_guard_1",
      expected_cwd: gitRepoDir.toUpperCase() + "\\",
    });
    assert.equal(dCwdOk.ok, true);

    // Idempotent replay with same request_id does NOT re-check expected_cwd
    const dCwdReplay = await client.callTool("codex_dispatch", {
      thread: THREAD_GIT,
      message: "验证目录护栏",
      request_id: "req_cwd_guard_1",
      expected_cwd: "Z:\\ignored\\on\\replay",
    });
    assert.equal(dCwdReplay.idempotent_replay, true);
    assert.equal(dCwdReplay.dispatch_id, dCwdOk.dispatch_id);
    console.log("[PASS] 12. v1.1.1 expected_cwd guardrail (empty/null reject, drive/UNC root, reuse)");

    // -----------------------------------------------------------------------
    // Suite 13 (v1.1.0): require_session_file filters BEFORE limit
    // -----------------------------------------------------------------------
    const listAllTop1 = await client.callTool("codex_list_threads", { limit: 1 });
    assert.equal(listAllTop1.scope, "local_session_index");
    assert.equal(listAllTop1.filtered_out_without_session_file, 0);
    assert.equal(listAllTop1.hint, undefined);
    assert.equal(listAllTop1.threads[0].thread_id, THREAD_NO_LOG);
    assert.equal(listAllTop1.threads[0].has_session_file, false);

    const listFilteredTop1 = await client.callTool("codex_list_threads", {
      limit: 1,
      require_session_file: true,
    });
    assert.equal(listFilteredTop1.scope, "local_session_index");
    assert.equal(listFilteredTop1.filtered_out_without_session_file >= 1, true);
    assert.equal(listFilteredTop1.threads.length, 1, "Must filter BEFORE limit, not return empty");
    assert.equal(listFilteredTop1.threads[0].has_session_file, true);
    assert.notEqual(listFilteredTop1.threads[0].thread_id, THREAD_NO_LOG);

    // v1.1.3 empty-result hints: distinguish missing rollout log vs no local index match
    const listFilteredOutOnly = await client.callTool("codex_list_threads", {
      query: THREAD_NO_LOG,
      require_session_file: true,
    });
    assert.equal(listFilteredOutOnly.scope, "local_session_index");
    assert.equal(listFilteredOutOnly.returned, 0);
    assert.equal(listFilteredOutOnly.total_matched, 0);
    assert.equal(listFilteredOutOnly.filtered_out_without_session_file, 1);
    assert.match(listFilteredOutOnly.hint, /rollout log file/i);

    const listNoMatch = await client.callTool("codex_list_threads", {
      query: "nonexistent-cloud-chat-title-xyz",
      require_session_file: true,
    });
    assert.equal(listNoMatch.scope, "local_session_index");
    assert.equal(listNoMatch.returned, 0);
    assert.equal(listNoMatch.total_matched, 0);
    assert.equal(listNoMatch.filtered_out_without_session_file, 0);
    assert.match(listNoMatch.hint, /local Codex session index/i);
    const statTrace = path.join(tmpRoot, "session-stat-trace.txt");
    const statProbe = path.join(tmpRoot, "session-stat-probe.mjs");
    fs.writeFileSync(statTrace, "");
    fs.writeFileSync(statProbe, `
import fs from "node:fs";
import path from "node:path";
const sessions = path.join(process.env.CODEX_HOME, "sessions") + path.sep;
const originalStat = fs.statSync;
fs.statSync = function (file, ...args) {
  if (typeof file === "string" && file.startsWith(sessions) && file.endsWith(".jsonl")) {
    fs.appendFileSync(${JSON.stringify(statTrace)}, file + "\\n");
  }
  return originalStat.call(fs, file, ...args);
};
`);
    const probe = new McpClient({}, ["--import", pathToFileURL(statProbe).href]);
    try {
      // The newest thread has no file, so unfiltered top 1 needs no log stat at all.
      const top = await probe.callTool("codex_list_threads", { limit: 1 });
      assert.equal(top.threads[0].thread_id, THREAD_NO_LOG);
      assert.equal(fs.readFileSync(statTrace, "utf8"), "", "Unfiltered top 1 must not stat other threads' logs");
    } finally {
      await probe.close();
    }
    console.log("[PASS] 13. Session filtering precedes limit and small unfiltered requests skip unrelated stats");

    // -----------------------------------------------------------------------
    // Suite 14 (v1.1.0): codex_result early return on waiting_approval & wait_timed_out bounds
    // -----------------------------------------------------------------------
    appendEvents(SESSION_GIT, [
      {
        timestamp: new Date().toISOString(),
        ordinal: 120,
        type: "event_msg",
        payload: {
          type: "exec_approval_request",
          turn_id: "turn_v11_wait_approval",
          reason: "Approve deployment script",
        },
      },
      {
        timestamp: new Date().toISOString(),
        ordinal: 121,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "turn_v11_running",
          item: {
            type: "AgentMessage",
            id: "comm_v11_run",
            phase: "commentary",
            content: [{ type: "Text", text: "正在编译后端模块" }],
          },
        },
      },
    ]);

    // waiting_approval must return IMMEDIATELY (not sleep 5s) and NOT set wait_timed_out
    const t0 = Date.now();
    const rWaitApproval = await client.callTool("codex_result", {
      thread: THREAD_GIT,
      turn_id: "turn_v11_wait_approval",
      wait_seconds: 5,
    });
    const waitApprovalMs = Date.now() - t0;
    assert.equal(rWaitApproval.status, "waiting_approval");
    assert.equal(rWaitApproval.wait_timed_out, undefined);
    assert.ok(waitApprovalMs < 2000, `Expected immediate return on waiting_approval, took ${waitApprovalMs}ms`);
    assert.ok(rWaitApproval.latest_update.includes("Approve deployment script"));

    // running with wait_seconds: 0 -> NO wait_timed_out, includes latest_update
    const rRunZero = await client.callTool("codex_result", {
      thread: THREAD_GIT,
      turn_id: "turn_v11_running",
      wait_seconds: 0,
    });
    assert.equal(rRunZero.status, "running");
    assert.equal(rRunZero.wait_timed_out, undefined);
    assert.equal(rRunZero.latest_update, "正在编译后端模块");

    // running with wait_seconds: 1 -> expires -> wait_timed_out: true
    const rRunTimedOut = await client.callTool("codex_result", {
      thread: THREAD_GIT,
      turn_id: "turn_v11_running",
      wait_seconds: 1,
    });
    assert.equal(rRunTimedOut.status, "running");
    assert.equal(rRunTimedOut.wait_timed_out, true);
    assert.equal(rRunTimedOut.latest_update, "正在编译后端模块");

    // delivery_unconfirmed with wait_seconds: 3 -> IMMEDIATE return (<1.5s), NO wait_timed_out
    const tUnconf = Date.now();
    const rUnconfWait = await client.callTool("codex_result", {
      request_id: "req_legacy_unconfirmed",
      wait_seconds: 3,
    });
    const unconfMs = Date.now() - tUnconf;
    assert.equal(rUnconfWait.status, "delivery_unconfirmed");
    assert.equal(rUnconfWait.wait_timed_out, undefined);
    assert.ok(unconfMs < 1500, `Expected immediate return on delivery_unconfirmed, took ${unconfMs}ms`);

    // observation degraded with wait_seconds: 3 -> IMMEDIATE return (<1.5s), NO wait_timed_out
    const bak2 = SESSION_GIT + ".bak2";
    fs.renameSync(SESSION_GIT, bak2);
    const tDegraded = Date.now();
    const rDegradedWait = await client.callTool("codex_result", {
      dispatch_id: dCwdOk.dispatch_id,
      wait_seconds: 3,
    });
    const degradedMs = Date.now() - tDegraded;
    fs.renameSync(bak2, SESSION_GIT);
    assert.equal(rDegradedWait.observation_status, "degraded");
    assert.equal(rDegradedWait.wait_timed_out, undefined);
    assert.ok(degradedMs < 1500, `Expected immediate return on degraded observation, took ${degradedMs}ms`);

    // dispatching record must NOT set wait_timed_out even if wait_seconds expires
    fs.writeFileSync(
      path.join(stateDir, "req_still_dispatching.json"),
      JSON.stringify({
        schema_version: 2,
        dispatch_id: "pending:req_still_dispatching",
        request_id: "req_still_dispatching",
        thread_id: THREAD_GIT,
        thread_name: "Git审阅线程",
        task_tag: "[kt-task:req_still_dispatching]",
        message: "still dispatching",
        baseline_line: 999,
        dispatched_at: new Date().toISOString(),
        delivery_state: "dispatching",
        last_known_status: "dispatching",
        turn_id: null,
      }),
      "utf8"
    );
    const rDispatchingWait = await client.callTool("codex_result", {
      request_id: "req_still_dispatching",
      wait_seconds: 1,
    });
    assert.equal(rDispatchingWait.status, "dispatching");
    assert.equal(rDispatchingWait.wait_timed_out, undefined, "dispatching must NOT set wait_timed_out");

    // A completion first observed on the deadline poll takes precedence over the timeout flag.
    appendEvents(SESSION_GIT, [
      {
        timestamp: new Date().toISOString(),
        ordinal: 130,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "turn_v11_mid_complete",
          item: { type: "AgentMessage", id: "c_mid_1", phase: "commentary", content: [{ type: "Text", text: "即将完成" }] },
        },
      },
    ]);
    setTimeout(() => {
      appendEvents(SESSION_GIT, [
        {
          timestamp: new Date().toISOString(),
          ordinal: 131,
          type: "event_msg",
          payload: {
            type: "task_complete",
            turn_id: "turn_v11_mid_complete",
            last_agent_message: "等待期间顺利完成。",
            duration_ms: 600,
          },
        },
      ]);
    }, 500);
    const completeStartedAt = performance.now();
    const rMidComplete = await client.callTool("codex_result", {
      thread: THREAD_GIT,
      turn_id: "turn_v11_mid_complete",
      wait_seconds: 1,
    });
    assert.ok(performance.now() - completeStartedAt >= 900, "Completion should be observed on the deadline poll");
    assert.equal(rMidComplete.status, "completed");
    assert.equal(rMidComplete.wait_timed_out, undefined);
    assert.equal(rMidComplete.final_message, "等待期间顺利完成。");

    // An approval first observed on the deadline poll also takes precedence over the timeout flag.
    appendEvents(SESSION_GIT, [
      {
        timestamp: new Date().toISOString(),
        ordinal: 132,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "turn_v11_mid_approval",
          item: { type: "AgentMessage", id: "c_mid_2", phase: "commentary", content: [{ type: "Text", text: "准备请求审批" }] },
        },
      },
    ]);
    setTimeout(() => {
      appendEvents(SESSION_GIT, [
        {
          timestamp: new Date().toISOString(),
          ordinal: 133,
          type: "event_msg",
          payload: {
            type: "exec_approval_request",
            turn_id: "turn_v11_mid_approval",
            reason: "Approve hotfix",
          },
        },
      ]);
    }, 500);
    const tMidApp = Date.now();
    const rMidApproval = await client.callTool("codex_result", {
      thread: THREAD_GIT,
      turn_id: "turn_v11_mid_approval",
      wait_seconds: 1,
    });
    const midAppMs = Date.now() - tMidApp;
    assert.equal(rMidApproval.status, "waiting_approval");
    assert.equal(rMidApproval.wait_timed_out, undefined);
    assert.ok(midAppMs >= 900, "Approval should be observed on the deadline poll");
    console.log("[PASS] 14. v1.1.1 codex_result early return, mid-wait transitions, & wait_timed_out bounds");

    console.log("\nALL 15 VERIFICATION SUITES (0..14) PASSED!");
  } finally {
    if (client) await client.close().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error("VERIFICATION FAILED:", err);
  process.exit(1);
});
