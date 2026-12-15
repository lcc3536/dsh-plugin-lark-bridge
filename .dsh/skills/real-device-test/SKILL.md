---
name: real-device-test
description: 在 100% 隔离的真实 DSH 宿主上运行封闭式端到端测试（Hermetic E2E · 第 4 层），验证三行插件真实构建产物在真实宿主内的全链路闭环、进程强杀重启恢复与 Web GUI 连通性。
---

# real-device-test（真宿主封闭式端到端测试 · 第 4 层）

本 skill 直接在真实 `@deepseek-ai/dsh` 宿主子进程中加载仓库构建产物 `dist/`（三行后端 `.mjs` + 前端 `dist/client.js`），通过本机确定性 Stub LLM 与 Fake Lark Server 完成 100% 离线、零费用、零外网、零生产干扰的端到端验收。

## 最高安全红线

- **绝不触碰本机正在运行的生产 DSH / `lark-sa` 服务**：每次运行都在 `os.tmpdir()` 下创建独立临时目录、独立 `DSH_HOME` / profile、独立 `fake-appdata`、随机空闲端口（`127.0.0.1:0`）与独立 `lark-cli` 垫片。
- **彻底清理所有测试子进程**：无论通过或失败，退出时仅终止本次测试自己拉起的子进程树（绝不触碰任何外部进程）；通过后自动删除临时目录，失败时自动将完整黑匣子现场归集到 `<tempRoot>/blackbox/`。

## 一键运行

```sh
# 前置：确保 dist/ 已最新构建
npm run build

# 运行 L4 真宿主封闭式端到端测试
npm run test:e2e:real-host

# 调试模式：即使通过也保留临时沙箱目录
RDT_KEEP_TEMP=1 npm run test:e2e:real-host
```

## 基础设施组成（`scripts/`）

| 文件 | 职责 |
| --- | --- |
| `scripts/run-test.mjs` | 总编排器：搭建隔离沙箱（真实 Git + `workspaces.json` + 独立 `DSH_HOME` + `lark-cli` 垫片），依次执行三大真宿主闭环、终态断言、黑匣子留证与自动清理 |
| `scripts/dsh-host-worker.mjs` | 独立可强杀的真 DSH 宿主子进程入口，调用 `@deepseek-ai/dsh` 的 `runProfile` 启动真实宿主并输出就绪信号 `RDT_HOST_READY` |
| `scripts/mock-provider.mjs` | 本机确定性 Stub LLM 插件（真实 `LlmAdapter`），零费用、毫秒级按剧本返回 `worker_create` / `send_report` / `lark_notify` 工具调用，并将每次模型请求落盘到 `requests.jsonl` |
| `scripts/fake-lark-server.mjs` | 本机 Fake Lark HTTP Server（`127.0.0.1:0`），接管鉴权、NDJSON 长连接事件流（回放 `tests/fixtures/golden/feishu-p2p-events.json`）、Card 2.0 体积（`<= 28KB`）与结构校验及表情流水 |
| `scripts/lark-cli-shim.mjs` | 隔离 `lark-cli` 垫片，通过子进程临时 `PATH` + `fake-appdata` 物理隔绝系统原生 `lark-cli.exe`，把所有 CLI 命令转发到本机 Fake Lark Server |

## 当前实跑闭环

| 闭环 | 验证内容 |
| --- | --- |
| 闭环 1：真宿主三行全链路 | 真实 DSH 启动并加载 `dist/` 三行产物 → `GET /lark-bridge/status` 就绪 → 回放脱敏黄金样本（外层转发卡片 + 167ms 带真实 `root_id` 引用附言）→ `EventBridge` 合批 → Dispatch 调真实 `worker_create`（发派单回执卡 + 落盘台账 + 真实 Git 提交）→ Worker 调真实 `send_report` 落盘报告并投递 `<task_session_message>` → Dispatch 调真实 `lark_notify` 向原根消息发合规 Card 2.0（`schema: "2.0"`, `<= 28KB`）→ 真实 HTTP `GET /lark-bridge/tasks` 返回活跃任务 |
| 闭环 2：真实进程强杀与重启恢复 | 创建运行中挂起的 Worker-2 → 真实强杀第 1 轮测试 DSH 子进程（Windows `taskkill /F /T /PID` / POSIX `SIGKILL`）→ 复用同一隔离 `DSH_HOME` 重新拉起第 2 轮真 DSH → 验证 `EventBridge` 重连、跨重启台账与 `/lark-bridge/tasks` 状态衔接完整，且零误报已完成任务 |
| 闭环 3：真实 Web GUI 连通性 | 访问真实宿主 Web GUI 首页 `GET /`，校验 `200 OK` 与 `window.__DSH_BOOT__` 宿主引导注入 |

## 黑匣子排障现场

任一断言失败时，编排器自动把以下文件归集到 `<tempRoot>/blackbox/` 并打印路径：

- `logs/host-round*-stdout.log` / `stderr.log`：真实 DSH 宿主进程输出
- `logs/inbound-events.jsonl` / `outbound-cards.jsonl` / `reactions.jsonl`：Fake Lark 全量收发流水
- `requests.jsonl`：Stub LLM 完整请求上下文与工具表流水
- `message-task-status.json` 与 `lark-bridge-logs/`：调度工作区真实台账与运行时日志
- `summary.json`：已通过闭环与失败错误摘要
