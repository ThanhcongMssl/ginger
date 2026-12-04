import Fastify from "fastify";
import { z } from 'zod';
import Anthropic from '@anthropic-ai/sdk';
import { Readable } from 'node:stream';

import { createChatStream, extractFacts } from "./anthropic.ts";
import { addMessage, getMessages, isOwner } from './conversation.ts'
import { checkToken, getBearerToken } from './utils.ts';
import { deleteAllMemories, deleteMemory, findRelevantMemories, listMemories, saveFacts } from './memory.ts';

import { init as initDb, pool } from './db.ts';
import { embed } from "./embed.ts";

// Khối <ngữ_cảnh> gắn vào tin mới nhất: giờ hiện tại (giờ Việt Nam) và ký ức liên quan.
// Chưa có ký ức thì bỏ hẳn phần ký ức, không để danh sách rỗng.
const buildContext = (memories: string[]) => {
  const now = new Date().toLocaleString('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit', minute: '2-digit', weekday: 'long', day: 'numeric', month: 'numeric', year: 'numeric',
  });
  const lines = [`Bây giờ là ${now}.`];
  if (memories.length > 0) {
    lines.push('Những điều Gừng biết về người dùng:', ...memories.map(m => `- ${m}`));
  }
  return `<ngữ_cảnh>\n${lines.join('\n')}\n</ngữ_cảnh>`;
}

const appToken = process.env.APP_TOKEN;
if (!appToken) throw new Error('Missing APP_TOKEN env');

await initDb();

const fastify = Fastify({
  logger: true,
});

fastify.setErrorHandler((error, request, reply) => {
  if (error instanceof Anthropic.APIError) {
    request.log.error({ status: error.status }, 'Claude API lỗi');
    return reply.code(502).type('application/json').send({ error: 'upstream_error' });
  }
  return reply.send(error);
})

fastify.get('/health', async () => {
  return { ok: true }
});

fastify.decorateRequest('deviceId', '');
fastify.decorateRequest('userId', '');

