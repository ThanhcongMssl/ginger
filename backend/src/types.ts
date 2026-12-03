export {};

declare module 'fastify' {
  interface FastifyRequest {
    deviceId: string | null
    userId: string | null
  }
}