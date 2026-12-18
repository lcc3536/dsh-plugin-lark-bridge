/**
 * KURO AI Gateway 人民币（¥）模型单价表与实时拉取缓存。
 * - 启动时无锁后台异步拉取 `https://ai-gateway.kurogames.com/api/pricing`（TTL 1 小时，失败静默降级）；
 * - 读路径同步直读当前不可变快照引用，写路径由 `inFlight` 单飞去重并在拉取完成后整表原子替换引用；
 * - 内置聊天模型与别名的静态快照作为离线兜底；
 * - 严格支持 input / cacheRead / cacheWrite / output 分桶及长上下文阶梯价（`long_context_threshold`）。
 */

/** KURO AI Gateway 线上实时定价接口。 */
export const KURO_PRICING_URL = 'https://ai-gateway.kurogames.com/api/pricing';

/** 默认在线定价刷新周期（1 小时）。 */
export const DEFAULT_PRICING_TTL_MS = 60 * 60 * 1000;

/** 默认拉取超时（毫秒）。 */
const DEFAULT_FETCH_TIMEOUT_MS = 8_000;

/** 单个模型的每百万 Token 人民币（¥）单价条目。 */
export interface ModelPriceEntry {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly longThreshold?: number;
  readonly longInput?: number;
  readonly longOutput?: number;
  readonly longCacheRead?: number;
  readonly longCacheWrite?: number;
}

