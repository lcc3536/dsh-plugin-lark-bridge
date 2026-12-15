/**
 * 历史会话日志权威回填器：异步读取 DSH 落盘的 `session.v4.jsonl.zstd`（或多帧 Zstd / 明文 JSONL），
 * 还原会话的权威累计花费、轮次、最新模型/推理级别与最近一轮完整快照，
 * 并通过 `subagent/catalog` 递归归集所有子代理会话的费用，彻底消灭重启后的 `0ms` 残缺行与费用偏差。
 */
import { access, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { zstdDecompress } from 'node:zlib';
import type { PricingCatalog } from './pricing.ts';
import {
  type SessionBackfillData,
  type SessionEventLike,
  TurnMetricsCollector,
} from './turn-metrics.ts';

const zstdDecompressAsync = promisify(zstdDecompress);
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const MAX_SUBAGENT_DEPTH = 4;

/**
 * 异步解压单帧或多帧拼接的 Zstd 缓冲区为 UTF-8 文本（在 libuv 线程池运行，不阻塞主事件循环）。
 * Node.js `zlib.zstdDecompress` 单次调用仅解码首帧，因此需按 Zstd 魔数逐帧解码；
 * 若某切片解码失败（可能是载荷内偶现 4 字节魔数导致误切，也可能是尾部崩溃截断帧），
 * 会向后顺延合并下一个魔数区间重试，彻底免疫载荷内伪魔数同时容忍尾部截断帧。
 */
export async function decompressZstdFrames(buf: Buffer): Promise<string> {
  if (buf.length === 0) return '';
  const offsets: number[] = [];
  let cursor = 0;
  while (cursor < buf.length) {
    const idx = buf.indexOf(ZSTD_MAGIC, cursor);
    if (idx === -1) break;
    offsets.push(idx);
    cursor = idx + 4;
  }
  if (offsets.length === 0) return '';
  const chunks: string[] = [];
  let i = 0;
  while (i < offsets.length) {
    const start = offsets[i] ?? 0;
    let decoded = false;
    // 从最近的下一个魔数边界尝试解码；若失败（如载荷内偶现伪魔数），向后顺延边界重试。
    for (let next = i + 1; next <= offsets.length; next += 1) {
      const end = next < offsets.length ? (offsets[next] ?? buf.length) : buf.length;
      try {
        const out = await zstdDecompressAsync(buf.subarray(start, end));
        chunks.push(out.toString('utf8'));
        i = next;
        decoded = true;
        break;
      } catch {
        // 继续顺延边界尝试，或最终认定为损坏/截断帧跳过。
      }
    }
    if (!decoded) {
      i += 1;
    }
  }
  return chunks.join('');
}

/** 解析 JSONL 文本为 `SessionEventLike` 列表，跳过空行与损坏行。 */
export function parseSessionEventLines(text: string): SessionEventLike[] {
  const events: SessionEventLike[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line === '') continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec['type'] === 'string') {
          events.push({
            type: rec['type'],
            ...(typeof rec['time'] === 'number' ? { time: rec['time'] } : {}),
            ...(rec['data'] === undefined ? {} : { data: rec['data'] }),
          });
        }
      }
    } catch {
      // 跳过截断行。
    }
  }
  return events;
}

/** 在 `<dshHome>/sessions/<workspace>/<sessionId>/` 下定位该会话的最新持久化日志文件（并行探测各工作区）。 */
export async function findSessionLogFile(
  sessionId: string,
  dshHome: string = process.env['DSH_HOME'] ?? join(homedir(), '.dsh'),
): Promise<string | undefined> {
  const sessionsRoot = join(dshHome, 'sessions');
  let workspaceDirs: string[];
  try {
    workspaceDirs = await readdir(sessionsRoot);
  } catch {
    return undefined;
  }
  const candidates = ['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.jsonl'];
  const matches = await Promise.all(
    workspaceDirs.map(async (wsDir): Promise<string | undefined> => {
      const sessionDir = join(sessionsRoot, wsDir, sessionId);
      for (const candidate of candidates) {
        const fullPath = join(sessionDir, candidate);
        try {
          await access(fullPath);
          return fullPath;
        } catch {
          // 继续探测下一个候选项
        }
      }
      return undefined;
    }),
  );
  return matches.find((item): item is string => item !== undefined);
}

