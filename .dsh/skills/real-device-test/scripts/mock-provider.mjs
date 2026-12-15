// 真宿主 Hermetic E2E 确定性 Stub LLM 插件（注册为真实 DSH LlmAdapter）。
// 零网络、零费用、毫秒级、100% 确定性：
// - 覆盖全部 10 条 P0 核心旅程与高危故障恢复剧本（worker_create / worker_update / worker_end /
//   worker_send / worker_stop / model_list / model_set / lark_notify / send_report / AskGuard）。
// - 每次模型请求完整追加到 requests.jsonl，供客观证据提取与黑匣子排障。
import { execSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const root = process.env.RDT_PROFILE_DIR ?? dirname(fileURLToPath(import.meta.url));
const dshPkg =
  process.env.RDT_DSH_PKG ??
  join(execSync('npm root -g', { encoding: 'utf8' }).trim(), '@deepseek-ai', 'dsh', 'package.json');
const require = createRequire(dshPkg);
const { LlmAdapter } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')));

export const name = 'rdt-mock';
export const inject = ['llm'];

function blockTexts(content) {
  return (content ?? []).flatMap((b) =>
    b.type === 'text' ? [b.text ?? ''] : b.type === 'tool-result' ? blockTexts(b.content) : [],
  );
}

export function plain(messages) {
  return messages
    .filter(Boolean)
    .flatMap((m) => blockTexts(m.content))
    .join('\n');
}

/** 构造一段超过 32KB 的超长 Markdown 报告，用于真宿主实测 lark_notify 自动分卡降级（<=28KB）。 */
function buildOversizedMarkdown() {
  const section =
    '## 结算核对分项明细\n\n' +
    '- 核对条目：2026 年度项目阶段结算单明细流水与对账凭证核验通过，金额误差 0.00 元。\n' +
    '- 审计说明：该段落用于真实宿主验证 Card 2.0 超过 28KB 上限时的自动分卡降级能力，确保每张出站卡片严格低于飞书上限。\n\n';
  return section.repeat(120);
}

export function apply(ctx) {
  class SuperAgentStubLlm extends LlmAdapter {
    calls = [];
    doneFlags = new Set();

    providerInfo(id) {
      return { id, name: 'Hermetic E2E Stub LLM' };
    }

    async listModels(provider) {
      return [
        { provider, id: 'mock-model', name: 'mock-model', inputModalities: ['text'] },
        { provider, id: 'mock-model-alt', name: 'mock-model-alt', inputModalities: ['text'] },
      ];
    }

    async resolveModel(provider, model) {
      return {
        provider,
        id: model,
        name: model,
        inputModalities: ['text'],
        contextWindow: 128_000,
        maxOutputTokens: 8_192,
      };
    }

    async *stream(o) {
      if (o.signal?.aborted) {
        yield {
          type: 'finish',
          reason: { kind: 'aborted', failure: { message: 'aborted', code: 'ABORTED' } },
        };
        return;
      }

      this.calls.push(o);
      try {
        appendFileSync(
          join(root, 'requests.jsonl'),
          `${JSON.stringify(
            {
              at: Date.now(),
              callIndex: this.calls.length,
              model: o.model,
              tools: (o.tools ?? []).map((t) => t.name),
              messages: o.messages,
            },
            (k, v) => (k === 'signal' ? undefined : v),
          )}\n`,
          'utf8',
        );
      } catch {
        // 日志写入失败不影响响应
      }

      const usage = (out) => ({
        type: 'usage',
        usage: {
          inputTokens: Math.ceil(plain(o.messages).length / 4) + 1,
          outputTokens: out,
        },
      });

      const toolNames = new Set((o.tools ?? []).map((t) => t.name));
      const lastAssistant = o.messages.map((m) => m.role).lastIndexOf('assistant');
      const afterLastAssistant = o.messages.slice(lastAssistant + 1);
      const toolResultMsgs = afterLastAssistant.filter(
        (m) => m.role === 'tool' || (m.content ?? []).some((b) => b.type === 'tool-result'),
      );
      const hasToolResult = toolResultMsgs.length > 0;
      const lastToolText = hasToolResult ? plain(toolResultMsgs) : '';
      const latestUserText = plain(afterLastAssistant.filter((m) => m.role === 'user'));
      const allText = plain(o.messages);

      // ==================== 分支 A：Dispatch 调度会话剧本 ====================
      if (toolNames.has('worker_create') && toolNames.has('lark_notify')) {
        // A0. 工具结果续接多步剧本
        if (hasToolResult) {
          // A0.1 model_list 返回后立刻调 model_set 切到 mock-model-alt
          if (lastToolText.includes('mock-model-alt') && !this.doneFlags.has('model_set_done')) {
            this.doneFlags.add('model_set_done');
            const targetMatch = /MODEL_SWITCH_CASE:(worker-[0-9a-zA-Z-]+)/.exec(allText);
            yield {
              type: 'block-end',
              index: 0,
              block: {
                type: 'tool-call',
                id: `stub-model-set-${this.calls.length}`,
                name: 'model_set',
                arguments: JSON.stringify({
                  provider: 'mock',
                  model: 'mock-model-alt',
                  ...(targetMatch ? { worker_id: targetMatch[1] } : {}),
                }),
              },
            };
            yield usage(32);
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
          }

          // A0.2 遇到 429 限流错误后，容错重发一次确认卡片
          if (
            (lastToolText.includes('rate limit') ||
              lastToolText.includes('429') ||
              lastToolText.includes('99991400')) &&
            !this.doneFlags.has('retry_429_done')
          ) {
            this.doneFlags.add('retry_429_done');
            yield {
              type: 'block-end',
              index: 0,
              block: {
                type: 'tool-call',
                id: `stub-retry-notify-${this.calls.length}`,
                name: 'lark_notify',
                arguments: JSON.stringify({
                  title: '限流恢复确认',
                  status: 'done',
                  text: '已从 429 限流故障中优雅恢复并成功发送通知。',
                }),
              },
            };
            yield usage(36);
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
          }

          // A0.3 worker_update 成功后，顺手发一条超大 >32KB 正文验证自动分卡降级
          if (allText.includes('TOPIC_UPDATE_CASE') && !this.doneFlags.has('oversize_split_done')) {
            this.doneFlags.add('oversize_split_done');
            const widMatch =
              /worker-[0-9a-zA-Z-]+/.exec(lastToolText) ?? /worker_id="([^"]+)"/.exec(allText);
            const wid = widMatch ? (widMatch[1] ?? widMatch[0]) : undefined;
            yield {
              type: 'block-end',
              index: 0,
              block: {
                type: 'tool-call',
                id: `stub-oversize-notify-${this.calls.length}`,
                name: 'lark_notify',
                arguments: JSON.stringify({
                  ...(wid ? { worker_id: wid, from_worker: true } : {}),
                  title: '超大报告分卡验证',
                  status: 'done',
                  text: buildOversizedMarkdown(),
                }),
              },
            };
            yield usage(64);
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
          }

          // 常规工具结果收口
          const text = 'stub-llm：工具已执行完成。';
          yield { type: 'block-end', index: 0, block: { type: 'text', text } };
          yield usage(20);
          yield { type: 'finish', reason: { kind: 'stop' } };
          return;
        }

        // A1. 收到 Worker 上报的 <task_session_message ... taskid="..."> -> 调用 lark_notify 发 Card 2.0
        const taskReportMatch = /<task_session_message[^>]*\btaskid="([^"]+)"/i.exec(
          latestUserText,
        );
        if (taskReportMatch) {
          const workerId = taskReportMatch[1];
          const isAskGuardReport =
            allText.includes('ASK_GUARD_CASE') && !allText.includes('AskGuard 拦截闭环通过');
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: `stub-notify-${this.calls.length}`,
              name: 'lark_notify',
              arguments: JSON.stringify({
                worker_id: workerId,
                from_worker: true,
                title: isAskGuardReport ? 'AskGuard 拦截闭环通过' : '真宿主结算单核对完成',
                status: 'done',
                text: isAskGuardReport
                  ? 'Worker 尝试调用 ask_user_question 已被 AskGuard 成功拦截，并改用 send_report 上报。'
                  : '已完成项目结算单核对，金额一致，可直接按建议措辞回复对方。',
              }),
            },
          };
          yield usage(48);
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }

        // A2. 已归档话题 O(1) 唤醒：携带 worker_archived="true" -> 调 worker_send 解归档续聊
        if (latestUserText.includes('worker_archived="true"')) {
          const widMatch = /worker_id="([^"]+)"/.exec(latestUserText);
          if (widMatch) {
            yield {
              type: 'block-end',
              index: 0,
              block: {
                type: 'tool-call',
                id: `stub-unarchive-send-${this.calls.length}`,
                name: 'worker_send',
                arguments: JSON.stringify({
                  worker_id: widMatch[1],
                  text: '用户已确认补充附件，请继续跟进并汇报。',
                }),
              },
            };
            yield usage(36);
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
          }
        }

        // A3. Topic 内追问（已绑定 worker_id 且触发 threadId 懒回填）-> worker_update + 后续自动分卡验证
        if (latestUserText.includes('TOPIC_UPDATE_CASE')) {
          const widMatch = /worker_id="([^"]+)"/.exec(latestUserText);
          if (widMatch) {
            yield {
              type: 'block-end',
              index: 0,
              block: {
                type: 'tool-call',
                id: `stub-update-${this.calls.length}`,
                name: 'worker_update',
                arguments: JSON.stringify({
                  worker_id: widMatch[1],
                  title: '核对项目结算单 [UPDATED_FOR_SPLIT]',
                }),
              },
            };
            yield usage(36);
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
          }
        }

        // A4. 动态模型切换剧本：先 model_list，下一步自动 model_set
        if (latestUserText.includes('MODEL_SWITCH_CASE')) {
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: `stub-model-list-${this.calls.length}`,
              name: 'model_list',
              arguments: JSON.stringify({}),
            },
          };
          yield usage(24);
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }

        // A5. 归档 Worker 剧本：ARCHIVE_WORKER_CASE:<workerId>
        const archiveMatch = /ARCHIVE_WORKER_CASE:(worker-[0-9a-zA-Z-]+)/.exec(latestUserText);
        if (archiveMatch) {
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: `stub-archive-${this.calls.length}`,
              name: 'worker_end',
              arguments: JSON.stringify({
                worker_id: archiveMatch[1],
                reason: 'completed',
              }),
            },
          };
          yield usage(28);
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }

        // A6. AskGuard 拦截验证剧本：创建一个会尝试调用 ask_user_question 的 Worker
        if (latestUserText.includes('ASK_GUARD_CASE')) {
          const msgIdMatch = /message_id="([^"]+)"/.exec(latestUserText);
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: `stub-create-ask-${this.calls.length}`,
              name: 'worker_create',
              arguments: JSON.stringify({
                workspace_id: 'ws-demo-app',
                title: 'AskGuard 拦截验证任务',
                prompt: 'ASK_GUARD_TEST: 先尝试提问，被拦截后改用 send_report 上报',
                message_id: msgIdMatch ? msgIdMatch[1] : 'om_golden_ask_root_1',
              }),
            },
          };
          yield usage(40);
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }

        // A7. worker_stop 停止运行中 Worker 剧本
        if (latestUserText.includes('STOP_WORKER_CASE')) {
          const msgIdMatch = /message_id="([^"]+)"/.exec(latestUserText);
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: `stub-create-stop-${this.calls.length}`,
              name: 'worker_create',
              arguments: JSON.stringify({
                workspace_id: 'ws-demo-app',
                title: '待停止挂起任务',
                prompt: 'HANG_FOR_STOP: 保持运行态等待 worker_stop 指令',
                message_id: msgIdMatch ? msgIdMatch[1] : 'om_golden_stop_root_1',
              }),
            },
          };
          yield usage(38);
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }
        const doStopMatch = /DO_STOP_WORKER:(worker-[0-9a-zA-Z-]+)/.exec(latestUserText);
        if (doStopMatch) {
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: `stub-stop-${this.calls.length}`,
              name: 'worker_stop',
              arguments: JSON.stringify({ worker_id: doStopMatch[1] }),
            },
          };
          yield usage(24);
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }

        // A8. 429 限流故障注入剧本
        if (latestUserText.includes('RATE_LIMIT_NOTIFY_CASE')) {
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: `stub-ratelimit-notify-${this.calls.length}`,
              name: 'lark_notify',
              arguments: JSON.stringify({
                title: '触发 429 限流测试',
                status: 'progress',
                text: '此条通知将被 Fake Lark 注入瞬态 429 限流以验证优雅容错。',
              }),
            },
          };
          yield usage(36);
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }

        // A9. 强杀重启测试暗号 -> 创建挂起中的 Worker-Crash
        if (latestUserText.includes('CRASH_WORKER_CASE')) {
          const msgIdMatch = /message_id="([^"]+)"/.exec(latestUserText);
          const rootMsgId = msgIdMatch ? msgIdMatch[1] : 'om_golden_crash_root_1';
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: `stub-create-crash-${this.calls.length}`,
              name: 'worker_create',
              arguments: JSON.stringify({
                workspace_id: 'ws-demo-app',
                title: '待强杀验证任务',
                prompt: 'HANG_FOR_CRASH: 保持运行态等待真实进程强杀重启恢复验证',
                message_id: rootMsgId,
              }),
            },
          };
          yield usage(40);
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }

        // A10. 黄金样本外层转发卡片 + 167ms 引用附言 -> 创建 Worker-1
        if (latestUserText.includes('om_golden_mail_card_1')) {
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: `stub-create-${this.calls.length}`,
              name: 'worker_create',
              arguments: JSON.stringify({
                workspace_id: 'ws-demo-app',
                title: '核对项目结算单',
                prompt: '请核对本月结算单明细并通过 send_report 上报结论',
                message_id: 'om_golden_mail_card_1',
              }),
            },
          };
          yield usage(42);
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }
      }

      // ==================== 分支 B：Worker 执行会话剧本 ====================
      if (toolNames.has('send_report')) {
        // B0. 收到工具结果后：
        if (hasToolResult) {
          // 如果刚才 ask_user_question 被 AskGuard 拦截了，立刻改调 send_report 上报结果！
          if (
            allText.includes('ASK_GUARD_TEST') &&
            (lastToolText.includes('send_report') ||
              lastToolText.includes('blocked') ||
              lastToolText.includes('ask_user_question')) &&
            !allText.includes('AskGuard 已拦截并转由 send_report 上报')
          ) {
            yield {
              type: 'block-end',
              index: 0,
              block: {
                type: 'tool-call',
                id: `stub-ask-fallback-report-${this.calls.length}`,
                name: 'send_report',
                arguments: JSON.stringify({
                  kind: 'question',
                  text: 'AskGuard 已拦截并转由 send_report 上报：请确认最终结算口径。',
                }),
              },
            };
            yield usage(36);
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
          }
          const text = 'stub-llm：Worker 汇报已送达。';
          yield { type: 'block-end', index: 0, block: { type: 'text', text } };
          yield usage(16);
          yield { type: 'finish', reason: { kind: 'stop' } };
          return;
        }

        // B1. AskGuard 测试 Worker：故意先调用 ask_user_question 触发真实 AskGuard 拦截！
        if (latestUserText.includes('ASK_GUARD_TEST') && toolNames.has('ask_user_question')) {
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: `stub-ask-blocked-${this.calls.length}`,
              name: 'ask_user_question',
              arguments: JSON.stringify({
                questions: [
                  {
                    id: 'q1',
                    question: '请确认结算口径（应被 AskGuard 拦截）',
                  },
                ],
              }),
            },
          };
          yield usage(28);
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }

        // B2. 挂起 Worker（供 worker_stop 或真实进程强杀测试）
        if (latestUserText.includes('HANG_FOR_CRASH') || latestUserText.includes('HANG_FOR_STOP')) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 60_000);
            o.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
          yield {
            type: 'finish',
            reason: { kind: 'aborted', failure: { message: 'aborted', code: 'ABORTED' } },
          };
          return;
        }

        // B3. 常规 Worker：立刻调用真实 send_report 上报进展并落盘 Git
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: `stub-report-${this.calls.length}`,
            name: 'send_report',
            arguments: JSON.stringify({
              kind: 'progress',
              text: '真宿主 Worker 已核对结算单全部明细，无差异，建议确认。',
            }),
          },
        };
        yield usage(36);
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }

      const fallback = 'stub-llm：已收到消息。';
      yield { type: 'block-end', index: 0, block: { type: 'text', text: fallback } };
      yield usage(16);
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }

  const adapter = new SuperAgentStubLlm();
  ctx.llm.registerAdapter(['mock'], adapter);
  ctx.provide('rdtMock', adapter);
}
