---
name: codex-collab
description: 仅当用户口头点名与 Codex（或 ChatGPT 桌面端）协作时激活。通过 KTCodexBridge MCP（codex-desktop）在 Antigravity 与 Codex Desktop 之间进行双端协同：支持全栈分工（Antigravity 规划/前端/验收 + Codex 后端实现与测试）、只读代码审计、独立脚本/单测编写、以及疑难问题第二意见交叉验证。
---

# Antigravity ↔ Codex Desktop 通用双端协作技能

> **触发原则**：仅在用户明确点名与 Codex / ChatGPT 桌面端协作时激活；平时常规开发不自动外包，也不干扰用户在右侧桌面端的日常聊天。

## 1. 会话绑定与基本纪律

1. **首次绑定用 `codex_list_threads`，派发一律用 UUID**：
   - 先调用 `codex_list_threads` 确认目标聊天的 `thread_id` 与工作目录 `cwd` 与当前项目一致。
   - 同名聊天必须核对 `thread_id`，之后所有派发直接传 UUID。
2. **使用唯一 `request_id`**：
   - 每次新任务生成新的 `request_id`（例如 `req_<feature>_<step>`）。
   - 超时重试**沿用原 `request_id`**（幂等防重发）；返工或新任务**必须换新 `request_id`**。
3. **长规格落盘，派发传路径**：
   - 复杂需求先在项目里写好规格文件（如 `docs/specs/<feature>.md`），`codex_dispatch` 只传简明任务单、规格路径、允许修改的目录和必跑测试。
4. **文件所有权隔离**：
   - 并行开发时严格隔离目录边界（如前端归 Antigravity、后端归 Codex）；共享配置和接口契约文件只由 Antigravity 统一维护，禁止两边同时改同一文件。

---

## 2. 四种协作场景路由

### 场景 A：全栈开发分工（默认）
- **分工**：Antigravity 负责规划、接口契约、前端实现、联调与最终验收；Codex 负责后端评审、后端实现与后端测试。
- **派发参数**：`advisory_mode: "implement"`。
- **流程**：
  1. 先派发只读评审（`advisory_mode: "readonly_review"`）让 Codex 审查现有后端与接口风险。
  2. 契约定稿后派发后端实现任务，拿到 `dispatch_id` 后 Antigravity **并行写前端**。
  3. 前端开发期间用轻量的 `codex_status` 抽查进度；完成后调 `codex_result(wait_seconds: 30)` 收取结果并做 `git diff` + 实测验收。

### 场景 B：只读代码审计 / Review
- **适用**：让 Codex 独立审计当前改动、安全风险、并发/边界缺陷。
- **派发参数**：`advisory_mode: "readonly_review"`，`check_workspace_status: true`。
- **提示词要点**：明确审查范围（如 `git diff` 或指定文件），要求按严重级别输出问题清单、文件路径与修复建议，严禁修改文件。

### 场景 C：独立脚本 / 单测 / 自动化工具
- **适用**：补全单元测试、写数据清洗/压测/迁移脚本等独立成块任务。
- **派发参数**：`advisory_mode: "implement"`。
- **提示词要点**：写清目标文件路径、输入输出契约、验收命令；完成后由 Antigravity 运行测试验收。

### 场景 D：第二意见 / 疑难 Debug 交叉验证
- **适用**：疑难根因排查、架构方案取舍、双模型交叉核验。
- **派发参数**：`advisory_mode: "readonly_review"`。
- **提示词要点**：提供现象、关键日志和涉及文件路径，要求给出独立诊断与反驳意见，不改代码。

---

## 3. 要求 Codex 附带标准 `kt-delivery-v1` 回执

在需要结构化验收的任务末尾，附上以下回执格式要求（`codex_result` 会自动解析到 `delivery` 字段，同时保留 `final_message` 原文）：

````markdown
请在最终回复末尾附带如下 JSON 代码块（仅填写实际发生的改动与实际运行过的检查，未运行请标 `not_run`）：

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

---

## 4. 异常状态处置规则

| 状态 | 处置方式 |
| :--- | :--- |
| `delivery_unconfirmed` | **绝不盲目自动重发**。先用 `codex_status` / `codex_result` 观察是否已被桌面端拾取并凭 `[kt-task:<request_id>]` 自动认领；若确认未送达，再提醒用户或换新 `request_id` 重派。 |
| `waiting_approval` | 立即提醒用户在右侧 Codex Desktop 窗口点击审批确认，然后再继续等待。 |
| `running` 且 45 秒无新事件 | 保留最新进展摘要，提醒用户可瞥一眼右侧窗口确认是否在深度思考、跑长命令或等待交互。 |
| `observation_status: "degraded"` | 提示日志暂时不可读并展示上次已知状态，稍后重试查询，不误判任务成功或失败。 |
| `failed` / `aborted` | 读取 `error_detail` / `abort_reason`，向用户说明原因并决定是否调整指令后用新 `request_id` 重派。 |
