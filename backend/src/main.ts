// Backend HTTP (Fastify, cổng 8000): chat, giọng nói kiểu cũ (Expo Go), token LiveKit, ký ức, cài đặt, bản web.
// Chạy: `node --watch src/main.ts` (dịch vụ ginger-backend, tự nạp lại khi sửa code).

import { existsSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { AccessToken, RoomAgentDispatch, RoomConfiguration } from 'livekit-server-sdk';
import type WebSocket from 'ws';
import * as accounts from './accounts.ts';
import * as chatModels from './chat_models.ts';
import { settings } from './config.ts';
import { closeDb, initDb, query } from './db.ts';
import { FALLBACK_REPLY, streamReply } from './llm.ts';
import * as memory from './memory.ts';
import * as push from './push.ts';
import { logger, parseUuid, sleep, spawn } from './util.ts';
import * as voice from './voice.ts';

const AGENT_NAME = 'ginger';
const log = logger('tro-ly');

const app = Fastify({ bodyLimit: 1024 * 1024 });
await app.register(fastifyWebsocket, { options: { maxPayload: 16 * 1024 * 1024 } });

// Như FastAPI: request có Content-Type JSON mà body rỗng (vd. DELETE) vẫn nhận, không báo lỗi 400.
app.removeContentTypeParser('application/json');
app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, raw, done) => {
  if (!raw) return done(null, undefined);
  try {
    done(null, JSON.parse(raw as string));
  } catch (err) {
    (err as { statusCode?: number }).statusCode = 400;
    done(err as Error, undefined);
  }
});

class HttpError extends Error {
  status: number;
  constructor(status: number, detail: string) {
    super(detail);
    this.status = status;
  }
}

// Lỗi trả về dạng {"detail": "..."} như bản FastAPI cũ (app đọc trường này).
app.setErrorHandler((err, _req, reply) => {
  if (err instanceof HttpError) return reply.code(err.status).send({ detail: err.message });
  const status = (err as { statusCode?: number }).statusCode;
  if (status && status < 500) return reply.code(status).send({ detail: (err as Error).message });
  log.error('Lỗi xử lý request', err);
  return reply.code(500).send({ detail: 'Internal Server Error' });
});