/** 读取并解码单个会话日志文件为事件数组；文件不存在或不可读时返回 undefined。 */
export async function readSessionLogEvents(
  filePath: string,
): Promise<SessionEventLike[] | undefined> {
  let buf: Buffer;
  try {
    buf = await readFile(filePath);
  } catch {
    return undefined;
  }
  const text = filePath.endsWith('.zstd') ? await decompressZstdFrames(buf) : buf.toString('utf8');
  if (text.trim() === '') return [];
  return parseSessionEventLines(text);
}

/** 从已解析的事件列表中提取所有去重后的 `subagent/catalog` 子会话 ID。 */
function extractSubagentChildIds(events: readonly SessionEventLike[]): string[] {
  const ids = new Set<string>();
  const addId = (raw: unknown): void => {
    if (typeof raw === 'string' && raw.trim() !== '') {
      ids.add(raw.trim());
    }
  };
  for (const event of events) {
    if (event.type !== 'subagent/catalog') continue;
    const data =
      typeof event.data === 'object' && event.data !== null && !Array.isArray(event.data)
        ? (event.data as Record<string, unknown>)
        : undefined;
    addId(data?.['childId']);
    addId(data?.['childSessionId']);
    if (Array.isArray(data?.['agents'])) {
      for (const item of data['agents']) {
        if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          addId(rec['sessionId'] ?? rec['childId']);
        }
      }
    }
  }
  return [...ids];
}

