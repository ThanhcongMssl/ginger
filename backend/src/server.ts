import Fastify from "fastify";
import { z } from 'zod';

import { checkToken, getBearerToken } from './utils.ts';

const appToken = process.env.APP_TOKEN;
if (!appToken) throw new Error('Missing APP_TOKEN env');

const fastify = Fastify({
  logger: true,
});

fastify.get('/health', async () => {
  return { ok: true }
})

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
})

try {
  await fastify.listen({ port: 8000, host: '0.0.0.0' })
}
catch (err) {
  fastify.log.error(err);
  process.exit(1);
}
