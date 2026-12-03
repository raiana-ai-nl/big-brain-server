import type { FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';

/**
 * OpenAPI generation is always on (it only describes routes). The Swagger UI
 * at /docs is mounted only when API_DOCS_ENABLED (default: development only).
 */
export async function registerSwagger(app: FastifyInstance, uiEnabled: boolean): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Big Brain API',
        version: '1.0.0',
        description:
          'Central knowledge-graph synchronisation API. All /api/v1 endpoints require a Firebase ID token: `Authorization: Bearer <token>`.',
      },
      components: {
        securitySchemes: {
          firebase: { type: 'http', scheme: 'bearer', bearerFormat: 'Firebase ID token (JWT)' },
        },
      },
      tags: [
        { name: 'health', description: 'Liveness and readiness (no authentication)' },
        { name: 'devices', description: 'Device registration and push tokens' },
        { name: 'sync', description: 'Knowledge graph synchronisation' },
        { name: 'brain', description: 'Brain status' },
        { name: 'matches', description: 'People who share a skill with you' },
        { name: 'meetups', description: 'Your meetup invite: room, venue and time' },
        { name: 'account', description: 'Deleting your own data' },
      ],
    },
  });
  if (uiEnabled) {
    await app.register(swaggerUi, { routePrefix: '/docs' });
  }
}
