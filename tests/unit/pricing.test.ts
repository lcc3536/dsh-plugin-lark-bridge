import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_PRICING_TTL_MS,
  formatCny,
  KURO_CHAT_PRICING_SNAPSHOT,
  PricingCatalog,
  parseGatewayPricingPayload,
} from '../../src/pricing.ts';

describe('pricing', () => {
  it('内置 71 个人民币静态快照、1 小时默认 TTL 与别名查找', () => {
    expect(DEFAULT_PRICING_TTL_MS).toBe(60 * 60 * 1000);
    expect(Object.keys(KURO_CHAT_PRICING_SNAPSHOT)).toHaveLength(71);
    const catalog = new PricingCatalog();

    expect(catalog.lookup('deepseek-chat')).toEqual({
      input: 2,
      output: 3,
      cacheRead: 0.2,
    });
    expect(catalog.lookup('deepseek-reasoner')).toEqual({
      input: 2,
      output: 3,
      cacheRead: 0.2,
    });
    expect(catalog.lookup('deepseek-r1')).toEqual({
      input: 4,
      output: 16,
      cacheRead: 1,
    });

    expect(catalog.lookup('gemini-4-neon')).toEqual({
      input: 21,
      output: 105,
      cacheRead: 1.05,
    });
    expect(catalog.lookup('kuro/GEMINI-4-NEON')).toEqual({
      input: 21,
      output: 105,
      cacheRead: 1.05,
    });
    expect(catalog.lookup('claude-sonnet-5-5')).toEqual({
      input: 14,
      output: 70,
      cacheRead: 1.4,
      cacheWrite: 17.5,
    });
    expect(catalog.lookup('hunyuan-4')).toEqual({
      input: 6,
      output: 18,
      cacheRead: 0.3,
    });
    expect(catalog.lookup('claude-haiku-4-5-20260101')).toEqual({
      input: 7,
      output: 35,
      cacheRead: 0.7,
      cacheWrite: 8.75,
    });
    expect(catalog.lookup('   ')).toBeUndefined();
    expect(catalog.lookup('nonexistent-model-xyz')).toBeUndefined();
  });

  it('校验 HY4 Flash 和 Astra 6.3 两档四项单价', () => {
    const catalog = new PricingCatalog();
    expect(catalog.lookup('hy4-flash')).toEqual({ input: 0.1, output: 0.4, cacheRead: 0.004 });
    expect(catalog.lookup('gpt-6.3-astra')).toEqual({
      input: 56,
      output: 280,
      cacheRead: 2.8,
      cacheWrite: 70,
      longThreshold: 272_000,
      longInput: 112,
      longOutput: 420,
      longCacheRead: 5.6,
      longCacheWrite: 140,
    });
    expect(catalog.lookup('kuro/ink-knot-6.3-astra')).toEqual({
      input: 11.2,
      output: 56,
      cacheRead: 0.56,
      cacheWrite: 14,
      longThreshold: 272_000,
      longInput: 22.4,
      longOutput: 84,
      longCacheRead: 1.12,
      longCacheWrite: 28,
    });
  });

  it.each([272_000, 272_001])('提示词总量 %i 时测试模型按正式价的 20% 计费', (total) => {
    const catalog = new PricingCatalog();
    const usage = {
      inputTokens: total - 210_000,
      cacheReadTokens: 200_000,
      cacheWriteTokens: 10_000,
      outputTokens: 1000,
    };
    const standard = catalog.computeStepCost('gpt-6.3-astra', usage);
    const discounted = catalog.computeStepCost('ink-knot-6.3-astra', usage);
    expect(standard?.longContext).toBe(total > 272_000);
    expect(discounted?.longContext).toBe(total > 272_000);
    expect(discounted?.costCny).toBeCloseTo((standard?.costCny ?? NaN) / 5, 10);
  });

  it('按 DSH 互斥分桶计算人民币费用与长上下文阶梯价', () => {
    const catalog = new PricingCatalog();

    const normal = catalog.computeStepCost('gemini-4-neon', {
      inputTokens: 10_000,
      cacheReadTokens: 100_000,
      cacheWriteTokens: 0,
      outputTokens: 2_000,
    });
    expect(normal).toBeDefined();
    expect(normal?.longContext).toBe(false);
    // (10_000*21 + 100_000*1.05 + 2_000*105) / 1_000_000 = 0.525
    expect(normal?.costCny).toBeCloseTo(0.525, 6);

    // 触发长上下文阶梯价（claude-haiku-5.5 threshold = 100_000）
    const longCtx = catalog.computeStepCost('claude-haiku-5.5', {
      inputTokens: 50_000,
      cacheReadTokens: 60_000,
      cacheWriteTokens: 10_000,
      outputTokens: 1_000,
    });
    expect(longCtx?.longContext).toBe(true);
    // (50_000*3.5 + 60_000*0.35 + 10_000*4.375 + 1_000*17.5) / 1_000_000 = 0.25725
    expect(longCtx?.costCny).toBeCloseTo(0.25725, 6);

    // 无 cacheRead/cacheWrite 的模型按 input 价兜底，且未知模型返回 undefined
    const noCacheField = catalog.computeStepCost('gemma-4-31b', {
      inputTokens: 1_000,
      cacheReadTokens: 1_000,
      cacheWriteTokens: 1_000,
      outputTokens: 1_000,
    });
    expect(noCacheField?.costCny).toBeCloseTo((3_000 * 0.15 + 1_000 * 1.5) / 1_000_000, 8);
    expect(catalog.computeStepCost('unknown-model', { inputTokens: 100 })).toBeUndefined();
  });

  it('formatCny 格式化 0、极小非零与常规人民币金额', () => {
    expect(formatCny(0)).toBe('¥0.00');
    expect(formatCny(-1)).toBe('¥0.00');
    expect(formatCny(Number.NaN)).toBe('¥0.00');
    expect(formatCny(0.0034)).toBe('¥0.003');
    expect(formatCny(0.3)).toBe('¥0.30');
    expect(formatCny(12.345)).toBe('¥12.35');
  });

  it('parseGatewayPricingPayload 仅提取合法 chat 模型与别名并忽略非法字段', () => {
    expect(parseGatewayPricingPayload(null)).toEqual({ entries: {}, aliases: {} });
    expect(parseGatewayPricingPayload({ models: null })).toEqual({ entries: {}, aliases: {} });

    const parsed = parseGatewayPricingPayload({
      models: {
        bad: null,
        embed: { model_type: 'embedding', model_name: 'emb-1', prompt_cost_per_1m_cny: 1 },
        emptyName: { model_type: 'chat', model_name: '  ', prompt_cost_per_1m_cny: 1 },
        missingCost: { model_type: 'chat', model_name: 'm0', prompt_cost_per_1m_cny: -1 },
        ok: {
          model_type: 'chat',
          model_name: 'Custom-Chat-1',
          aliases: ['custom-1', 123, 'custom-chat-1', ' '],
          prompt_cost_per_1m_cny: 10,
          completion_cost_per_1m_cny: 40,
          cache_read_cost_per_1m_cny: 1,
          cache_write_cost_per_1m_cny: 12.5,
          long_context_threshold: 200_000,
          long_prompt_cost_per_1m_cny: 20,
          long_completion_cost_per_1m_cny: 80,
          long_cache_read_cost_per_1m_cny: 2,
          long_cache_write_cost_per_1m_cny: 25,
        },
      },
    });
    expect(parsed.entries['custom-chat-1']).toEqual({
      input: 10,
      output: 40,
      cacheRead: 1,
      cacheWrite: 12.5,
      longThreshold: 200_000,
      longInput: 20,
      longOutput: 80,
      longCacheRead: 2,
      longCacheWrite: 25,
    });
    expect(parsed.aliases).toEqual({ 'custom-1': 'custom-chat-1' });
  });

  it('refresh 支持线上刷新、TTL 跳过、并发复用与失败静默降级', async () => {
    let clock = 1_000;
    const fetchMock = vi.fn<typeof globalThis.fetch>();

    // 1) 成功刷新并合并新模型
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          models: {
            newModel: {
              model_type: 'chat',
              model_name: 'brand-new-llm',
              prompt_cost_per_1m_cny: 5,
              completion_cost_per_1m_cny: 20,
            },
          },
        }),
        { status: 200 },
      ),
    );
    const catalog = new PricingCatalog({
      fetchImpl: fetchMock,
      ttlMs: 60_000,
      now: () => clock,
    });
    const [r1, r2] = await Promise.all([catalog.refresh(), catalog.refresh()]);
    expect(r1).toBe(true);
    expect(r2).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(catalog.lookup('brand-new-llm')).toEqual({ input: 5, output: 20 });

    // TTL 内 maybeRefresh 不重复请求
    clock += 10_000;
    catalog.maybeRefresh();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 2) HTTP 非 200 返回 false 且保留已有表
    fetchMock.mockResolvedValueOnce(new Response('err', { status: 503 }));
    expect(await catalog.refresh()).toBe(false);
    expect(catalog.lookup('brand-new-llm')).toEqual({ input: 5, output: 20 });

    // 3) 空 payload 返回 false
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ models: {} }), { status: 200 }));
    expect(await catalog.refresh()).toBe(false);

    // 4) 网络抛错静默降级返回 false
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    expect(await catalog.refresh()).toBe(false);
    expect(catalog.lookup('gemini-4-neon')).toBeDefined();

    // TTL 过期后 maybeRefresh 触发后台刷新
    clock += 120_000;
    fetchMock.mockResolvedValueOnce(new Response('err', { status: 500 }));
    catalog.maybeRefresh();
    catalog.maybeRefresh(); // inFlight 去重
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});
