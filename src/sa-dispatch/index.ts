/**
 * SA-调度会话预设子行：注册极简中文调度提示词与 7 个正交控制面工具
 * （worker_create / worker_send / worker_update / worker_stop / worker_end / model_list / model_set）。
 */
import type { Context } from '../types.ts';
import { SA_DISPATCH_PROMPT } from './prompt.ts';
import {
  buildWorkerCreateTool,
  type LlmLike,
  type SessionControllerLike,
} from './session-create.ts';
import {
  buildModelSetTool,
  buildWorkerSendTool,
  buildWorkerStopTool,
  type DispatchContext,
  registerDispatchTools,
} from './tools.ts';

/** 子行标识，与预设补丁一致。 */
export const name = 'sa-dispatch';

/** 全局服务、提示词与工具注册表；全局行停用时本子行随依赖下线。 */
export const inject = ['larkSuperAgent', 'systemPrompt', 'tools'];

/** 等待全局共享服务，并在该预设作用域注册能力。 */
export function apply(ctx: Context): void {
  ctx.inject(inject, (injected) => {
    const dispatchCtx = injected as DispatchContext;
    const service = dispatchCtx.larkSuperAgent;
    dispatchCtx.systemPrompt.section({
      name: 'sa-dispatch:instructions',
      order: 700,
      text: SA_DISPATCH_PROMPT,
    });
    registerDispatchTools(dispatchCtx);
    dispatchCtx.inject(['sessionController'], (scoped) => {
      const sessionController = scoped.get('sessionController') as
        | SessionControllerLike
        | undefined;
      if (sessionController === undefined) return;
      const reads = { get: (serviceName: string) => scoped.get(serviceName) };
      const definitions = [
        buildWorkerCreateTool({
          sessionController,
          llm: scoped.get('llm') as LlmLike | undefined,
          reads,
          service,
          logger: dispatchCtx.logger,
        }),
        buildWorkerSendTool({ service, sessionController, logger: dispatchCtx.logger }),
        buildWorkerStopTool({ service, sessionController }),
        buildModelSetTool({ service, sessionController, reads }),
      ];
      for (const definition of definitions) {
        try {
          scoped.tools.register(definition);
        } catch (error) {
          dispatchCtx.logger.warn(`sa-dispatch cannot register ${definition.name}`, error);
        }
      }
    });
  });
}
