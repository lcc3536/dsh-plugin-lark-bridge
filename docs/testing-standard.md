# 测试工程标准与端到端保障规范

本文档定义 `dsh-plugin-lark-bridge`（含 `lark-super-agent` 与 `sa-dispatch`）的测试分层、真/假边界、6 条硬标准与 E2E-C5 量化口径。所有新增功能与缺陷修复必须遵守本规范。

---

## 一、5 层测试保障全景

| 层级 | 目录 / 载体 | 定位与验证目标 | 执行时机 | 质量门禁 |
|---|---|---|---|---|
| **L1 单元测试** | `tests/unit/` | 单模块纯逻辑、参数校验、契约单测与白盒分支收口 | 每次提交 / PR | `pnpm run test:unit` 全绿；全量源码覆盖率 ≥ 95% |
| **L2 子系统集成测试** | `tests/integration/` | 多模块内存装配、真实磁盘落盘、真实 Git 仓库、真实多帧 Zstd、jsdom 前端交互 | 每次提交 / PR | `pnpm run test:integration` 全绿 |
| **L3 封闭式端到端测试（Hermetic E2E）** | `tests/hermetic-e2e/` + `tests/fixtures/golden/` | 三行插件全真装配（`index` + `lark-super-agent` + `sa-dispatch`）、真磁盘/Git/HTTP 路由、黄金录制样本回放；严禁内部跨行 Mock | 每次提交 / PR | `pnpm run test:guard` + `pnpm run test:e2e:hermetic` 全绿 |
| **L4 真实宿主实机 E2E** | `.dsh/skills/real-device-test/` | 启动真实 DSH 进程加载 `dist/` 产物、真实 Chrome 浏览器与 HMR 热替换，最外层接本机确定性 Stub LLM 与 Fake Lark Server | 合入主干 / 每日定时 / 发版前 | 后端与浏览器流程全绿，截图与落盘事件归档 |
| **L5 真实飞书沙箱冒烟** | 发版前人工 / 手动脚本 | 极简 2–3 条外网验证（真实 `lark-cli` 鉴权、最复杂 Card 2.0 服务端接收、真实表情贴删） | 发版前 / 升级 `lark-cli` 后 | 服务端零拒收 |

---

## 二、Hermetic E2E 真 / 假边界一刀切清单

核心原则：**本机可控软件栈全部跑真实，仅在走出本机的 2 个第三方云端接口处接入确定性替身。**

### 必须跑真实（严禁 Mock）
1. **三行插件协作**：主桥接行（`src/index.ts`）、全局调度行（`src/lark-super-agent/index.ts`）、调度预设子行（`src/sa-dispatch/index.ts`）在同一宿主上下文全真挂载。
2. **宿主与构建产物**（L4 实机）：真实 DSH CLI/Web 进程、真实打包产物 `dist/` 与 `cordis.patch.yml`、真实工具管线与上下文压缩。
3. **本地持久化与进程行为**：真实文件系统、真实 Git 仓库、真实多帧 Zstd 日志、真实 loopback HTTP 路由（`/lark-bridge/*`）、真实进程强杀重启与无头 Chrome。

### 唯一允许替身（Stub）的最外层 2 个外部边界
1. **外部大模型推理 API（LLM）**：本机确定性 Stub LLM（按消息标记稳定返回预设工具调用与回复），实现零费用、毫秒级、100% 可复现。
2. **外部飞书云端（OpenAPI & 事件推送）**：本机 Fake Lark 边界 + `tests/fixtures/golden/` 脱敏黄金录制样本，锁死真实飞书字段（如外层引用附言自带 `root_id` 而无 `thread_id`）并支持随时注入撤回、限流与 Token 过期故障。

---

## 三、Super Agent 集成测试 6 条硬标准

1. **严禁内部跨行 Mock**：`tests/hermetic-e2e/` 禁止 `vi.mock` 内部业务模块或手工伪造 `larkSuperAgent` / `larkBridgeSessions` 服务对象。该规则由 `scripts/check-e2e-guard.mjs` 在 `pnpm run check` 中强制拦截。
2. **必须验证真实构建产物**：发版前通过 `pnpm run build`（含 `test:dist`）与 L4 实机测试验证 `dist/` 打包产物与仓库源码一致。
3. **强隔离、零污染本机环境**：所有测试使用独立临时目录、临时 `DSH_HOME` 与随机端口（`127.0.0.1:0`），禁止依赖仓外本机路径（如 `~/.dsh/profiles/lark-sa/`），结束时完整清理。
4. **事件驱动等待，零固定 `sleep`**：异步完成判定统一采用事件监听或带超时的条件轮询，保证连续重复执行结果一致。
5. **坚持「三重终态断言」**：每条核心端到端用例同时校验：
   - **外部可见结果**：发出卡片 JSON 结构/字节上限、回复目标 `thread_id`/`root_id`、表情状态序列、HTTP 响应；
   - **内部持久化状态**：台账 `message-task-status.json`、`archive-thread-index.json`、`state.json`、`card-index.json`、报告文件与真实 Git 提交；
   - **运行时健康度**：`ObservabilityLogger` 的 `errors-*.jsonl` 零未预期异常。
6. **失败自动留存排查现场**：实机与 CI 失败时保留日志流、请求记录、台账快照与浏览器截图，支持离线直接定位根因。

---

## 四、E2E-C5 端到端覆盖率量化口径

行/分支覆盖率仅用于考核单元测试；端到端集成测试采用以下 5 维正交指标（E2E-C5）度量质量：

| 指标 | 定义 | 公式 | 目标 |
|---|---|---|---|
| **JC（核心旅程覆盖率）** | 登记的核心业务旅程中已由 E2E 验证通过的占比 | `通过旅程数 / 登记总旅程数` | P0 100%，P1 ≥ 85% |
| **BHC（跨模块真实边界覆盖率）** | 跨行/跨子系统边界边中两端均为真实模块跑通的占比 | `真联调命中边数 / 全部边界边数` | 核心主干边 100% |
| **STC（异步状态机迁移覆盖率）** | 核心状态机（8 态表情、Worker 生命周期、消费重连）合法迁移与拦截命中占比 | `实测命中迁移数 / 关键迁移总数` | ≥ 90% |
| **MDR（Mock 退化率）** | 用例中被 Mock 截断的内部模块边界占比（越低越好） | `被 Mock 内部边界数 / 覆盖总边界数` | `hermetic-e2e/` 恒为 0% |
| **FRC（故障与恢复覆盖率）** | 高危生产故障目录中已验证优雅降级或自愈的占比 | `已验证故障模式数 / 高危故障总数` | P0 故障 100% |
