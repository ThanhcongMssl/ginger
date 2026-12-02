export {};

declare module 'fastify' {
  interface FastifyRequest {
    deviceId: string | null
  }
}