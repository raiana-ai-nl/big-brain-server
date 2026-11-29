import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { AppError, forbidden, unauthenticated } from '../errors.js';
import type { AccessPolicy } from '../services/access-policy.js';
import { InvalidTokenError, type IdentityVerifier, type VerifiedIdentity } from '../types/identity.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** The verified Firebase caller; set by the auth hook on protected routes. */
    identity: VerifiedIdentity | null;
  }
  interface FastifyInstance {
    /** onRequest hook: 401 unless a valid Firebase ID token is presented. */
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    /** onRequest hook: authenticate, then 403 unless the access policy admits the caller. */
    requireMember: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

export interface AuthPluginOptions {
  verifier: IdentityVerifier;
  access: AccessPolicy;
}

const BEARER = /^Bearer\s+([A-Za-z0-9\-_=]+\.[A-Za-z0-9\-_=]+\.?[A-Za-z0-9\-_.+/=]*)$/;

/** The verified identity of a request that passed `requireMember`. */
export function identityOf(request: FastifyRequest): VerifiedIdentity {
  if (!request.identity) throw unauthenticated();
  return request.identity;
}

export default fp<AuthPluginOptions>(
  async (app: FastifyInstance, opts) => {
    app.decorateRequest('identity', null);

    const authenticate = async (request: FastifyRequest): Promise<void> => {
      const header = request.headers.authorization;
      if (!header) throw unauthenticated('Missing Authorization header');
      const match = BEARER.exec(header.trim());
      if (!match?.[1]) throw unauthenticated('Authorization header must be "Bearer <Firebase ID token>"');
      try {
        request.identity = await opts.verifier.verify(match[1]);
      } catch (err) {
        if (err instanceof InvalidTokenError) {
          request.log.info({ reason: err.reason, errorCategory: 'auth' }, 'Rejected invalid ID token');
          throw unauthenticated('Invalid or expired ID token');
        }
        request.log.error({ err, errorCategory: 'auth' }, 'Token verification unavailable');
        throw new AppError(503, 'NOT_READY', 'Authentication service temporarily unavailable', { retryAfterSeconds: 5 });
      }
    };

    app.decorate('authenticate', async (request: FastifyRequest) => authenticate(request));

    app.decorate('requireMember', async (request: FastifyRequest) => {
      await authenticate(request);
      if (!opts.access.isAllowed(request.identity!)) {
        request.log.info({ uid: request.identity!.uid, errorCategory: 'authz' }, 'Caller not admitted by access policy');
        throw forbidden('Your account is not authorised to use this brain');
      }
    });
  },
  { name: 'auth' },
);