/** So bằng timingSafeEqual để thời gian so không lộ token đúng tới đâu (backend mở ra Internet qua Funnel). */
function tokenOk(authorization: string | undefined): boolean {
  const got = Buffer.from(authorization ?? '');
  const want = Buffer.from(`Bearer ${settings.appToken}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Mọi route trừ /health và bản web tĩnh phải qua đây. */
async function auth(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!tokenOk(req.headers.authorization)) return reply.code(401).send({ detail: 'Sai token' });
}

/** Tài khoản của thiết bị gửi request (xem accounts.ts). */
async function currentUser(req: FastifyRequest): Promise<string> {
  const deviceId = accounts.parseDeviceId(req.headers['x-device-id']);
  if (!deviceId) throw new HttpError(400, 'Thiếu mã thiết bị');
  return accounts.userForDevice(deviceId);
}

/** UUID hoặc null; gửi lên mà sai định dạng thì 422. */
function optionalUuid(raw: unknown, field: string): string | null {
  if (raw === undefined || raw === null) return null;
  const id = parseUuid(raw);
  if (!id) throw new HttpError(422, `${field} không hợp lệ`);
  return id;
}

const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;

app.get('/health', async () => ({ ok: true }));

/** Trả lời dạng stream text thuần. ID cuộc trò chuyện nằm ở header X-Conversation-Id. */
app.post('/chat', { preHandler: auth }, async (req, reply) => {
  const b = body(req);
  if (typeof b.message !== 'string' || b.message.length < 1 || b.message.length > 8000) {
    throw new HttpError(422, 'message phải dài 1–8000 ký tự');
  }
  const message: string = b.message;
  const userId = await currentUser(req);
  const convId = await memory.getOrCreateConversation(userId, optionalUuid(b.conversation_id, 'conversation_id'));
  await memory.addMessage(convId, 'user', message);
  const [context, messages] = await memory.buildContext(userId, convId, message);

  async function* generate() {
    const parts: string[] = [];
    try {
      for await (const chunk of streamReply(context, messages)) {
        parts.push(chunk);
        yield chunk;
      }
    } catch (err) {
      log.error('Lỗi khi gọi LLM', err);
      parts.push(FALLBACK_REPLY);
      yield FALLBACK_REPLY;
    } finally {
      // App bấm dừng (ngắt kết nối) thì stream bị huỷ giữa chừng nhưng bước này vẫn chạy, nên chỉ
      // lưu phần đã kịp trả lời (giống khi bị ngắt lời bằng giọng).
      spawn(memory.finishTurn(userId, convId, message, parts.join('').trim() || '…'), log);
    }
  }

  reply
    .header('X-Conversation-Id', convId)
    .header('Cache-Control', 'no-cache')
    .type('text/plain; charset=utf-8');
  return reply.send(Readable.from(generate()));
});

/**
 * Hội thoại giọng nói trên một WebSocket, một hoặc nhiều lượt (chế độ Expo Go, nấc 1).
 *
 * App → server:
 *   {"type":"start","turn","sample_rate","channels","conversation_id"} rồi các frame
 *     binary PCM s16le của lượt đó. 'start' tới khi lượt trước còn đang trả lời = ngắt lời.
 *   {"type":"end"}: thả nút (hold-to-talk), chốt lượt hiện tại.
 *   {"type":"handsfree"}: chuyển sang rảnh tay — tự chốt lượt khi Soniox báo người dùng
 *     ngừng nói, và giữ kết nối cho các lượt sau.
 *   {"type":"cancel"}: bỏ hết, đóng kết nối.
 * Server → app (đều kèm "turn"): partial*, transcript, reply_delta*, audio*, level*,
 * rồi reply hoặc error. Hold-to-talk: server đóng kết nối sau lượt.
 */
app.get('/voice', { websocket: true }, (socket: WebSocket, req) => {
  // Gắn handler ngay (trước mọi await) để không lỡ tin nhắn đầu; xử lý lần lượt trong `readLoop`.
  const incoming: { data: Buffer; binary: boolean }[] = [];
  // Gán trong callback nên khai báo kiểu bằng `as` (TS không theo dõi được gán trong closure).
  let wake = null as (() => void) | null;
  let closed = false;
  socket.on('message', (data: Buffer, binary: boolean) => {
    incoming.push({ data, binary });
    wake?.();
  });
  socket.on('close', () => {
    closed = true;
    wake?.();
  });

  const next = async () => {
    while (!incoming.length && !closed) await new Promise<void>((r) => { wake = r; });
    wake = null;
    return incoming.shift() ?? null;
  };

  const send = (payload: object) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
  };

  void (async () => {
    if (!tokenOk(req.headers.authorization)) return socket.close(4401);
    const deviceId = accounts.parseDeviceId(req.headers['x-device-id']);
    if (!deviceId) return socket.close(4400);
    const userId = await accounts.userForDevice(deviceId);

    let handsfree = false;
    let conversationId: string | null = null;
    let stt = null as voice.SttSession | null;
    let turnCtrl = null as AbortController | null;
    let finish!: () => void;
    const closing = new Promise<void>((r) => { finish = r; });

    class Cancelled extends Error {}

    const runTurn = async (turn: number, session: voice.SttSession, signal: AbortSignal) => {
      const emit = (p: object) => send({ ...p, turn });
      const check = () => { if (signal.aborted) throw new Cancelled(); };
      const levelTasks: Promise<void>[] = [];
      let stopLevels = false;
      let parts: string[] = [];
      let transcript = '';
      let convId: string | null = null;
      let saved = false;
      try {
        transcript = await session.result();
        check();
        if (!transcript) {
          emit({ type: 'error', message: 'Gừng chưa nghe rõ, nói lại giúp Gừng nhé.' });
          return;
        }
        emit({ type: 'transcript', text: transcript });

        convId = await memory.getOrCreateConversation(userId, conversationId);
        conversationId = convId;
        await memory.addMessage(convId, 'user', transcript);
        const [context, messages] = await memory.buildContext(userId, convId, transcript);
        check();

        // Đọc từng câu ngay khi Claude viết xong câu đó, không chờ cả câu trả lời.
        const splitter = new voice.SentenceSplitter();
        let audioCount = 0;

        const sendLevels = async (index: number, audio: voice.TtsAudio) => {
          for await (const [start, values] of audio.iterLevels()) {
            if (stopLevels) return;
            emit({ type: 'level', index, start, values });
          }
        };

        const speak = (sentence: string) => {
          const audioId = voice.queueTts(sentence);
          emit({ type: 'audio', audio_id: audioId, index: audioCount });
          levelTasks.push(sendLevels(audioCount, voice.getAudio(audioId)!));
          audioCount++;
        };

        try {
          for await (const chunk of streamReply(context, messages)) {
            check();
            parts.push(chunk);
            emit({ type: 'reply_delta', text: chunk });
            for (const sentence of splitter.feed(chunk)) speak(sentence);
          }
          const rest = splitter.flush();
          if (rest) speak(rest);
        } catch (err) {
          if (err instanceof Cancelled) throw err;
          log.error('Lỗi khi gọi LLM', err);
          parts = [FALLBACK_REPLY];
          speak(FALLBACK_REPLY);
        }
        const replyText = parts.join('').trim();

        saved = true;
        spawn(memory.finishTurn(userId, convId, transcript, replyText), log);
        emit({ type: 'reply', text: replyText, conversation_id: convId, audio_count: audioCount });
        // Giữ lượt tới khi gửi hết âm lượng của các câu (TTS có thể chưa xong).
        await Promise.race([Promise.all(levelTasks), sleep(90_000)]);
      } catch (err) {
        if (err instanceof Cancelled) {
          // Bị ngắt lời / mất kết nối giữa chừng: vẫn lưu phần đã trả lời để lịch sử
          // luân phiên user/assistant đúng như Claude yêu cầu.
          if (convId && !saved) spawn(memory.finishTurn(userId, convId, transcript, parts.join('').trim() || '…'), log);
          return;
        }
        log.error(`Lỗi ở lượt ${turn}`, err);
        emit({ type: 'error', message: `Lỗi: ${(err as Error).message}` });
      } finally {
        stopLevels = true;
        if (!handsfree) finish();
      }
    };

    const readLoop = async () => {
      try {
        for (;;) {
          const msg = await next();
          if (!msg) return;
          if (msg.binary) {
            stt?.sendAudio(msg.data);
            continue;
          }
          const data = JSON.parse(msg.data.toString() || '{}');
          if (data.type === 'start') {
            turnCtrl?.abort();
            stt?.close();
            if (data.conversation_id) conversationId = parseUuid(data.conversation_id);
            const turn = Number(data.turn ?? 0);
            const session = new voice.SttSession(async (text) => send({ type: 'partial', text, turn }));
            session.stopAtEndpoint = handsfree;
            stt = session;
            try {
              await session.start(Number(data.sample_rate), Number(data.channels ?? 1));
            } catch (err) {
              log.error('Không mở được Soniox STT', err);
              send({ type: 'error', message: `Lỗi: ${(err as Error).message}`, turn });
              return;
            }
            const ctrl = new AbortController();
            turnCtrl = ctrl;
            void runTurn(turn, session, ctrl.signal);
          } else if (data.type === 'handsfree') {
            handsfree = true;
            if (stt) stt.stopAtEndpoint = true;
          } else if (data.type === 'end') {
            stt?.finishAudio();
          } else if (data.type === 'cancel') {
            return;
          }
        }
      } catch (err) {
        log.error('Lỗi ở /voice', err);
      } finally {
        finish();
      }
    };

    void readLoop();
    await closing;
    closed = true;
    wake?.();
    turnCtrl?.abort();
    stt?.close();
    socket.close();
  })().catch((err) => {
    log.error('Lỗi ở /voice', err);
    socket.close();
  });
});

app.get('/voice/audio/:audioId', { preHandler: auth }, async (req, reply) => {
  const { audioId } = req.params as { audioId: string };
  const audio = voice.getAudio(audioId);
  if (!audio) throw new HttpError(404, 'Không tìm thấy audio');
  const range = req.headers.range;

  // Đang tổng hợp: phát dần (không có độ dài, không hỗ trợ Range) để AVPlayer
  // chơi như stream radio. Request Range từ giữa file thì chờ tổng hợp xong.
  let rangeStart = 0;
  if (range?.startsWith('bytes=')) {
    const startS = range.slice(6).split(',')[0].split('-')[0];
    rangeStart = startS ? Number.parseInt(startS, 10) : -1;
  }
  if (!audio.done && rangeStart === 0) {
    return reply.type('audio/mpeg').send(Readable.from(audio.iterBytes()));
  }

  await audio.waitDone();
  if (audio.error) throw new HttpError(502, 'Lỗi tạo giọng nói');
  const data = audio.data;

  // Đã có đủ file: hỗ trợ Range như file tĩnh.
  reply.header('Accept-Ranges', 'bytes').type('audio/mpeg');
  const size = data.length;
  if (range?.startsWith('bytes=')) {
    const [startS, endS] = range.slice(6).split(',')[0].split('-');
    const start = startS ? Number.parseInt(startS, 10) : Math.max(size - Number.parseInt(endS, 10), 0);
    let end = startS && endS ? Number.parseInt(endS, 10) : size - 1;
    end = Math.min(end, size - 1);
    if (start > end) return reply.code(416).header('Content-Range', `bytes */${size}`).send();
    return reply.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`).send(data.subarray(start, end + 1));
  }
  return reply.send(data);
});

