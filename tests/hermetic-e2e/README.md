# Hermetic E2E（封闭式端到端测试）

本目录存放 `dsh-plugin-lark-bridge` 的封闭式端到端测试，受 `scripts/check-e2e-guard.mjs` 静态守卫与 [testing-standard.md](../../docs/testing-standard.md) 约束。

## 6 条硬标准速查

1. **三行全真装配**：同时挂载真实 `src/index.ts`、`src/lark-super-agent/index.ts`、`src/sa-dispatch/index.ts`，零内部跨行 Mock。
2. **最外层双边界替身**：仅在外部 LLM 推理与外部飞书网络/CLI 最外层接入确定性替身。
3. **黄金样本回放**：飞书入站事件优先读取 `tests/fixtures/golden/` 脱敏真实录制样本。
4. **真实本地基础设施**：使用真实临时目录、真实 Git 仓库、真实 Zstd 持久化与真实 loopback HTTP 端口（`127.0.0.1:0`）。
5. **确定性等待**：统一使用事件驱动或带超时的条件轮询，禁止裸 `sleep`。
6. **三重终态断言**：同时校验外部输出（Card 2.0 / 表情 / HTTP）、磁盘持久化（台账 / 归档索引 / Git 提交）与 `errors` 日志零未预期异常。

## 运行命令

```sh
pnpm run test:guard
pnpm run test:e2e:hermetic
```
