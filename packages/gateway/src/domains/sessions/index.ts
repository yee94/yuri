import { Effect, Layer } from 'effect';
import type { GatewayRouter } from '../../core/router.ts';
import { MessageQueueService, MessageQueueServiceLive, registerMessageQueueRoutes, type MessageQueueDomain } from './message-queue.ts';
import {
  SessionMetadataLive, SessionMetadataService, registerSessionMetadataRoutes, type SessionMetadataDomain,
} from './metadata-and-folders.ts';
import { SessionIndexService, SessionIndexServiceLive, registerSessionIndexRoutes, type SessionIndexApi } from './session-index.ts';
import { SessionUpstream, type SessionUpstreamService } from './shared.ts';
import { TranscriptService, TranscriptServiceLive, registerTranscriptRoutes, type TranscriptDomain } from './turn-pages-and-cache.ts';

export * from './message-projection.ts';
export * from './message-queue.ts';
export * from './metadata-and-folders.ts';
export * from './session-index.ts';
export { SessionUpstream, SessionUpstreamLive, type SessionUpstreamService } from './shared.ts';
export * from './turn-pages-and-cache.ts';

/** Requires GatewayConfig, SqliteManager, CanonicalEventBus and SessionUpstream. */
export const SessionsDomainLive = Layer.mergeAll(
  SessionIndexServiceLive.pipe(Layer.provideMerge(SessionMetadataLive)),
  TranscriptServiceLive,
  MessageQueueServiceLive,
);

export interface SessionDomainServices {
  readonly index: SessionIndexApi;
  readonly metadata: SessionMetadataDomain;
  readonly transcript: TranscriptDomain;
  readonly messageQueue: MessageQueueDomain;
  readonly upstream: SessionUpstreamService;
}

export const sessionDomainServices = Effect.gen(function* () {
  return {
    index: yield* SessionIndexService,
    metadata: yield* SessionMetadataService,
    transcript: yield* TranscriptService,
    messageQueue: yield* MessageQueueService,
    upstream: yield* SessionUpstream,
  } satisfies SessionDomainServices;
});

export const registerSessionRoutes = (router: GatewayRouter, services: SessionDomainServices): void => {
  registerSessionIndexRoutes(router, services.index, services.upstream);
  registerSessionMetadataRoutes(router, services.metadata, services.index);
  registerTranscriptRoutes(router, services.transcript);
  registerMessageQueueRoutes(router, services.messageQueue);
};
