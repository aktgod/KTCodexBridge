---
name: codex-collab
description: 仅当用户明确点名与 Codex（或 ChatGPT 桌面端）协作时激活。通过 KTCodexBridge MCP（codex-desktop）在 Antigravity 与 Codex Desktop 之间进行双端协同：支持全栈分工、只读代码审计、独立脚本/单测编写与第二意见交叉验证。
---

# Antigravity ↔ Codex Desktop 通用双端协作技能

## 1. 触发与分流
- **点名触发**：仅在用户明确要求与 Codex / ChatGPT 桌面端协作时激活；平时常规开发不自动外包，不干扰右侧其他聊天。
- **体量分流**：几行小修或查文件默认本地直接完成；但只要用户明确要求跨端执行（如指定审计、第二意见或派给 Codex），即按指令派发。

## 2. 绑定与派发
- **UUID 绑定与目录护栏**：首次调用 `codex_list_threads(require_session_file: true)` 核对 `cwd` 与 `thread_id`，之后派发一律传 `thread_id`（UUID），并在新派发时用任务预期目录填 `expected_cwd`（严格比对线程根目录，避免跨目录错位；默认不传 `resume: true`，避免微软商店版 local daemon 警告）。协作项目优先直接在 Git 仓库根目录开发，便于 `git diff` 逐行验收；非 Git 目录则用文件清单 + 编译/测试夹具验收。
- **幂等与冻结**：
  - 每次新任务生成唯一 `request_id`；超时重试必须**冻结原 `request_id`、原载荷与规格版本**。
  - 桥接幂等校验比对 `thread`、去首尾空白的 `message` 与 `advisory_mode`（修改 `resume` 或 `check_workspace_status` 不会重新入队）。遇 `Idempotency conflict` 先核对原请求，**严禁随手换新 ID 绕过**。
  - 派发前记录工作区基线（如 `git status`）；确认上一请求已终止后，才可换新 `request_id` 发起返工。
- **规格传递**：Codex 能读到同一版本时落盘规格文件（如 `docs/specs/<feature>.md`）并传路径 + `plan_revision` + 3～5 行核心边界；读不到时直接内联。跨端共用的魔法字符串（如 Stage 枚举、事件名、序列化值）必须在共享契约或类型定义中写死，并在验收时用共用夹具核对。
- **只读与所有权边界**：
  - `advisory_mode: "readonly_review"` 会自动附加禁写前缀，但 `enforcement: "advisory"` 仅为行为约定，仍需在提示词中声明禁写并可辅以 `check_workspace_status: true`（注：`status/result` 认领回合时会更新桥接本地状态，不改项目仓库）。
  - 并行开发时严格隔离目录所有权（前端归 Antigravity、后端归 Codex）；共享配置与接口契约由 Antigravity 统一维护。

## 3. 五场景路由

| 场景 | `advisory_mode` | 关键参数与要点 |
| :--- | :--- | :--- |
| **全栈分工（默认）** | 先 `readonly_review` 后 `implement` | 先只读评审接口风险 → 定契约 → 派后端后并行写前端 → `codex_status` 抽查 → 联调验收 |
| **只读代码审计** | `readonly_review` | 开启 `check_workspace_status: true`，限定审查范围，按严重级别输出问题与位置 |
| **独立脚本 / 单测** | `implement` | 写清目标路径、输入输出契约与验收命令，完成后由 Antigravity 实测 |
| **第二意见 / 疑难 Debug** | `readonly_review` | 提供现象、日志与关键路径，要求独立诊断与反驳意见，不改代码 |
| **云端 ChatGPT 会话读取** | `readonly_review` | `codex_list_threads` 仅索引本机线程不含云端会话；正式交接优先落盘 `.md`，临时查阅手机/网页对话可派发本地 Codex 线程只读代查并摘要 |

