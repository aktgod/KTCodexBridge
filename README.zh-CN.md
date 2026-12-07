# KTCodexBridge

[English](README.md) | 简体中文

零外部依赖的 MCP（Model Context Protocol）桥接服务，将 **Antigravity（Gemini）** 与原生 **Windows ChatGPT / Codex 桌面端**直接联通。

你可以搭成 **左边 Antigravity（规划、前端、审阅与验收）+ 右边 Codex 桌面端（后端实现、代码审计、独立脚本或第二意见排查）** 的原生双窗口协作模式——在右侧桌面窗口里实时看着 Codex 执行每一步，而 Antigravity 自动完成派发、进度追踪与结构化收结果。

> **协议与恢复语义**：完整的任务状态机、`delivery_unconfirmed` 处置规则、幂等保障与 `kt-delivery-v1` 格式规范详见 [docs/PROTOCOL.md](docs/PROTOCOL.md)。

---

## 双窗口协作原理

```mermaid
flowchart LR
    U[用户在 Antigravity 提需求] --> A[Antigravity / Gemini]
    A -- "codex_dispatch (codex.exe queue)" --> C[Windows Codex 桌面端]
    C -- "原生窗口实时可见执行过程" --> L["~/.codex/sessions/*.jsonl"]
    L -- "codex_status / codex_result" --> A
    A -- "审查、联调测试与最终汇报" --> U
```

---

## 已验证的版本组合

| 组件 | 已验证版本 | 说明 |
| :--- | :--- | :--- |
| 操作系统 | Windows 11 (`win32 10.0.26200`) | 原生进程直启（`shell: false`） |
| Node.js | `v26.13.1` | 需要 Node.js `>= 20.0.0`，零 npm 依赖 |
| ChatGPT / Codex 桌面端 | 微软商店版 `OpenAI.Codex` (`26.1201.5006.0`) | 自动发现内置的原生 `codex.exe` |
| 内置 Codex CLI | `codex-cli 0.174.0-alpha.17` | 需支持 `codex queue` 子命令 |
| MCP 客户端 | Antigravity Desktop | 通过 `%USERPROFILE%\.gemini\config\mcp_config.json` 注册 |

---

## 从零开始安装并跑通双窗口协作

即使完全没参与过本项目开发，按下面 6 步也能从零跑通双窗口协作。

### 第 1 步：前置条件
1. 在 Windows 上安装并登录 **微软商店版 ChatGPT / Codex 桌面端**。
2. 确认本机已安装 **Node.js `>= 20`** 和 **Git**：
   ```powershell
   node --version
   git --version
   ```

### 第 2 步：克隆仓库并跑本地自检
```powershell
git clone https://github.com/aktgod/KTCodexBridge.git
cd KTCodexBridge

# 运行全部 11 套端到端自动化验证
node test/verify.mjs

# 运行 5 项脱敏环境自检（不会向桌面端发送任何真实消息）
node src/server.mjs --doctor
```
在注册 MCP 之前，`--doctor` 中的 `environment`、`queue_capability`、`event_observability`（若尚无任何聊天则为 `unknown`）和 `state_health` 应为 `OK`；`mcp_config` 在完成第 3 步前会提示 `WARN`。

### 第 3 步：注册到 Antigravity 的 `mcp_config.json`
打开 `%USERPROFILE%\.gemini\config\mcp_config.json`，在 `"mcpServers"` 下添加 `"codex-desktop"`（将 `<path-to-KTCodexBridge>` 替换为你的实际克隆路径）：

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

### 第 4 步：刷新 MCP 服务并二次自检
1. 在 Antigravity 里刷新 / 重载 MCP Servers（或新开一个对话）。
2. 再次运行 `node src/server.mjs --doctor`，确认 5 项全部为 `OK`：
   ```text
   KTCodexBridge v1.0.0 --doctor (redacted report)
   Overall: OK

   [OK] environment: ...
   [OK] queue_capability: CLI supports `codex queue`; ...
   [OK] event_observability: ...
   [OK] state_health: ...
   [OK] mcp_config: "codex-desktop" registered (node), entry script verified.
   ```

### 第 5 步：准备右侧 Codex 桌面端窗口
1. 在 **Codex 桌面端**里打开你的目标 Git 仓库。
2. 新建一个专用协作聊天（例如命名为 `my-project-backend`）并保持打开。
3. 建议：**一个项目配一个专属聊天**，保证工作目录 `cwd` 对齐且上下文不串扰。

### 第 6 步：跑通第一次双窗口联调测试
在左侧 **Antigravity** 中直接发送下面这句话：

> 使用 `codex-desktop` 列出可用的 Codex 聊天，绑定 `my-project-backend` 的 UUID，并派发一条只读测试（`advisory_mode: "readonly_review"`，`check_workspace_status: true`）：“只读测试：告诉我当前工作目录和后端入口，不要修改任何文件。”等待完成后把结果汇报给我。

你会看到：
1. Antigravity 调用 `codex_list_threads` 核对线程 UUID 和 `cwd`。
2. Antigravity 调用 `codex_dispatch` 立刻拿到 `dispatch_id` 和 `request_id`。
3. 几秒内，**右侧 Codex 桌面端窗口**自动唤醒，显示带 `[kt-task:<request_id>]` 标记的任务并实时执行。
4. Antigravity 调用 `codex_result` 拿回 `status: "completed"`、完整 `final_message`、`delivery` 以及 `observed`（含 `enforcement: "advisory"` 和 `workspace_status_changed: "unchanged"`）。

