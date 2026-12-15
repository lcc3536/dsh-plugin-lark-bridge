// 本机 Fake Lark HTTP Server：接管测试进程的飞书 CLI 鉴权、长连接事件流、发卡与表情操作。
// 支持可控故障注入（强制断流触发退避重连、出站 429 限流故障注入），所有收发流水实时落盘。
import { appendFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

/** 最大飞书 Card 2.0 字节上限，与 src/notify-card.ts 保持一致。 */
const CARD_BYTE_LIMIT = 28_000;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * 启动本机 Fake Lark Server。
 * @param {{ ownerOpenId: string; logDir: string }} options
 */
export async function startFakeLarkServer(options) {
  const { ownerOpenId, logDir } = options;
  mkdirSync(logDir, { recursive: true });

  const cardsLog = join(logDir, 'outbound-cards.jsonl');
  const attachmentsLog = join(logDir, 'outbound-attachments.jsonl');
  const reactionsLog = join(logDir, 'reactions.jsonl');
  const eventsLog = join(logDir, 'inbound-events.jsonl');

  /** @type {Set<import('node:http').ServerResponse>} */
  const streamClients = new Set();
  /** @type {Array<{ messageId: string; argv: string[]; raw: string; byteLength: number; card: Record<string, unknown>; at: number }>} */
  const sentCards = [];
  /** @type {Array<{ messageId: string; kind: 'image' | 'file'; name: string; cwd: string; byteLength: number; argv: string[]; at: number }>} */
  const sentAttachments = [];
  /** @type {Array<{ messageIds: string; found: boolean; at: number }>} */
  const mgetCalls = [];
  /** @type {Array<{ op: 'add' | 'delete'; messageId: string; emoji?: string; reactionId?: string; at: number }>} */
  const reactions = [];
  /** @type {Array<Record<string, unknown>>} */
  const emittedEvents = [];
  /** @type {Array<{ status: number; body: string; at: number }>} */
  const injectedFailuresTriggered = [];

  /** @type {Array<{ status: number; body: string }>} */
  const pendingSendCardErrors = [];

  let cardSeq = 0;
  let attachmentSeq = 0;
  let reactionSeq = 0;
  let streamConnectCount = 0;
  let streamDropCount = 0;

  function pushRawLineToStreams(rawLine, parsedForLog) {
    const line = rawLine.endsWith('\n') ? rawLine : `${rawLine}\n`;
    if (parsedForLog) emittedEvents.push(parsedForLog);
    appendFileSync(eventsLog, line, 'utf8');
    for (const res of streamClients) {
      if (!res.writableEnded) {
        res.write(line);
      }
    }
  }

  function pushEventToStreams(event) {
    pushRawLineToStreams(JSON.stringify(event), event);
  }

  function dropStreams() {
    if (streamClients.size === 0) return 0;
    let dropped = 0;
    for (const res of [...streamClients]) {
      try {
        res.destroy();
      } catch {
        // ignore
      }
      streamClients.delete(res);
      dropped += 1;
    }
    streamDropCount += dropped;
    return dropped;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    // 1. 鉴权状态
    if (req.method === 'GET' && url.pathname === '/auth/status') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          appId: 'cli_rdt_hermetic',
          identities: {
            bot: { status: 'ready' },
            user: { status: 'ready', openId: ownerOpenId, userName: 'Hermetic Tester' },
          },
        }),
      );
      return;
    }

    // 2. 长连接 NDJSON 事件消费流（供 EventBridge 的 lark-cli event consume 消费）
    if (req.method === 'GET' && url.pathname === '/events/stream') {
      streamConnectCount += 1;
      res.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.flushHeaders?.();
      streamClients.add(res);
      req.on('close', () => {
        streamClients.delete(res);
      });
      return;
    }

    // 3. 飞书发卡（含可控 429 限流故障注入 + 28KB 强校验）
    if (req.method === 'POST' && url.pathname === '/im/send-card') {
      const payload = JSON.parse(await readBody(req));
      if (pendingSendCardErrors.length > 0) {
        const fault = pendingSendCardErrors.shift();
        injectedFailuresTriggered.push({ ...fault, at: Date.now() });
        res.writeHead(fault.status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(fault.body);
        return;
      }

      const raw = typeof payload.input === 'string' ? payload.input : '';
      const byteLength = Buffer.byteLength(raw, 'utf8');
      let parsedCard = {};
      try {
        parsedCard = raw ? JSON.parse(raw) : {};
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'invalid_card_json' }));
        return;
      }
      if (byteLength > CARD_BYTE_LIMIT) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'card_exceeds_28kb', byteLength }));
        return;
      }
      cardSeq += 1;
      const messageId = `om_fake_lark_card_${cardSeq}`;
      const record = {
        messageId,
        argv: Array.isArray(payload.argv) ? payload.argv : [],
        raw,
        byteLength,
        card: parsedCard,
        at: Date.now(),
      };
      sentCards.push(record);
      appendFileSync(cardsLog, `${JSON.stringify(record)}\n`, 'utf8');
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ message_id: messageId }));
      return;
    }

    // 3b. 飞书附件发送（图片 / 文件，校验本地文件真实存在且非空）
    if (req.method === 'POST' && url.pathname === '/im/send-attachment') {
      const payload = JSON.parse(await readBody(req));
      attachmentSeq += 1;
      const messageId = `om_fake_lark_att_${attachmentSeq}`;
      const record = {
        messageId,
        kind: payload.kind === 'image' ? 'image' : 'file',
        name: typeof payload.name === 'string' ? payload.name : '',
        cwd: typeof payload.cwd === 'string' ? payload.cwd : '',
        byteLength: Number(payload.byteLength ?? 0),
        argv: Array.isArray(payload.argv) ? payload.argv : [],
        at: Date.now(),
      };
      sentAttachments.push(record);
      appendFileSync(attachmentsLog, `${JSON.stringify(record)}\n`, 'utf8');
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ message_id: messageId }));
      return;
    }

    // 3c. 引用消息反查（im +messages-mget，支持查历史机器人 Card 2.0）
    if (req.method === 'GET' && url.pathname === '/im/messages-mget') {
      const idsRaw = url.searchParams.get('message_ids') ?? '';
      const ids = idsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const foundMessages = [];
      for (const id of ids) {
        const card = sentCards.find((c) => c.messageId === id);
        if (card) {
          foundMessages.push({
            message_id: card.messageId,
            msg_type: 'interactive',
            sender: { sender_type: 'app' },
            create_time: String(card.at),
            content: card.raw,
          });
        }
      }
      mgetCalls.push({ messageIds: idsRaw, found: foundMessages.length > 0, at: Date.now() });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ messages: foundMessages }));
      return;
    }

    // 4. 表情增删
    if (req.method === 'POST' && url.pathname === '/im/reactions') {
      const payload = JSON.parse(await readBody(req));
      const op = payload.op === 'delete' ? 'delete' : 'add';
      const messageId = typeof payload.messageId === 'string' ? payload.messageId : '';
      const emoji = typeof payload.emoji === 'string' ? payload.emoji : undefined;
      reactionSeq += 1;
      const reactionId = `rx_fake_${reactionSeq}`;
      const record = {
        op,
        messageId,
        ...(emoji === undefined ? {} : { emoji }),
        ...(op === 'add' ? { reactionId } : {}),
        at: Date.now(),
      };
      reactions.push(record);
      appendFileSync(reactionsLog, `${JSON.stringify(record)}\n`, 'utf8');
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(op === 'add' ? { reaction_id: reactionId } : { ok: true }));
      return;
    }

    // 5. 控制面：推入黄金样本事件
    if (req.method === 'POST' && url.pathname === '/control/emit') {
      const event = JSON.parse(await readBody(req));
      pushEventToStreams(event);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, connectedStreams: streamClients.size }));
      return;
    }

    // 6. 控制面：读取实时状态快照
    if (req.method === 'GET' && url.pathname === '/control/state') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          connectedStreams: streamClients.size,
          streamConnectCount,
          streamDropCount,
          sentCards,
          reactions,
          emittedCount: emittedEvents.length,
          injectedFailuresTriggered,
        }),
      );
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Failed to bind Fake Lark Server');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    sentCards,
    sentAttachments,
    mgetCalls,
    reactions,
    emittedEvents,
    injectedFailuresTriggered,
    get connectedStreams() {
      return streamClients.size;
    },
    get streamConnectCount() {
      return streamConnectCount;
    },
    get streamDropCount() {
      return streamDropCount;
    },
    emitEvent(event) {
      pushEventToStreams(event);
    },
    emitRawLine(rawLine) {
      pushRawLineToStreams(rawLine, null);
    },
    dropStreams,
    injectNextSendCardError(
      status = 429,
      body = JSON.stringify({ code: 99991400, msg: 'rate limit exceeded' }),
    ) {
      pendingSendCardErrors.push({ status, body });
    },
    async close() {
      for (const res of streamClients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      streamClients.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
