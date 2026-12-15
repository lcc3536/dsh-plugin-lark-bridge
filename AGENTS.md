# 项目说明

`dsh-plugin-lark-bridge` 是 DSH 插件：通过 lark-cli 的 bot 身份接收飞书私聊消息，注入 DSH 会话，并提供通知用户的工具。它还提供 `SA-调度会话` 预设，用飞书远程派发任务，并让任意会话可被该会话统一管理。用 TypeScript 开发，用 tsdown 构建，用 biome 检查代码质量，用 vitest 运行测试。

- 常用 pnpm 脚本：`dev`、`build`、`check`、`full-check`、`release`、`test:code`、`test:dist`、`lint`、`lint:fix`、`format`。
- 命令说明见 [development.md](./docs/development.md#命令)。

# 文档索引

- [README.md](./README.md)：插件简介、使用与预设。
- [how-it-works.md](./docs/how-it-works.md)：插件构造、鉴权、消息与会话流程。
- [dispatch-signals.md](./docs/dispatch-signals.md)：调度信号的紧急、重要、日志三类与投递方式。
- [known-risks.md](./docs/known-risks.md)：已知风险与宿主限制。
- [development.md](./docs/development.md)：本地开发、命令、测试、Spec Kit 命令与文件地图。
- [testing-standard.md](./docs/testing-standard.md)：5 层测试保障全景、Hermetic E2E 真/假边界、6 条硬标准与 E2E-C5 量化口径。
- [i18n.md](./docs/i18n.md)：插件元数据与前端字典的国际化规范。
- [change-categories.md](./docs/change-categories.md)：spec 的变更类别。

# 主工作区

主工作区指仓库根目录的检出，即 `git worktree list` 的第一项。

- 主工作区 MUST 位于 `main` 分支。
- 主工作区 MUST 保持干净，`git status --porcelain` 输出为空。
- 在主工作区只运行 `git fetch` 与 `git pull`。
- 任何变更 MUST 在 worktree 中进行，文档、配置、spec 与代码同样适用。

# 开发流程

在用户给出需求、缺陷或其他变更要求时，**立刻**获取 skill `speckit-specify` 的内容，并按流程推进。

| 步骤 | skill | 执行条件与要求 |
| --- | --- | --- |
| 1 | `speckit-specify` | 必做。生成规格草稿与待确认决策，固定进入 clarify |
| 2 | `speckit-clarify` | 必做。先完成代码库与文档探索，再按依赖分批确认全部需求；每批提出当前全部独立问题。写回后由用户审查完整规格，获得 `Approved` 或 `Waived` 才能计划 |
| 3 | `speckit-plan` | 必做。先核验规格门禁，再完成技术探索并按依赖分批确认全部实现细节；用户审查完整计划并获得 `Approved` 或 `Waived` 才能生成任务。Constitution Check MUST 逐条通过 |
| 4 | `speckit-tasks` | 必做。先核验规格与计划状态，以及全部待确认决策 |
| 5 | `speckit-analyze` | 按需 |
| 6 | `speckit-implement` | 必做。实现前复核门禁；出现新未决项时暂停受影响工作，返回对应探索、访谈与审查 |
| 7 | `speckit-worktree-finish` | 用户验收或放弃后执行 |

实施：

- `tasks.md` 的每个阶段 MUST 对应一个 commit。
- 阶段内标记 `[P]` 的任务可交给子代理并行。

# 写作规范

适用于所有由 AI 产出的文档、注释、spec、plan、提交说明与回复。

- 简洁优先。只写必要信息，删除铺垫、重复和流水账。
- 用读者熟悉的词。沿用代码、宿主文档和业界的现有名称，不自造术语。
- 一句话只讲一件事。内容超过一行时拆成有序列表、无序列表或表格。
- 直接写结论。少用括号和破折号补充解释，需要补充时另起一句。
- 用肯定句描述应该怎样做。
- 禁用两类句式：
  - 堆叠否定，例如「A，不 B，不 C」。仅写A。
  - 「不是 A，而是 B」。直接写 B。
- 只描述当前状态，不写新旧对比或变更过程。

# 测试硬性红线

完整规范见 [testing-standard.md](./docs/testing-standard.md)。所有 AI 与开发者必须遵守以下红线：

1. **目录分层**：单测与白盒分支补洞放 `tests/unit/`，子系统集成测试放 `tests/integration/`，三行全真装配的封闭式端到端测试放 `tests/hermetic-e2e/`，脱敏真实飞书样本放 `tests/fixtures/golden/`，共享辅助放 `tests/helpers/`。
2. **严禁内部跨行 Mock**：`tests/hermetic-e2e/` 必须同时挂载真实 `src/index.ts`、`src/lark-super-agent/index.ts` 与 `src/sa-dispatch/index.ts`，禁止 Mock 内部业务模块或伪造 `larkSuperAgent` / `larkBridgeSessions` 服务（由 `pnpm run test:guard` 在 CI 强制检查）。
3. **黄金样本优先**：修复飞书事件或宿主事件字段缺陷时，必须将脱敏真实样本沉淀到 `tests/fixtures/golden/` 并在端到端用例中回放。
4. **强隔离与零抖动**：测试必须使用独立临时目录与随机端口，禁止引用仓外本机配置路径，异步断言统一使用事件驱动或条件轮询。
5. **三重终态断言**：端到端用例必须同时校验外部可见输出（卡片/表情/HTTP）、磁盘持久化状态（台账/索引/Git）与 `errors` 日志零未预期异常。