## 4. 状态监控、异常处置与接管
- **统一恢复键**：`codex_dispatch` 遇 CLI 失败可能返回 MCP `isError`，回执不匹配可能返回 `ok: false` + `pending:<request_id>`；**所有未确认场景统一用原 `request_id` 调 `codex_status` / `codex_result`**。
- **长任务与分段等待**：优先按自然验收点拆成 2～5 分钟的聚焦批次（但不为拆而拆）；Antigravity 侧调用 `codex_result` 固定用 `wait_seconds: 90`（严禁超过 `120`，防止撞 180s MCP 客户端超时），若返回 `wait_timed_out: true` 则结合附带的 `latest_update` 继续下一段等待。
- **沉默不作重派依据**：`queued` 仅表示已入队；`delivery_unconfirmed`、`observation_status: "degraded"` 或 45 秒无新事件时保留最近状态继续复查（`codex_result` 在 `waiting_approval`、`delivery_unconfirmed` 或 `observation_status: "degraded"` 时会立即提前返回；尚未认领的 `queued` 会继续等待，直到状态变化或预算耗尽）。
- **审批与中止**：`waiting_approval` 立即提醒用户去右侧审阅点击；用户拒绝审批或 `aborted` / `failed` 时，读取 `abort_reason` / `error_detail` 向用户汇报，**拒批后不得自动重派**。
- **单边额度耗尽 / 接管清单（桥接无额度查询与取消接口）**：
  1. 另行确认原端已彻底停止；
  2. 盘点最后可见状态与未完成项；
  3. 明确移交写权限归属（无法确认原端已停时仅推进互不冲突的目录或只读工作，严禁双写）。

## 5. 验收与返工熔断
- **硬核验收清单**：`delivery` 是 Codex 自报，`observed` 仅是日志摘要（未匹配回合时计数为 0、`file_edits_observed` 为 `unknown`），`workspace_status_changed: "unchanged"` 只表示 Git 状态条目未变——**三者均不能单独替代验收**。收尾必须逐项核对：
  1. Git 仓库按约定目录执行 `git status --short -- <dir>`、`git diff --stat -- <dir>`（未暂存）与 `git diff --cached --stat -- <dir>`（已暂存），并另核未跟踪文件内容，防止越界或误归因并行改动（已有脏改动或同目录并行时需对照派发前基线或用独立 worktree）；非 Git 目录比较派发前后的文件基线，并核对编译/测试夹具结果；
  2. 必跑检查结果（`not_run` 或 `failed` 保留为待验收）；
  3. 未决 `blockers`。
- **返工熔断**：同一任务最多自动返工 **2 次**（按任务累计，换新 `request_id` 不重置）；第 2 次仍未通过、或验收标准不清/权限受阻时立即停止，汇总差异、失败检查与待决事项交由用户拍板。

## 6. 结构化回执格式（`kt-delivery-v1`）
需要结构化验收时，**直接把下述最小模板贴在派发消息末尾**，要求 Codex 显式保留 `changed_files`、`checks`、`blockers` 三个键（确实为空才写 `[]`，勿自行改名），并**明确强调代码块语言标识必须写 `kt-delivery-v1`，不要写成 `json`**（桥接从完整回复解析 `delivery`，标准围栏优先，无标准围栏时仅对末尾带精确 `type`/`format: "kt-delivery-v1"` 标记的 `json` 块做窄回退；`status: "parsed"` 时附带 `missing_keys`/`unknown_keys` 诊断，漏填标准字段可要求补交或直接走硬验收；返回的 `final_message` 默认上限 `12,000` 字符并在超长时标记 `truncated: true`，可传 `max_chars` 读取更多；`missing`/`invalid` 不影响回合状态）：

````markdown
```kt-delivery-v1
{
  "plan_revision": "r1",
  "changed_files": ["path/to/file"],
  "checks": [
    { "name": "unit", "cmd": "npm test", "status": "passed", "summary": "12 passed" },
    { "name": "e2e", "status": "not_run", "summary": "未配置本地数据库" }
  ],
  "blockers": []
}
```
````
- 枚举：`checks[].status` 仅允许 `passed` | `failed` | `not_run`（`not_run` 可省略 `cmd`）；`plan_revision` 可选。