/**
 * Token vào một phòng LiveKit mới, kèm lệnh gọi agent Ginger vào phòng.
 *
 * Mỗi lần bấm nói chuyện là một phòng riêng; ID cuộc trò chuyện đi theo metadata
 * của lệnh gọi để agent tiếp tục đúng cuộc trò chuyện cũ.
 */
app.post('/livekit/token', { preHandler: auth }, async (req) => {
  const conversationId = optionalUuid(body(req).conversation_id, 'conversation_id');
  const userId = await currentUser(req);
  if (!(settings.livekitUrl && settings.livekitApiKey && settings.livekitApiSecret)) {
    throw new HttpError(503, 'Chưa cấu hình LiveKit');
  }
  const room = `ginger-${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const metadata = JSON.stringify({ user_id: userId, conversation_id: conversationId });
  const at = new AccessToken(settings.livekitApiKey, settings.livekitApiSecret, {
    identity: 'user', name: settings.userName, ttl: '15m',
  });
  at.addGrant({ roomJoin: true, room });
  at.roomConfig = new RoomConfiguration({
    agents: [new RoomAgentDispatch({ agentName: AGENT_NAME, metadata })],
  });
  return { url: settings.livekitUrl, token: await at.toJwt() };
});

app.get('/conversations', { preHandler: auth }, async (req) => {
  const raw = (req.query as { limit?: string }).limit;
  const limit = raw === undefined ? 30 : Number(raw);
  if (!Number.isInteger(limit)) throw new HttpError(422, 'limit không hợp lệ');
  const userId = await currentUser(req);
  return query(
    'SELECT id, title, summary, updated_at FROM conversations WHERE user_id = $1 ORDER BY updated_at DESC LIMIT $2',
    [userId, limit],
  );
});

app.get('/conversations/:conversationId/messages', { preHandler: auth }, async (req) => {
  const conversationId = optionalUuid((req.params as { conversationId: string }).conversationId, 'conversation_id')!;
  return memory.getMessages(await currentUser(req), conversationId);
});

app.get('/data/stats', { preHandler: auth }, async (req) => memory.dataStats(await currentUser(req)));

app.delete('/conversations', { preHandler: auth }, async (req) => ({
  deleted: await memory.deleteAllConversations(await currentUser(req)),
}));

app.delete('/memories', { preHandler: auth }, async (req) => ({
  deleted: await memory.deleteAllMemories(await currentUser(req)),
}));

app.get('/memories', { preHandler: auth }, async (req) => memory.listMemories(await currentUser(req)));

app.delete('/memories/:memoryId', { preHandler: auth }, async (req) => {
  const memoryId = Number((req.params as { memoryId: string }).memoryId);
  if (!Number.isInteger(memoryId)) throw new HttpError(422, 'memory_id không hợp lệ');
  if (!(await memory.deleteMemory(await currentUser(req), memoryId))) throw new HttpError(404, 'Không tìm thấy');
  return { deleted: memoryId };
});

/** App gửi Expo push token mỗi lần mở (token đổi thì ghi đè). */
app.post('/push/token', { preHandler: auth }, async (req) => {
  const token = body(req).token;
  if (typeof token !== 'string' || token.length > 200 || !/^Expo(nent)?PushToken\[[A-Za-z0-9_-]+\]$/.test(token)) {
    throw new HttpError(422, 'token không hợp lệ');
  }
  await push.saveToken(await currentUser(req), token);
  return { ok: true };
});

/** Dòng model đang chọn + bản mới nhất của từng dòng (để app hiện tên, vd. "Claude Opus 5.5"). */
app.get('/settings', { preHandler: auth }, async (req) => {
  const userId = await currentUser(req);
  const models = await chatModels.available();
  return {
    model: await chatModels.getFamily(userId),
    models: Object.values(models).map((m) => ({ family: m.family, name: m.name })),
    voice_isolation: await accounts.getVoiceIsolation(userId),
  };
});

/** Chỉ đổi những mục được gửi lên. */
app.put('/settings', { preHandler: auth }, async (req) => {
  const b = body(req);
  const out: Record<string, unknown> = {};
  if (b.model !== undefined && b.model !== null && !chatModels.isFamily(b.model)) throw new HttpError(422, 'Model không hợp lệ');
  if (b.voice_isolation !== undefined && b.voice_isolation !== null && typeof b.voice_isolation !== 'boolean') {
    throw new HttpError(422, 'voice_isolation không hợp lệ');
  }
  const userId = await currentUser(req);
  if (chatModels.isFamily(b.model)) {
    await chatModels.setFamily(userId, b.model);
    out.model = b.model;
  }
  if (typeof b.voice_isolation === 'boolean') {
    await accounts.setVoiceIsolation(userId, b.voice_isolation);
    out.voice_isolation = b.voice_isolation;
  }
  return out;
});

// Bản web của app (`npx expo export -p web` → app/dist). Phục vụ cùng địa chỉ với API để
// Safari trên iPhone mở qua HTTPS (tailscale serve) mà không cần CORS. Route API khai báo ở trên
// được ưu tiên; chưa build thì trả 404.
if (existsSync(settings.webDir)) {
  await app.register(fastifyStatic, { root: settings.webDir, index: 'index.html' });
}

// ---------- Khởi động ----------

await initDb();
// Lấy sẵn danh sách model để lượt chat đầu không phải chờ Models API.
spawn(chatModels.available(), log);
const stopPush = new AbortController();
spawn(push.loop(stopPush.signal), log);

const shutdown = async () => {
  stopPush.abort();
  await app.close();
  await closeDb();
  process.exit(0);
};
process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());

await app.listen({ host: '0.0.0.0', port: settings.port });
log.info(`Backend chạy ở cổng ${settings.port}`);