/** 单步 Token 用量（DSH 分桶口径，各桶互斥）。 */
export interface TokenUsageLike {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

/** 单步费用计算结果。 */
export interface StepCostResult {
  readonly costCny: number;
  readonly longContext: boolean;
}

/** 聊天模型人民币单价快照，含网关、测试模型和直连模型。 */
export const KURO_CHAT_PRICING_SNAPSHOT: Readonly<Record<string, ModelPriceEntry>> = {
  'claude-haiku-4.5': { input: 7, output: 35, cacheRead: 0.7, cacheWrite: 8.75 },
  'claude-haiku-5.5': {
    input: 0.7,
    output: 3.5,
    cacheRead: 0.07,
    cacheWrite: 0.875,
    longThreshold: 100_000,
    longInput: 3.5,
    longOutput: 17.5,
    longCacheRead: 0.35,
    longCacheWrite: 4.375,
  },
  'claude-opus-4.8': { input: 35, output: 175, cacheRead: 3.5, cacheWrite: 43.75 },
  'claude-opus-5': { input: 35, output: 175, cacheRead: 3.5, cacheWrite: 43.75 },
  'claude-opus-5.5': { input: 28, output: 140, cacheRead: 1.4, cacheWrite: 35 },
  'claude-sonnet-5': { input: 21, output: 105, cacheRead: 2.1, cacheWrite: 26.25 },
  'claude-sonnet-5.5': { input: 14, output: 70, cacheRead: 1.4, cacheWrite: 17.5 },
  // 直连 DeepSeek 官方 API 人民币单价（每百万 Token，单位 ¥）
  'deepseek-chat': { input: 2, output: 3, cacheRead: 0.2 },
  'deepseek-reasoner': { input: 2, output: 3, cacheRead: 0.2 },
  'deepseek-v3': { input: 2, output: 8, cacheRead: 0.5 },
  'deepseek-v3.1': { input: 4, output: 12, cacheRead: 0.5 },
  'deepseek-v3.2': { input: 2, output: 3, cacheRead: 0.2 },
  'deepseek-r1': { input: 4, output: 16, cacheRead: 1 },
  'deepseek-v4.1-flash': { input: 2, output: 8, cacheRead: 0.04 },
  'deepseek-v4-flash-vision-exp': { input: 2, output: 8, cacheRead: 0.04 },
  'doubao-seed-2.1-pro': { input: 6, output: 30, cacheRead: 1.2 },
  'doubao-seed-2.1-turbo': { input: 3, output: 15, cacheRead: 0.6 },
  'doubao-seed-evolving': { input: 6, output: 30, cacheRead: 1.2 },
  'gemini-3.1-pro-preview': {
    input: 14,
    output: 84,
    cacheRead: 1.4,
    longThreshold: 200_000,
    longInput: 28,
    longOutput: 126,
    longCacheRead: 2.8,
  },
  'gemini-3.5-flash-lite': { input: 2.1, output: 17.5, cacheRead: 0.21 },
  'gemini-3.7-flash': { input: 5.25, output: 26.25, cacheRead: 0.525 },
  'gemini-3.8-flash': { input: 5.25, output: 26.25, cacheRead: 0.525 },
  'gemini-4-argon': { input: 14, output: 70, cacheRead: 0.7 },
  'gemini-4-carbon': { input: 28, output: 140, cacheRead: 1.4 },
  'gemini-4-hydrogen': { input: 10.5, output: 52.5, cacheRead: 0.525 },
  'gemini-4-neon': { input: 21, output: 105, cacheRead: 1.05 },
  'gemma-4-31b': { input: 0.15, output: 1.5 },
  'glm-5.1': {
    input: 4.2,
    output: 16.8,
    cacheRead: 0.42,
    cacheWrite: 5.25,
    longThreshold: 32_000,
    longInput: 5.6,
    longOutput: 19.6,
    longCacheRead: 0.56,
    longCacheWrite: 7,
  },
  'glm-5.2': { input: 5.6, output: 19.6, cacheRead: 1.4 },
  'glm-5.3': { input: 5.6, output: 19.6, cacheRead: 1.4 },
  'glm-5.3-flash': { input: 0.56, output: 1.96, cacheRead: 0.161 },
  'glm-5.4': { input: 8, output: 28, cacheRead: 2 },
  'gpt-5.4': {
    input: 14,
    output: 84,
    cacheRead: 1.4,
    longThreshold: 272_000,
    longInput: 28,
    longOutput: 126,
    longCacheRead: 2.8,
  },
  'gpt-5.5': {
    input: 28,
    output: 168,
    cacheRead: 2.8,
    longThreshold: 272_000,
    longInput: 56,
    longOutput: 252,
    longCacheRead: 5.6,
  },
  'gpt-5.6-luna': {
    input: 1.12,
    output: 6.72,
    cacheRead: 0.112,
    cacheWrite: 1.4,
    longThreshold: 272_000,
    longInput: 2.24,
    longOutput: 10.08,
    longCacheRead: 0.224,
    longCacheWrite: 2.8,
  },
  'gpt-5.6-sol': {
    input: 22.4,
    output: 112,
    cacheRead: 2.24,
    cacheWrite: 28,
    longThreshold: 272_000,
    longInput: 44.8,
    longOutput: 168,
    longCacheRead: 4.48,
    longCacheWrite: 56,
  },
  'gpt-5.6-terra': {
    input: 11.2,
    output: 67.2,
    cacheRead: 1.12,
    cacheWrite: 14,
    longThreshold: 272_000,
    longInput: 22.4,
    longOutput: 100.8,
    longCacheRead: 2.24,
    longCacheWrite: 28,
  },
  'gpt-6.1-sol': {
    input: 11.2,
    output: 56,
    cacheRead: 0.56,
    cacheWrite: 14,
    longThreshold: 272_000,
    longInput: 22.4,
    longOutput: 84,
    longCacheRead: 1.12,
    longCacheWrite: 28,
  },
  'gpt-6.1-terra': {
    input: 5.6,
    output: 28,
    cacheRead: 0.28,
    cacheWrite: 7,
    longThreshold: 272_000,
    longInput: 11.2,
    longOutput: 42,
    longCacheRead: 0.56,
    longCacheWrite: 14,
  },
  'gpt-6.2-astra': {
    input: 56,
    output: 280,
    cacheRead: 2.8,
    cacheWrite: 70,
    longThreshold: 272_000,
    longInput: 112,
    longOutput: 420,
    longCacheRead: 5.6,
    longCacheWrite: 140,
  },
  'gpt-6.2-sol': {
    input: 14,
    output: 70,
    cacheRead: 0.7,
    cacheWrite: 17.5,
    longThreshold: 272_000,
    longInput: 28,
    longOutput: 105,
    longCacheRead: 1.4,
    longCacheWrite: 35,
  },
  'gpt-6.3-astra': {
    input: 56,
    output: 280,
    cacheRead: 2.8,
    cacheWrite: 70,
    longThreshold: 272_000,
    longInput: 112,
    longOutput: 420,
    longCacheRead: 5.6,
    longCacheWrite: 140,
  },
  // 测试模型按正式模型的 20% 计费，长上下文门槛相同。
  'ink-knot-6.3-astra': {
    input: 11.2,
    output: 56,
    cacheRead: 0.56,
    cacheWrite: 14,
    longThreshold: 272_000,
    longInput: 22.4,
    longOutput: 84,
    longCacheRead: 1.12,
    longCacheWrite: 28,
  },
  'gpt-6-astra': {
    input: 56,
    output: 280,
    cacheRead: 5.6,
    cacheWrite: 70,
    longThreshold: 272_000,
    longInput: 112,
    longOutput: 420,
    longCacheRead: 11.2,
    longCacheWrite: 140,
  },
  'gpt-6-luna': {
    input: 0.56,
    output: 2.8,
    cacheRead: 0.056,
    cacheWrite: 0.7,
    longThreshold: 272_000,
    longInput: 1.12,
    longOutput: 4.2,
    longCacheRead: 0.112,
    longCacheWrite: 1.4,
  },
  'gpt-6-sol': {
    input: 11.2,
    output: 56,
    cacheRead: 1.12,
    cacheWrite: 14,
    longThreshold: 272_000,
    longInput: 22.4,
    longOutput: 84,
    longCacheRead: 2.24,
    longCacheWrite: 28,
  },
  'gpt-live-1': { input: 0, output: 5.8331 },
  'grok-4.6': { input: 14, output: 42, cacheRead: 3.5 },
  'grok-4.7': { input: 14, output: 42, cacheRead: 3.5 },
  hy3: { input: 1, output: 4, cacheRead: 0.25 },
  hy4: { input: 6, output: 18, cacheRead: 0.3 },
  'hy4-flash': { input: 0.1, output: 0.4, cacheRead: 0.004 },
  'jev-1.13.0': { input: 0.294, output: 0 },
  'kimi-k3': { input: 14, output: 70, cacheRead: 1.4 },
  'kimi-k3.1-pro': { input: 13, output: 68, cacheRead: 1.3, cacheWrite: 13 },
  'kimi-k3.1-pro-highspeed': { input: 26, output: 136, cacheRead: 1.3, cacheWrite: 26 },
  'minimax-m3': {
    input: 2.1,
    output: 8.4,
    cacheRead: 0.42,
    longThreshold: 512_000,
    longInput: 4.2,
    longOutput: 16.8,
    longCacheRead: 0.84,
  },
  'minimax-m3.1-flash': { input: 1, output: 4, cacheRead: 0.1 },
  'minimax-m4': { input: 5, output: 20, cacheRead: 0.3 },
  'qwen3.5-27b': {
    input: 0.42,
    output: 3.36,
    longThreshold: 128_000,
    longInput: 1.26,
    longOutput: 10.08,
  },
  'qwen3.6-flash': {
    input: 0.84,
    output: 5.04,
    cacheRead: 0.084,
    cacheWrite: 1.05,
    longThreshold: 256_000,
    longInput: 3.36,
    longOutput: 20.16,
    longCacheRead: 0.336,
    longCacheWrite: 4.2,
  },
  'qwen3.7-flash': {
    input: 0.2,
    output: 0.8,
    cacheRead: 0.02,
    cacheWrite: 0.25,
    longThreshold: 32_000,
    longInput: 0.6,
    longOutput: 2.4,
    longCacheRead: 0.06,
    longCacheWrite: 0.75,
  },
  'qwen3.7-max': { input: 8.4, output: 25.2, cacheRead: 0.84, cacheWrite: 10.5 },
  'qwen3.7-plus': {
    input: 1.4,
    output: 5.6,
    cacheRead: 0.14,
    cacheWrite: 1.75,
    longThreshold: 256_000,
    longInput: 4.2,
    longOutput: 16.8,
    longCacheRead: 0.42,
    longCacheWrite: 5.25,
  },
  'qwen3.8-27b': { input: 0.15, output: 1.5 },
  'qwen3.8-flash': { input: 0.8, output: 2.7, cacheRead: 0.1, cacheWrite: 1 },
  'qwen3.8-max': { input: 8.4, output: 25.2, cacheRead: 0.6972, cacheWrite: 10.5 },
  'qwen3.8-omni-flash': { input: 0.8, output: 2.7, cacheRead: 0.1 },
  'qwen4-max': { input: 7, output: 21, cacheRead: 0.5, cacheWrite: 8.75 },
  'qwen-audio-3.1-asr-flash-message': { input: 6, output: 4.5 },
  'qwen-flash': { input: 0.105, output: 1.05 },
};

/** 静态别名表（小写别名 -> 小写规范模型名）。 */
export const KURO_MODEL_ALIASES: Readonly<Record<string, string>> = {
  'claude-haiku-4-5': 'claude-haiku-4.5',
  'claude-haiku-4-5-20251001': 'claude-haiku-4.5',
  'claude-haiku-5-5': 'claude-haiku-5.5',
  'claude-opus-4-8': 'claude-opus-4.8',
  'claude-opus-5-5': 'claude-opus-5.5',
  'claude-sonnet-5-5': 'claude-sonnet-5.5',
  'deepseek-v4-flash': 'deepseek-v4.1-flash',
  'deepseek-v4-pro': 'deepseek-v4.1-flash',
  'doubao-seed-2-1-pro': 'doubao-seed-2.1-pro',
  'doubao-seed-2-1-pro-260628': 'doubao-seed-2.1-pro',
  'doubao-seed-2-1-turbo': 'doubao-seed-2.1-turbo',
  'doubao-seed-2-1-turbo-260628': 'doubao-seed-2.1-turbo',
  'glm-5-1': 'glm-5.1',
  'glm-5-2': 'glm-5.2',
  'glm-5-3': 'glm-5.3',
  'glm-5-3-flash': 'glm-5.3-flash',
  'glm-5-4': 'glm-5.4',
  hunyuan3: 'hy3',
  'hunyuan-3': 'hy3',
  hunyuan4: 'hy4',
  'hunyuan-4': 'hy4',
  'qwen3-6-flash': 'qwen3.6-flash',
  'qwen3-7-flash': 'qwen3.7-flash',
  'qwen3-7-plus': 'qwen3.7-plus',
  'qwen3-8-omni-flash': 'qwen3.8-omni-flash',
};

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonNegNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** 归一模型名：去空白、转小写、剥离 `provider/` 前缀。 */
function normalizeModelKey(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

/** 解析 KURO `/api/pricing` JSON 响应，提取全部 `model_type === 'chat'` 模型与别名。 */
export function parseGatewayPricingPayload(payload: unknown): {
  readonly entries: Record<string, ModelPriceEntry>;
  readonly aliases: Record<string, string>;
} {
  const entries: Record<string, ModelPriceEntry> = {};
  const aliases: Record<string, string> = {};
  if (typeof payload !== 'object' || payload === null) return { entries, aliases };
  const models = (payload as Record<string, unknown>)['models'];
  if (typeof models !== 'object' || models === null) return { entries, aliases };

  for (const rawItem of Object.values(models as Record<string, unknown>)) {
    if (typeof rawItem !== 'object' || rawItem === null) continue;
    const item = rawItem as Record<string, unknown>;
    if (item['model_type'] !== 'chat') continue;
    const rawName = typeof item['model_name'] === 'string' ? item['model_name'].trim() : '';
    if (rawName === '') continue;
    const input = finiteNumber(item['prompt_cost_per_1m_cny']);
    const output = finiteNumber(item['completion_cost_per_1m_cny']);
    if (input === undefined || output === undefined) continue;

    const key = rawName.toLowerCase();
    const cacheRead = finiteNumber(item['cache_read_cost_per_1m_cny']);
    const cacheWrite = finiteNumber(item['cache_write_cost_per_1m_cny']);
    const longThreshold = finiteNumber(item['long_context_threshold']);
    const longInput = finiteNumber(item['long_prompt_cost_per_1m_cny']);
    const longOutput = finiteNumber(item['long_completion_cost_per_1m_cny']);
    const longCacheRead = finiteNumber(item['long_cache_read_cost_per_1m_cny']);
    const longCacheWrite = finiteNumber(item['long_cache_write_cost_per_1m_cny']);

    entries[key] = {
      input,
      output,
      ...(cacheRead === undefined ? {} : { cacheRead }),
      ...(cacheWrite === undefined ? {} : { cacheWrite }),
      ...(longThreshold === undefined ? {} : { longThreshold }),
      ...(longInput === undefined ? {} : { longInput }),
      ...(longOutput === undefined ? {} : { longOutput }),
      ...(longCacheRead === undefined ? {} : { longCacheRead }),
      ...(longCacheWrite === undefined ? {} : { longCacheWrite }),
    };

    const rawAliases = item['aliases'];
    if (Array.isArray(rawAliases)) {
      for (const alias of rawAliases) {
        if (typeof alias !== 'string') continue;
        const normalized = alias.trim().toLowerCase();
        if (normalized !== '' && normalized !== key) aliases[normalized] = key;
      }
    }
  }
  return { entries, aliases };
}

/** 格式化人民币金额：0 显示 `¥0.00`，极小非零保留 3 位小数，其余保留 2 位小数。 */
export function formatCny(costCny: number): string {
  if (!Number.isFinite(costCny) || costCny <= 0) return '¥0.00';
  if (costCny < 0.01) return `¥${costCny.toFixed(3)}`;
  return `¥${costCny.toFixed(2)}`;
}

/** `PricingCatalog` 配置选项。 */
export interface PricingCatalogOptions {
  readonly url?: string;
  readonly ttlMs?: number;
  readonly fetchTimeoutMs?: number;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly now?: () => number;
}

/**
 * 内存定价目录：默认加载 63 模型静态快照，支持按 TTL 异步刷新线上 KURO AI Gateway 定价。
 */
export class PricingCatalog {
  private readonly url: string;
  private readonly ttlMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly now: () => number;
  private entries: Record<string, ModelPriceEntry> = { ...KURO_CHAT_PRICING_SNAPSHOT };
  private aliases: Record<string, string> = { ...KURO_MODEL_ALIASES };
  private lastFetchedAt = 0;
  private inFlight: Promise<boolean> | null = null;

  constructor(options: PricingCatalogOptions = {}) {
    this.url = options.url ?? KURO_PRICING_URL;
    this.ttlMs = options.ttlMs ?? DEFAULT_PRICING_TTL_MS;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
  }

  /** 按模型名查单价（支持大小写无关、`provider/model` 前缀、别名与日期后缀剥离）。 */
  lookup(model: string): ModelPriceEntry | undefined {
    const key = normalizeModelKey(model);
    if (key === '') return undefined;
    const direct = this.entries[key];
    if (direct !== undefined) return direct;
    const aliased = this.aliases[key];
    if (aliased !== undefined) return this.entries[aliased];
    const withoutDate = key.replace(/-\d{8}$/, '');
    if (withoutDate !== key) {
      const stripped = this.entries[withoutDate] ?? this.entries[this.aliases[withoutDate] ?? ''];
      if (stripped !== undefined) return stripped;
    }
    return undefined;
  }

  /** 按 DSH 互斥分桶计算单步人民币费用与是否触发长上下文阶梯价。 */
  computeStepCost(model: string, usage: TokenUsageLike): StepCostResult | undefined {
    const entry = this.lookup(model);
    if (entry === undefined) return undefined;
    const uncachedInput = nonNegNumber(usage.inputTokens);
    const cacheRead = nonNegNumber(usage.cacheReadTokens);
    const cacheWrite = nonNegNumber(usage.cacheWriteTokens);
    const output = nonNegNumber(usage.outputTokens);
    const totalPrompt = uncachedInput + cacheRead + cacheWrite;

    const longContext = entry.longThreshold !== undefined && totalPrompt > entry.longThreshold;
    const pIn = longContext ? (entry.longInput ?? entry.input) : entry.input;
    const pOut = longContext ? (entry.longOutput ?? entry.output) : entry.output;
    const pCr = longContext
      ? (entry.longCacheRead ?? entry.cacheRead ?? pIn)
      : (entry.cacheRead ?? pIn);
    const pCw = longContext
      ? (entry.longCacheWrite ?? entry.cacheWrite ?? pIn)
      : (entry.cacheWrite ?? pIn);

    const costCny =
      (uncachedInput * pIn + cacheRead * pCr + cacheWrite * pCw + output * pOut) / 1_000_000;
    return { costCny, longContext };
  }

  /** 距上次拉取超过 TTL 时在后台触发一次刷新，不阻塞调用方。 */
  maybeRefresh(): void {
    if (this.inFlight !== null) return;
    if (this.lastFetchedAt > 0 && this.now() - this.lastFetchedAt < this.ttlMs) return;
    void this.refresh();
  }

  /** 立即从线上接口刷新定价；任何网络或解析异常均静默降级保留现有表并返回 false。 */
  async refresh(): Promise<boolean> {
    if (this.inFlight !== null) return this.inFlight;
    const task = this.doRefresh().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = task;
    return task;
  }

  private async doRefresh(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.fetchTimeoutMs);
    try {
      const response = await this.fetchImpl(this.url, { signal: controller.signal });
      if (!response.ok) return false;
      const payload = (await response.json()) as unknown;
      const parsed = parseGatewayPricingPayload(payload);
      if (Object.keys(parsed.entries).length === 0) return false;
      this.entries = { ...KURO_CHAT_PRICING_SNAPSHOT, ...parsed.entries };
      this.aliases = { ...KURO_MODEL_ALIASES, ...parsed.aliases };
      this.lastFetchedAt = this.now();
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
