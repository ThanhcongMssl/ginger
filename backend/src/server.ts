import Fastify from "fastify";
import { z } from 'zod';
import Anthropic from '@anthropic-ai/sdk';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';

import { addMessage, getMessages } from './conversation.ts'
import { checkToken, getBearerToken } from './utils.ts';

const appToken = process.env.APP_TOKEN;
if (!appToken) throw new Error('Missing APP_TOKEN env');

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

const client = new Anthropic();


fastify.decorateRequest('deviceId', null);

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
    request.deviceId = data;
  })

  scope.get('/me', async (request) => {
    return { device_id : request.deviceId }
  })

  scope.post('/chat', async(request, reply) => {
    const { success, data } = z.object({
      message: z.string().min(1),
      conversation_id: z.uuid().nullish()
    }).safeParse(request.body)

    if (!success) {
      return reply.code(400).send({ error: 'invalid body' })
    }

    const conversationId = data.conversation_id || randomUUID();

    addMessage(conversationId, { role: 'user', content: data.message });

    const stream = client.messages.stream({
      model: 'claude-haiku-5-5',
      max_tokens: 4096,
      thinking: { type: 'disabled' },
      system: 'Trợ lý tên Gừng, trả lời ngắn gọn theo văn nói, không dùng markdown.',
      messages: getMessages(conversationId)
    });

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
        }
        finally {
          if (full !== '') addMessage(conversationId, { role: 'assistant', content: full })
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
