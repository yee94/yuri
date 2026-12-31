export { LlmBridge, LLM_BRIDGE_VERSION } from './bridge-contract.ts';
export {
  BRIDGE_PLUGIN_PATHS,
  createLlmBridgeRuntime,
  ensureLlmBridgeDirectory,
  generateCleanCompletion,
  prepareLlmBridgeDirectory,
  stopLlmBridgeDirectory,
  type CleanBridgeResult,
  type GenerateCleanCompletionInput,
  type LlmBridgeRuntime,
} from './bridge-client.ts';
export {
  BLOCKED_PROVIDER_IDS,
  CONNECTED_CATALOG_TIMEOUT_MS,
  isBlockedProviderId,
  isConnectedModel,
  listLlmModels,
  loadConnectedCatalog,
  modelAcceptsImages,
  parseModelRef,
  projectConnectedModels,
  resolveLlmModel,
  type LlmCatalog,
  type LlmModelEntry,
  type LlmModelRef,
  type LlmProviderEntry,
  type LoadCatalogOptions,
} from './catalog.ts';
export {
  LlmError,
  MAX_ATTACHMENT_BYTES,
  createBridgeHttpTransport,
  createChatCompletion,
  createGatewayLlmDelegate,
  generateOpenCodeText,
  parseDataUrl,
  runChatCompletion,
  toOpenAICompletion,
  type ChatCompletionDeps,
  type GatewayLlmDelegate,
  type GatewayLlmDelegateOptions,
  type LlmCompleteOptions,
  type LlmDelegate,
  type ProviderForwardMeta,
  type RunChatCompletionInput,
} from './completions.ts';
export type { BridgeHttpTransport, BridgeHttpTransportContext } from './bridge-plugin.ts';
export {
  LlmGateway,
  makeLlmGatewayFromDelegate,
  makeLlmGatewayLive,
  type LlmGatewayServiceShape,
} from './service.ts';