fastify.register(async (scope) => {
  scope.addHook('onRequest', async (request, reply) => {
    const auth = request.headers.authorization;
    const rawDeviceId = request.headers['x-device-id'];
    const deviceId = typeof rawDeviceId === 'string' ? rawDeviceId : undefined;

    if (!auth || !checkToken(getBearerToken(auth), appToken)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { success, data } = z.uuid().safeParse(deviceId);
    if (!success) {
      return reply.code(400).send({ error: 'invalid device id' });
    }

    const { rows } = await pool.query<{ user_id: string }>(
      'SELECT user_id FROM devices WHERE id = $1',
      [data]
    )

    if (!rows.length) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query<{ id: string }>(
          'INSERT INTO users DEFAULT VALUES RETURNING id'
        );
        const { id } = rows[0];
        const { rows: deviceRows } = await client.query<{ user_id: string }>(
          'INSERT INTO devices (id, user_id) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING user_id',
          [data, id]
        );
        if (!deviceRows.length) {
          await client.query('ROLLBACK');
          const { rows } = await pool.query<{ user_id: string }>(
            'SELECT user_id FROM devices WHERE id = $1',
            [data]
          )
          request.userId = rows[0].user_id;
        } else {
          await client.query('COMMIT');
          request.userId = id;
        }
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } else {
      request.userId = rows[0].user_id;
    }

    request.deviceId = data;
  })

  scope.get('/me', async (request) => {
    return { device_id : request.deviceId, user_id: request.userId }
  })

  scope.get('/conversations/:id/messages', async (request, reply) => {
    const { success, data } = z.object({ id: z.uuid() }).safeParse(request.params);
    if (!success) {
      return reply.code(400).send({ error: 'invalid conversation id' });
    }
    if(!await isOwner(request.userId, data.id)) {
      return reply.code(404).send({ error: 'not found' })
    }
    const messages = await getMessages(data.id);
    return messages;
  })

  scope.delete('/conversations', async (request, reply) => {
    await pool.query('DELETE FROM conversations WHERE user_id = $1', [request.userId]);
    return reply.code(204).send();
  })

  scope.get('/memories', async (request) => {
    return listMemories(request.userId);
  })

  scope.delete('/memories/:id', async (request, reply) => {
    // Tham số trên URL luôn là chuỗi: coerce đổi "12" thành 12, "abc" thì không qua.
    const { success, data } = z.object({ id: z.coerce.number().int().positive() }).safeParse(request.params);
    if (!success) {
      return reply.code(400).send({ error: 'invalid memory id' });
    }
    if (!await deleteMemory(request.userId, data.id)) {
      return reply.code(404).send({ error: 'not found' });
    }
    return reply.code(204).send();
  })

  scope.delete('/memories', async (request, reply) => {
    await deleteAllMemories(request.userId);
    return reply.code(204).send();
  })

  // Màn Cài đặt hiện số ký ức và số cuộc trò chuyện.
  scope.get('/data/stats', async (request) => {
    const { rows } = await pool.query<{ memories: number; conversations: number }>(
      `SELECT (SELECT count(*) FROM memories WHERE user_id = $1)::int AS memories,
              (SELECT count(*) FROM conversations WHERE user_id = $1)::int AS conversations`,
      [request.userId]
    );
    return rows[0];
  })

  scope.post('/chat', async (request, reply) => {
    const { success, data } = z.object({
      message: z.string().min(1),
      conversation_id: z.uuid().nullish()
    }).safeParse(request.body)

    if (!success) {
      return reply.code(400).send({ error: 'invalid body' })
    }

    let conversationId = data.conversation_id;
    if (!conversationId) {
      const { rows } = await pool.query<{ id: string }>('INSERT INTO conversations (user_id) VALUES ($1) RETURNING id', [request.userId]);
      conversationId = rows[0].id;
    } else {
      if(!await isOwner(request.userId, conversationId)) {
        return reply.code(404).send({ error: 'not found' })
      }
    }

    await addMessage(conversationId, { role: 'user', content: data.message });

    // Ký ức liên quan tới câu hỏi. Gọi Voyage nằm ngay trước Claude nên đo thời gian.
    // Voyage lỗi thì vẫn trả lời, chỉ là không có ký ức (không để lỗi phụ làm hỏng cả lượt).
    const memoryStart = performance.now();
    const memories = await findRelevantMemories(request.userId, data.message).catch(err => {
      request.log.error({ err }, 'Lỗi tìm ký ức');
      return [];
    });
    request.log.info(`Tìm ký ức: ${memories.length} ký ức, ${Math.round(performance.now() - memoryStart)} ms`);

    const history = await getMessages(conversationId);
    const last = history[history.length - 1];
    // Ngữ cảnh đổi theo từng lượt (giờ, ký ức) nên chỉ gắn vào tin cuối, sau mốc cache,
    // và không lưu vào DB.
    let messages: Anthropic.MessageParam[] = [
      ...history.slice(0, -1),
      {
        ...last,
        content: `${buildContext(memories)}\n${last.content}`
      }
    ];

    if (history.length >= 2) {
      const semiLast = history[history.length - 2];
      messages[messages.length - 2] = { 
        ...semiLast,
        content: [{ type: 'text', text: semiLast.content, cache_control: { type: 'ephemeral' }}],
      };
    }

    const stream = createChatStream(messages);

    const rememberTurn = async (assistantReply: string) => {
      const facts = await extractFacts(data.message, assistantReply);
      if (facts.length > 0) {
        const embeddingFacts = await embed(facts, 'document');
        await saveFacts(request.userId, facts, embeddingFacts);
      }
    }

    const body = Readable.from(
      (async function* () {
        let full = '';
        try {
          for await (const event of stream) {
            if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
              full += event.delta.text;
              yield event.delta.text;
            }
          }
          const { usage } = await stream.finalMessage();
          request.log.info(`Claude usage - phần input không dùng cache: ${usage.input_tokens}`);
          request.log.info(`Claude usage - phần vừa ghi vào cache: ${usage.cache_creation_input_tokens}`);
          request.log.info(`Claude usage - phần đọc lại từ cache: ${usage.cache_read_input_tokens}`);
          request.log.info(`Claude usage - output: ${usage.output_tokens}`);
        }
        finally {
          if (full !== '') {
            await addMessage(conversationId, { role: 'assistant', content: full })
            rememberTurn(full).catch(error => {
              request.log.error({ err: error }, 'Lỗi lưu ký ức')
            })
          }
        }
      })()
    );

    reply.raw.on('close', () => {
      stream.abort();
    })

    reply.header('Content-Type', 'text/plain; charset=utf-8');
    reply.header('X-Conversation-Id', conversationId);
    return reply.send(body);
  })
})

try {
  await fastify.listen({ port: 8000, host: '0.0.0.0' })
}
catch (err) {
  fastify.log.error(err);
  process.exit(1);
}