### 第 7 步（可选）：安装自带的 `codex-collab` 通用协作 Skill
MCP 服务本身可以独立使用。如果你还想要开箱即用的多角色协作模板（全栈分工、只读代码审计、独立脚本/单测、第二意见排查），可把仓库自带的 Skill 复制到 Antigravity 全局技能目录：

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini\config\skills\codex-collab" | Out-Null
Copy-Item ".\skills\codex-collab\SKILL.md" "$env:USERPROFILE\.gemini\config\skills\codex-collab\SKILL.md" -Force
```
该 Skill 为**仅点名触发**——只有你明确口头要求与 Codex 协作时才激活，平时常规开发零打扰。

---

## MCP 工具速查

| 工具 | 用途 |
| :--- | :--- |
| `codex_list_threads` | 列出 Codex 桌面端最近的聊天（`thread_id`、`thread_name`、`cwd`、`updated_at`），用于首次绑定、切换项目或恢复配置。 |
| `codex_dispatch` | 向指定线程 UUID 派发任务（支持 `request_id` 幂等保护与冲突检测、`[kt-task:<request_id>]` 防串单标签、`advisory_mode: "implement" \| "readonly_review"`、可选 `check_workspace_status`），非阻塞立即返回。 |
| `codex_status` | 轻量状态快照（`dispatching`、`delivery_unconfirmed`、`queued`、`running`、`waiting_approval`、`completed`、`failed`、`aborted`），与日志可观测健康度 `observation_status`（`ok` / `degraded`）严格分离。 |
| `codex_result` | 收取原文 `final_message`、Codex 自报的结构化 `delivery`（`kt-delivery-v1`）以及日志客观统计 `observed`；支持 `wait_seconds` 轮询和按需开启 `include_trace: true`。 |

### 结构化交付格式（`kt-delivery-v1`）
可在派发提示词中要求 Codex 在最终回复末尾附上如下 JSON 代码块：

````markdown
```kt-delivery-v1
{
  "plan_revision": "r1",
  "changed_files": ["src/routes/health.js", "test/health.test.js"],
  "checks": [
    { "name": "unit", "cmd": "npm test", "status": "passed", "summary": "12 passed" },
    { "name": "e2e", "status": "not_run", "summary": "未配置本地数据库" }
  ],
  "blockers": []
}
```
````
- 缺失或 JSON 格式错误仅影响 `delivery.status`（`"missing"` / `"invalid"`），**绝不丢弃** `final_message` 原文。
- `observed` 仅统计已绑定 `turn_id` 内的去重事件，输出 `commands_executed_count`、`tool_calls_count`、三态 `file_edits_observed`（`true` | `false` | `"unknown"`）和 `workspace_status_changed`（`not_checked` | `unchanged` | `changed`）。
- 注：`workspace_status_changed: "unchanged"` 仅代表 `git status --porcelain` 状态条目未变化（若原本已处于修改态的文件继续被编辑，状态条目可能仍相同）。

---

## 迁移说明（v0.2.0 → v1.0.0）

如果你之前使用过 **v0.2.0**（单文件 `~/.codex/kt-codex-bridge-state.json` 存储）：

1. **全自动零手工迁移**：升级到 v1.0.0 后，首次启动（`initialize`）或首次工具调用会自动将旧 `kt-codex-bridge-state.json` 拆分为按任务独立的 `~/.codex/kt-codex-bridge/dispatches/<request_id>.json`。
2. **中断可安全续跑**：每条记录独立原子落盘；若迁移中途进程退出，重启后自动跳过已迁移文件并继续迁移剩余记录。
3. **完整保留幂等与待确认状态**：原有的 `dispatch_id`、`request_id`、`turn_id` 与 `delivery_unconfirmed` 状态均原样保留。
4. **旧文件留备份**：只有在所有记录都落盘确认后，才会将旧文件重命名为 `kt-codex-bridge-state.json.migrated`。
5. **终态保留期清理**：仅自动清理已确认且处于终态（`completed`、`failed`、`aborted`）并超过保留期（默认 `7` 天）的记录；未终结和 `delivery_unconfirmed` 记录绝不会被自动删除。

---

## 常见问题排查

- **`Refusing to execute Windows batch wrapper (.cmd/.bat)`**：为防止提示词文本被 Windows shell 解释注入，桥接拒绝 `.cmd`/`.bat` 包装脚本。请使用默认自动发现的原生 `codex.exe`，或通过 `CODEX_EXE` 指向原生 `codex.exe`。
- **任务停在 `delivery_unconfirmed`**：不要立刻换新 `request_id` 盲目重发。先用 `codex_status` / `codex_result` 轮询——只要 Codex 桌面端实际拾取了该消息，桥接会自动通过 `[kt-task:<request_id>]` 认领。
- **状态显示 `waiting_approval` 或超过 45 秒无新事件**：请看一眼右侧 Codex 桌面端窗口，确认是否在等待手动点击审批按钮。
- **提交 Bug Issue**：运行 `node src/server.mjs --doctor --json`，将自动脱敏后的 JSON 直接粘贴到 GitHub Issue 中即可。

---

## 可选环境变量

| 变量名 | 说明 |
| :--- | :--- |
| `CODEX_EXE` | 显式指定原生 `codex.exe` 路径（默认自动扫描 `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`，拒绝 `.cmd`/`.bat`） |
| `CODEX_HOME` | 覆盖 Codex 主目录（默认 `~/.codex`） |
| `CODEX_BRIDGE_STATE_DIR` | 覆盖单任务状态目录（默认 `~/.codex/kt-codex-bridge/dispatches`） |
| `CODEX_BRIDGE_STATE_PATH` | 覆盖旧版 v0.2.0 `state.json` 迁移源路径 |
| `CODEX_BRIDGE_RETENTION_DAYS` | 已确认终态记录的保留天数（默认 `7`） |
| `MCP_CONFIG_PATH` | 覆盖 `--doctor` 检查的 `mcp_config.json` 路径 |

---

## 开源协议

[MIT](LICENSE)