/** 回放单个会话及其递归子代理日志，产出权威 `SessionBackfillData`。 */
export async function backfillSessionFromDisk(
  sessionId: string,
  options: {
    readonly pricing: PricingCatalog;
    readonly isDispatch?: boolean;
    readonly dshHome?: string;
    /** 截断时间戳（epoch ms）：仅回放早于该时间的历史事件，避免与本进程已观测到的 live 增量重复计数。 */
    readonly cutoffTimeMs?: number;
  },
): Promise<SessionBackfillData | undefined> {
  const visited = new Set<string>([sessionId]);
  const cutoffTimeMs = options.cutoffTimeMs;
  const filterByCutoff = (rawEvents: readonly SessionEventLike[]): SessionEventLike[] => {
    if (cutoffTimeMs === undefined) return [...rawEvents];
    const filtered: SessionEventLike[] = [];
    let lastSeenTime: number | undefined;
    for (const ev of rawEvents) {
      if (typeof ev.time === 'number' && Number.isFinite(ev.time)) {
        lastSeenTime = ev.time;
        if (ev.time < cutoffTimeMs) {
          filtered.push(ev);
        }
      } else if (lastSeenTime !== undefined && lastSeenTime < cutoffTimeMs) {
        // 无 time 字段的事件仅在已处于早于 cutoff 的上下文中沿用前序时间戳，
        // 避免文件头部缺失 time 的新事件被当作 0 < cutoffTimeMs 而重复计入。
        filtered.push(ev);
      }
    }
    return filtered;
  };

  const mainFile = await findSessionLogFile(sessionId, options.dshHome);
  if (mainFile === undefined) return undefined;
  const rawMainEvents = await readSessionLogEvents(mainFile);
  if (rawMainEvents === undefined || rawMainEvents.length === 0) return undefined;
  const mainEvents = filterByCutoff(rawMainEvents);
  if (mainEvents.length === 0) return undefined;

  const isDispatch = options.isDispatch === true;
  const replay = new TurnMetricsCollector({
    pricing: options.pricing,
    isDispatchSession: (id) => isDispatch && id === sessionId,
  });
  for (const event of mainEvents) {
    replay.recordEvent(sessionId, event);
  }

  // 递归归集 subagent/catalog 中登记的子代理会话费用（受 cutoffTimeMs 同步截断，防双算），
  // 同时收集历史父子拓扑关系，供 applyBackfill 回填到 childToParent 以承接重启后存量子代理的 live 费用。
  let subagentCostCny = 0;
  let hasSubagentCost = false;
  let hasSubagentUnpriced = false;
  const subagentLinks: { readonly childId: string; readonly parentId: string }[] = [];

  const collectChildren = async (
    parentId: string,
    parentEvents: readonly SessionEventLike[],
    depth: number,
  ): Promise<void> => {
    if (depth > MAX_SUBAGENT_DEPTH) return;
    const childIds = extractSubagentChildIds(parentEvents);
    for (const childId of childIds) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      subagentLinks.push({ childId, parentId });
      const childFile = await findSessionLogFile(childId, options.dshHome);
      if (childFile === undefined) continue;
      const rawChildEvents = await readSessionLogEvents(childFile);
      if (rawChildEvents === undefined || rawChildEvents.length === 0) continue;
      const childEvents = filterByCutoff(rawChildEvents);
      if (childEvents.length === 0) continue;
      const childReplay = new TurnMetricsCollector({ pricing: options.pricing });
      for (const ev of childEvents) {
        childReplay.recordEvent(childId, ev);
      }
      const childPersisted = childReplay.persistedMetrics(childId);
      if (childPersisted?.cumulativeCostCny !== undefined) {
        subagentCostCny += childPersisted.cumulativeCostCny;
        hasSubagentCost = true;
      }
      const childSnap = childReplay.snapshot(childId);
      if (childSnap?.hasUnpricedCumulative === true || childSnap?.hasUnpricedStep === true) {
        hasSubagentUnpriced = true;
      }
      await collectChildren(childId, childEvents, depth + 1);
    }
  };
  await collectChildren(sessionId, mainEvents, 1);

  const persisted = replay.persistedMetrics(sessionId);
  const lastSnap = replay.snapshot(sessionId);
  const baseCumulative = persisted?.cumulativeCostCny ?? 0;
  const hasCumulativeCost = persisted?.cumulativeCostCny !== undefined || hasSubagentCost;
  const totalCumulativeCostCny = hasCumulativeCost
    ? Number((baseCumulative + subagentCostCny).toFixed(6))
    : undefined;
  const hasUnpricedCumulative = lastSnap?.hasUnpricedCumulative === true || hasSubagentUnpriced;

  const adjustedLastCompleted =
    lastSnap === undefined
      ? undefined
      : {
          ...lastSnap,
          ...(totalCumulativeCostCny === undefined
            ? {}
            : { cumulativeCostCny: totalCumulativeCostCny }),
          ...(hasUnpricedCumulative ? { hasUnpricedCumulative: true } : {}),
        };

  const lastModel = replay.lastModel(sessionId);
  const lastReasoningEffort = replay.lastReasoningEffort(sessionId);

  return {
    turns: replay.turnCount(sessionId),
    ...(totalCumulativeCostCny === undefined ? {} : { cumulativeCostCny: totalCumulativeCostCny }),
    hasCumulativeCost,
    hasUnpricedCumulative,
    compactionCount: lastSnap?.compactionCount ?? 0,
    ...(lastSnap?.contextWindow === undefined ? {} : { contextWindow: lastSnap.contextWindow }),
    ...(lastModel === undefined ? {} : { lastModel }),
    ...(lastReasoningEffort === undefined ? {} : { lastReasoningEffort }),
    ...(adjustedLastCompleted === undefined ? {} : { lastCompleted: adjustedLastCompleted }),
    ...(subagentLinks.length === 0 ? {} : { subagentLinks }),
  };
}
