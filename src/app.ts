import fs from 'node:fs';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';
import authPlugin from './plugins/auth.js';
import { registerSwagger } from './plugins/swagger.js';
import { installValidators } from './plugins/validation.js';
import { brainRoutes } from './routes/brain.js';
import { debugKgRoutes } from './routes/debug-kg.js';
import { deviceRoutes } from './routes/devices.js';
import { healthRoutes } from './routes/health.js';
import { accountRoutes } from './routes/account.js';
import { eventRoutes } from './routes/events.js';
import { knowledgeRoutes } from './routes/knowledge.js';
import { matchRoutes } from './routes/matches.js';
import { meetupRoutes } from './routes/meetups.js';
import { joinLinkRoutes, meetingRoutes } from './routes/meetings.js';
import { statusRoutes } from './routes/status.js';
import { syncRoutes } from './routes/sync.js';
import { topicRoutes } from './routes/topics.js';
import { transcriptionRoutes } from './routes/transcriptions.js';
import { ErrorResponse } from './schemas/common.js';
import { Device } from './schemas/devices.js';
import { Match } from './schemas/matches.js';
import { Event } from './schemas/events.js';
import { Meetup } from './schemas/meetups.js';
import { SyncResult } from './schemas/sync.js';
import { AccessPolicy } from './services/access-policy.js';
import { DatabaseService } from './services/database.js';
import { ExactDeduplicationService } from './services/deduplication.js';
import { DeviceService } from './services/devices.js';
import { EntityResolver } from './services/entity-resolution.js';
import { initFirebase } from './services/firebase.js';
import { MatchStore } from './services/match-store.js';
import { MatchingService } from './services/matching.js';
import { MeetupStore } from './services/meetup-store.js';
import { EventStore, loadEventsFile } from './services/event-store.js';
import { KnowledgeScores } from './services/knowledge-scores.js';
import { loadMeetupSchedule, MeetupService, resourceSeeds } from './services/meetups.js';
import { ResourceStore } from './services/resource-store.js';
import { MeetingService } from './services/meetings.js';
import { NotificationService, type PushTransport } from './services/notifications.js';
import { SerialQueue } from './services/queue.js';
import { AccountService } from './services/account.js';
import { AgentMatchingService } from './services/agent-matching.js';
import { AgentMemory, MEMORY_SCHEMA } from './services/agent-memory.js';
import { DeepAgentRunner, type AgentRunner } from './services/match-agent.js';
import { RelateSaver } from './services/relate-checkpointer.js';
import { AdditiveReconciliationService } from './services/reconciliation.js';
import { StatusService } from './services/status.js';
import { SynchronisationService } from './services/synchronisation.js';
import { OpenAIClient } from './services/openai.js';
import { OpenAITopicExtractor, type TopicExtractor } from './services/topics.js';
import { OpenAITranscriber, type Transcriber } from './services/transcription.js';
import type { IdentityVerifier } from './types/identity.js';

export interface AppOverrides {
  /** Replace Firebase token verification (tests). */
  verifier?: IdentityVerifier;
  /** Replace FCM delivery (tests). */
  push?: PushTransport;
  /** Replace OpenAI transcription (tests). */
  transcriber?: Transcriber;
  /** Replace OpenAI topic extraction (tests). */
  topics?: TopicExtractor;
  /** Replace the matching agent (tests). */
  agent?: AgentRunner;
  /** Fastify logger option (tests pass false). */
  logger?: FastifyServerOptions['logger'];
}

export interface AppServices {
  config: AppConfig;
  queue: SerialQueue;
  db: DatabaseService;
  devices: DeviceService;
  sync: SynchronisationService;
  matching: MatchingService;
  matchStore: MatchStore;
  meetups: MeetupService;
  meetupStore: MeetupStore;
  events: EventStore;
  resources: ResourceStore;
  notifications: NotificationService;
  meetings: MeetingService;
  access: AccessPolicy;
  transcriber: Transcriber;
  topics: TopicExtractor;
  status: StatusService;
  agentMemory: AgentMemory;
  agentMatching: AgentMatchingService;
}

export type App = FastifyInstance & { services: AppServices };

const REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

