## 变更说明

<!-- 简述本次 PR 解决的问题、改动范围与验证结论 -->

## 变更分级与测试分层勾选

- [ ] **L1 单元测试**（`pnpm run test:unit`）：已覆盖核心逻辑与边界分支
- [ ] **L2 子系统集成测试**（`pnpm run test:integration`）：已覆盖模块联动、磁盘/Git/Zstd 持久化或前端交互
- [ ] **L3 封闭式端到端测试**（`pnpm run test:guard && pnpm run test:e2e:hermetic`）：涉及跨行链路变更时已补充或验证三行全真闭环，零内部跨行 Mock
- [ ] **黄金样本沉淀**（`tests/fixtures/golden/`）：若修复飞书/宿主真实字段解析缺陷，已补充脱敏黄金回放样本
- [ ] **构建与产物校验**（`pnpm run full-check`）：typecheck、lint、test:guard、全量测试与 `test:dist` 全部通过

## 发布/高危变更额外确认（如适用）

- [ ] 涉及宿主接口、打包产物或前端渲染变更时，已规划或完成真实 DSH 宿主实机验证（`.dsh/skills/real-device-test/`）
- [ ] 未硬编码本机用户目录路径，未引入固定 `sleep` 抖动断言
