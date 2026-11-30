import fs from 'node:fs';
import type { FastifyBaseLogger } from 'fastify';
import { cert, deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getMessaging, type Message } from 'firebase-admin/messaging';
import type { AppConfig } from '../config.js';
import { ConfigError } from '../config.js';
import { InvalidTokenError, type IdentityVerifier, type VerifiedIdentity } from '../types/identity.js';
import type { PushDeliveryResult, PushPayload, PushTransport } from './notifications.js';

/** Firebase error codes that mean "this registration token will never work again". */
const PERMANENT_TOKEN_ERRORS = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

/** Firebase auth error codes caused by infrastructure rather than by the token. */
const AUTH_INFRASTRUCTURE_ERRORS = new Set(['auth/internal-error', 'app/network-error', 'app/network-timeout']);

export interface FirebaseServices {
  verifier: IdentityVerifier;
  push: PushTransport;
  close(): Promise<void>;
}

/**
 * Initialise firebase-admin exactly once from the mounted service-account
 * file. Without credentials, the Auth emulator (FIREBASE_AUTH_EMULATOR_HOST +
 * FIREBASE_PROJECT_ID) is supported for local testing; push is then disabled.
 */
export function initFirebase(config: AppConfig, log: FastifyBaseLogger): FirebaseServices {
  const { credentialsPath, projectId, checkRevoked } = config.firebase;
  const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  let app: App;
  let pushEnabled = true;

  if (credentialsPath) {
    let serviceAccount: Record<string, unknown>;
    try {
      serviceAccount = JSON.parse(fs.readFileSync(credentialsPath, 'utf8')) as Record<string, unknown>;
    } catch (err) {
      throw new ConfigError(
        `Cannot read Firebase service account from GOOGLE_APPLICATION_CREDENTIALS (${credentialsPath}): ${(err as Error).message}`,
      );
    }
    app = initializeApp(
      { credential: cert(serviceAccount), ...(projectId ? { projectId } : {}) },
      'big-brain',
    );
    log.info({ projectId: projectId ?? serviceAccount.project_id }, 'Firebase Admin initialised');
  } else if (emulator && projectId) {
    app = initializeApp({ projectId }, 'big-brain');
    pushEnabled = false;
    log.warn({ emulator, projectId }, 'Firebase Auth emulator mode: no service account, push notifications disabled');
  } else {
    throw new ConfigError(
      'GOOGLE_APPLICATION_CREDENTIALS must point to a Firebase service account JSON file ' +
        '(or set FIREBASE_AUTH_EMULATOR_HOST and FIREBASE_PROJECT_ID for emulator testing)',
    );
  }

  const auth = getAuth(app);
  const verifier: IdentityVerifier = {
    async verify(idToken: string): Promise<VerifiedIdentity> {
      try {
        const decoded = await auth.verifyIdToken(idToken, checkRevoked);
        return {
          uid: decoded.uid,
          email: decoded.email,
          emailVerified: decoded.email_verified === true,
          signInProvider: decoded.firebase?.sign_in_provider,
        };
      } catch (err) {
        const code = (err as { code?: string }).code ?? 'unknown';
        if (AUTH_INFRASTRUCTURE_ERRORS.has(code)) throw err; // surfaces as 503/500, not 401
        throw new InvalidTokenError('Invalid Firebase ID token', code);
      }
    },
  };

  const push: PushTransport = pushEnabled
    ? createFcmTransport(app)
    : {
        enabled: false,
        async send(tokens: string[]): Promise<PushDeliveryResult[]> {
          return tokens.map((token) => ({ token, ok: false, permanentFailure: false, errorCode: 'push-disabled' }));
        },
      };

  return {
    verifier,
    push,
    async close() {
      await deleteApp(app);
    },
  };
}

function createFcmTransport(app: App): PushTransport {
  const messaging = getMessaging(app);
  return {
    enabled: true,
    async send(tokens: string[], payload: PushPayload): Promise<PushDeliveryResult[]> {
      const results: PushDeliveryResult[] = [];
      // sendEach accepts at most 500 messages per call.
      for (let i = 0; i < tokens.length; i += 500) {
        const chunk = tokens.slice(i, i + 500);
        const messages: Message[] = chunk.map((token) => toFcmMessage(token, payload));
        const response = await messaging.sendEach(messages);
        response.responses.forEach((r, idx) => {
          const token = chunk[idx]!;
          if (r.success) {
            results.push({ token, ok: true, permanentFailure: false });
          } else {
            const errorCode = r.error?.code ?? 'unknown';
            results.push({ token, ok: false, errorCode, permanentFailure: PERMANENT_TOKEN_ERRORS.has(errorCode) });
          }
        });
      }
      return results;
    },
  };
}

/**
 * "Signal" messages: no knowledge content, just the event type and ids. With
 * an alert the user sees fixed text; without one iOS gets a silent background push.
 */
function toFcmMessage(token: string, payload: PushPayload): Message {
  return {
    token,
    data: { event: payload.event, ...payload.data },
    ...(payload.alert ? { notification: payload.alert } : {}),
    android: {
      priority: 'high',
      ...(payload.collapseKey ? { collapseKey: payload.collapseKey } : {}),
    },
    apns: {
      headers: payload.alert
        ? { 'apns-push-type': 'alert', 'apns-priority': '10' }
        : { 'apns-push-type': 'background', 'apns-priority': '5' },
      payload: { aps: { contentAvailable: true } },
    },
  };
}
