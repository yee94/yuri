import { Effect, type Scope } from 'effect';
import type { AutomationFeature, AutomationOptions, SwarmContext } from './contracts.ts';
import { createAutomationEngine } from './engine.ts';
import { createAutomationHttpHandler } from './http.ts';
import { createKnowledgeModule, type KnowledgeModule } from './knowledge.ts';

export * from './contracts.ts';
export {
  createGatewayAutomation,
  createGatewayExistingTaskDedup,
  createGatewayModelInvoker,
  createGatewaySourceDataPort,
  type AutomationUsageLedgerPort,
  type GatewayAutomationDeps,
  type GatewayRemoteDelegationLike,
  type GatewayScheduledTaskRunLike,
  type GatewayScheduledTaskRunPageLike,
  type GatewayScheduledTasksLike,
  type GatewaySettingsReaderLike,
  type GatewaySmallModelLike,
  type MaybeLazy,
} from './gateway-adapter.ts';

export function createAutomation(
  context: SwarmContext,
  options?: AutomationOptions,
): AutomationFeature {
  let knowledgeModule!: KnowledgeModule;

  return createAutomationEngine(context, options, {
    createKnowledgeApi: (deps) => {
      knowledgeModule = createKnowledgeModule({
        context,
        options: options ?? {},
        getStore: deps.getStore,
        ensureReady: deps.ensureReady,
        flushOutbox: deps.flushOutbox,
        cancelJobsForSessionSources: deps.cancelJobsForSessionSources,
      });
      return knowledgeModule.api;
    },
    applyProposedChangesInTx: (store, job, result, now) => {
      knowledgeModule.applyProposedChangesInTx(store, job, result, now);
    },
    onSessionInvalidated: async (input) => {
      await knowledgeModule.api.invalidateSession(input);
    },
    onReplicaUpdated: (scope, keys) => {
      knowledgeModule.onReplicaUpdated(scope, keys);
    },
    createHttpHandler: (feature) => createAutomationHttpHandler(context, feature, options?.memoryModels),
  });
}

export function createAutomationScoped(
  context: SwarmContext,
  options?: AutomationOptions,
): Effect.Effect<AutomationFeature, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.promise(async () => {
      const feature = createAutomation(context, options);
      await feature.ready;
      return feature;
    }),
    (feature) => Effect.promise(async () => feature.close()),
  );
}