export async function buildApp(config: AppConfig, overrides: AppOverrides = {}): Promise<App> {
  const logger: FastifyServerOptions['logger'] = overrides.logger ?? {
    level: config.logLevel,
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie', 'pushToken', '*.pushToken', 'token', '*.token'],
      censor: '[redacted]',
    },
  };

  const https = config.tls.enabled
    ? { https: { cert: fs.readFileSync(config.tls.certPath), key: fs.readFileSync(config.tls.keyPath) } }
    : {};

  const app = Fastify({
    logger,
    ...https,
    bodyLimit: config.bodyLimitBytes,
    requestIdHeader: 'x-request-id',
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : randomUUID();
    },
    forceCloseConnections: 'idle',
    return503OnClosing: true,
  }).withTypeProvider<TypeBoxTypeProvider>() as unknown as FastifyInstance;

  installValidators(app);
  app.addSchema(ErrorResponse);
  app.addSchema(Device);
  app.addSchema(SyncResult);
  app.addSchema(Match);
  app.addSchema(Meetup);
  app.addSchema(Event);

  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  app.setErrorHandler((err: FastifyError | AppError, request, reply) => {
    let statusCode = 500;
    let code: string = 'INTERNAL';
    let message = 'Internal server error';
    let details: unknown;

    if (err instanceof AppError) {
      statusCode = err.statusCode;
      code = err.code;
      message = err.message;
      details = err.details;
      if (err.retryAfterSeconds !== undefined) reply.header('retry-after', String(err.retryAfterSeconds));
    } else if ((err as FastifyError).validation) {
      statusCode = 400;
      code = 'VALIDATION_FAILED';
      message = err.message;
      details = (err as FastifyError).validation!.map((v) => ({ path: v.instancePath, message: v.message }));
    } else if ((err as FastifyError).code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      statusCode = 413;
      code = 'PAYLOAD_TOO_LARGE';
      message = `Request body exceeds ${request.routeOptions.bodyLimit ?? config.bodyLimitBytes} bytes`;
    } else if ((err as FastifyError).statusCode && (err as FastifyError).statusCode! < 500) {
      statusCode = (err as FastifyError).statusCode!;
      code =
        statusCode === 404
          ? 'NOT_FOUND'
          : statusCode === 401
            ? 'UNAUTHENTICATED'
            : statusCode === 415
              ? 'UNSUPPORTED_MEDIA_TYPE'
              : 'VALIDATION_FAILED';
      message = err.message;
    }

    if (statusCode >= 500) request.log.error({ err, errorCategory: code }, 'Request failed');
    else request.log.info({ errorCategory: code, statusCode }, message);

    void reply.status(statusCode).send({
      statusCode,
      code,
      error: http.STATUS_CODES[statusCode] ?? 'Error',
      message,
      requestId: request.id,
      ...(details === undefined ? {} : { details }),
    });
  });

  app.setNotFoundHandler((request, reply) => {
    void reply.status(404).send({
      statusCode: 404,
      code: 'NOT_FOUND',
      error: 'Not Found',
      message: `Route ${request.method} ${request.url.split('?')[0]} not found`,
      requestId: request.id,
    });
  });

  // ---- Services -----------------------------------------------------------
  const log = app.log;
  const access = new AccessPolicy(config.access);
  if (access.isOpen) {
    log.warn('No ALLOWED_UIDS / ALLOWED_EMAILS / ALLOWED_EMAIL_DOMAINS configured: every verified user of the Firebase project is admitted');
  }

  const firebase = overrides.verifier && overrides.push ? undefined : initFirebase(config, log);
  const verifier = overrides.verifier ?? firebase!.verifier;
  const push = overrides.push ?? firebase!.push;

  const queue = new SerialQueue(config.queue.maxPending);
  const db = new DatabaseService(config.relateDbPath, queue, log, { statementTimeoutMs: config.queue.statementTimeoutMs });
  await db.open();

  const devices = new DeviceService(db, config.brainId, log);
  await devices.ensureBrain();
  const notifications = new NotificationService(db, push, log);
  const matchStore = new MatchStore(config.matchDbPath);
  const meetupStore = new MeetupStore(matchStore.db);
  // The events live in SQLite too, kept in line with the organisers' file on every start.
  const events = new EventStore(matchStore.db);
  const eventsFile = loadEventsFile(config.eventsPath);
  if (eventsFile) events.sync(eventsFile, new Date().toISOString());
  // The agent's memory is a second Relate store with its own queue, so agent work never holds up a sync.
  const memoryDb = new DatabaseService(config.agentMemoryDbPath, new SerialQueue(config.queue.maxPending), log, {
    statementTimeoutMs: config.queue.statementTimeoutMs,
    schema: MEMORY_SCHEMA,
  });
  await memoryDb.open();
  const agentMemory = new AgentMemory(memoryDb);
  const interrupted = await agentMemory.failInterrupted(new Date().toISOString());
  if (interrupted > 0) log.info({ runs: interrupted }, 'Agent runs cut off by the last shutdown will be continued on the next sync');
  const matching = new MatchingService(db, matchStore, meetupStore, events, notifications, log, agentMemory);
  const agent = overrides.agent ?? new DeepAgentRunner(config.openai, config.matchAgent.model, new RelateSaver(agentMemory));
  if (agent.enabled) log.info({ model: agent.model, maxCandidates: config.matchAgent.maxCandidates }, 'Matching agent enabled');
  const schedule = loadMeetupSchedule(config.meetup.slotsPath);
  // The venue's meeting rooms live in SQLite, with a status per room and time.
  const resources = new ResourceStore(matchStore.db);
  if (schedule) resources.sync(resourceSeeds(schedule), new Date().toISOString());
  const meetups = new MeetupService(db, meetupStore, resources, notifications, schedule, config.meetup.minSize, config.meetup.maxPerPerson, log, agentMemory);
  if (schedule) log.info({ slots: schedule.slots.length, minSize: config.meetup.minSize }, 'Meetups enabled');
  const agentMatching = new AgentMatchingService(db, agentMemory, matching, meetups, meetupStore, agent, notifications, config.matchAgent.maxCandidates, log);
  const meetings = new MeetingService(db, notifications, config.meetings, config.brainId, log);
  const sync = new SynchronisationService(
    db,
    new ExactDeduplicationService(),
    new EntityResolver(),
    new AdditiveReconciliationService(),
    matching,
    meetups,
    meetings,
    agentMatching,
    config,
    log,
  );

  const status = new StatusService(db, matchStore, config.brainId);

  const openai = new OpenAIClient(config, log);
  const transcriber = overrides.transcriber ?? new OpenAITranscriber(openai, config.transcription.model);
  const topics = overrides.topics ?? new OpenAITopicExtractor(openai, config.topics.model);
  if (!openai.enabled) {
    log.warn('OPENAI_API_KEY is not set: /api/v1/transcriptions and /api/v1/topics/extract answer 503 AI_UNAVAILABLE');
  }

  let shuttingDown = false;
  app.addHook('preClose', async () => {
    shuttingDown = true;
    log.info('Shutting down: refusing new requests');
  });
  app.addHook('onClose', async () => {
    await notifications.drain(Math.min(10_000, config.shutdownTimeoutMs / 2));
    await db.close();
    await memoryDb.close();
    matchStore.close();
    await firebase?.close();
  });

  // ---- Routes -------------------------------------------------------------
  await registerSwagger(app, config.apiDocsEnabled);
  await app.register(authPlugin, { verifier, access });
  await app.register(joinLinkRoutes, { meetings });
  await app.register(statusRoutes, { status });
  await app.register(healthRoutes, { db, queue, notifications, isShuttingDown: () => shuttingDown });
  if (config.debugKgViewEnabled) {
    log.warn('ENABLE_DEBUG_KG_VIEW is on: the entire knowledge graph is served UNAUTHENTICATED at /debug/kg. Disable it in production.');
    await app.register(debugKgRoutes, { db });
  }
  await app.register(
    async (api) => {
      api.addHook('onRequest', api.requireMember);
      await api.register(deviceRoutes, { devices });
      await api.register(syncRoutes, { sync });
      await api.register(brainRoutes, { sync });
      await api.register(matchRoutes, { matching });
      await api.register(eventRoutes, { events });
      await api.register(accountRoutes, { account: new AccountService(db, matching, config.brainId, log) });
      await api.register(knowledgeRoutes, { knowledge: new KnowledgeScores(db), matchStore });
      await api.register(meetupRoutes, { meetups });
      await api.register(meetingRoutes, { meetings });
      await api.register(transcriptionRoutes, { transcriber, maxAudioBytes: config.transcription.maxAudioBytes });
      await api.register(topicRoutes, { extractor: topics, maxTranscriptChars: config.topics.maxTranscriptChars });
    },
    { prefix: '/api/v1' },
  );

  const services: AppServices = { config, queue, db, devices, sync, matching, matchStore, meetups, meetupStore, resources, events, notifications, meetings, access, transcriber, topics, status, agentMemory, agentMatching };
  return Object.assign(app, { services });
}
