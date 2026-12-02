import Fastify from "fastify";

const fastify = Fastify({
  logger: true,
});

fastify.get('/health', async () => {
  return { ok: true }
})

try {
  await fastify.listen({ port: 8000, host: '0.0.0.0' })
}
catch (err) {
  fastify.log.error(err);
  process.exit(1);
}
