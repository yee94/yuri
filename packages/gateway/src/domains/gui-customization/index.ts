import type { GatewayRouter } from '../../core/router.ts';
import {
  registerProjectsSkill,
  PROJECTS_SKILL_PATH,
  type ProjectRecord,
  type RegisterProjectsSkillOptions,
} from './projects.ts';
import {
  registerRemoteConnectionsSkill,
  REMOTE_CONNECTIONS_SKILL_PATH,
  type RegisterRemoteConnectionsSkillOptions,
  type RemoteConnectionsAdapter,
} from './remote-connections.ts';
import {
  createCustomizationSkillInstaller,
  registerCustomizationSessionSkill,
  CUSTOMIZATION_SKILL_KEY,
  type CustomizationInstallerOptions,
  type CustomizationResolveOptions,
  type CustomizationSkillInstaller,
  type RegisterCustomizationSessionSkillOptions,
  type ResolveAssistantSkillOptions,
  type SkillBinding,
} from './session-skill.ts';

export {
  authorizeSkillRequest,
  formatSessionSkillCommand,
  isBoundSkillCaller,
  normalizeLoopbackOrigin,
  parseSkillCaller,
  resolveHostOrigin,
  type BoundCallerOptions,
  type SkillAuthOptions,
  type SkillCaller,
  type SkillSessionClient,
} from './skill-caller.ts';

export {
  createCustomizationSkillInstaller,
  registerCustomizationSessionSkill,
  CUSTOMIZATION_SKILL_KEY,
  type CustomizationInstallerOptions,
  type CustomizationResolveOptions,
  type CustomizationSkillInstaller,
  type RegisterCustomizationSessionSkillOptions,
  type ResolveAssistantSkillOptions,
  type SkillBinding,
};

export {
  createProjectSessionLifecycle,
  lifecycleOperations,
  pageTaskRows,
  validLifecycleInput,
  WORKSPACE_INSTRUCTION_KEY,
  type LifecycleOperation,
  type LifecycleProjectRecord,
  type ProjectSessionLifecycle,
  type ProjectSessionLifecycleDeps,
  type SessionArchiveServiceLike,
  type SessionMetadataStoreLike,
  type TaskRow,
} from './projects-lifecycle.ts';

export {
  listRemoteTaskRows,
  makeRemoteTaskOpenCodeClient,
  remoteProjectOperations,
  runRemoteProjectOperation,
  validRemoteProjectInput,
  type RemoteHostEntry,
  type RemoteHostGatewayLike,
  type RemoteProjectEntry,
  type RemoteProjectOperation,
  type RemoteTarget,
  type RemoteTaskLeaseLike,
} from './projects-remote.ts';

export {
  importSessionOperations,
  runImportSession,
  validImportSessionInput,
  type RunImportSessionDeps,
} from './projects-import.ts';

export {
  registerProjectsSkill,
  PROJECTS_SKILL_PATH,
  type ProjectRecord,
  type RegisterProjectsSkillOptions,
};

export {
  registerRemoteConnectionsSkill,
  REMOTE_CONNECTIONS_SKILL_PATH,
  type RegisterRemoteConnectionsSkillOptions,
  type RemoteConnectionsAdapter,
};

export interface RegisterGuiCustomizationRoutesOptions
  extends Omit<RegisterProjectsSkillOptions, 'remoteHostGateway' | 'sessionLifecycle'>,
    Pick<RegisterRemoteConnectionsSkillOptions, 'adapter'> {
  readonly yuriDataDir: string;
  readonly sourceDir?: string;
  readonly remoteHostGateway?: RegisterProjectsSkillOptions['remoteHostGateway'];
  readonly sessionLifecycle?: RegisterProjectsSkillOptions['sessionLifecycle'];
}

/**
 * Convenience composition helper for `server.ts`: registers both
 * `/api/yuri/session-skills/projects` and `/api/yuri/session-skills/remote-connections`
 * and returns a configured `CustomizationSkillInstaller`.
 */
export function registerGuiCustomizationRoutes(
  router: GatewayRouter,
  options: RegisterGuiCustomizationRoutesOptions,
): CustomizationSkillInstaller {
  registerProjectsSkill(router, options);
  registerRemoteConnectionsSkill(router, {
    adapter: options.adapter,
    createClient: options.createClient,
    hostOrigin: options.hostOrigin,
    hasAssistant: options.hasAssistant,
    getAuthHeaders: options.getAuthHeaders,
    verifyCallerAuth: options.verifyCallerAuth,
    getClientIp: options.getClientIp,
    isEnabled: options.isEnabled,
  });
  return createCustomizationSkillInstaller({
    yuriDataDir: options.yuriDataDir,
    sourceDir: options.sourceDir,
  });
}
