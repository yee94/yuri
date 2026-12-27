import fsSync from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSkillMarkdown } from '../../core/skill-markdown.ts';
import {
  formatSessionSkillCommand,
  normalizeLoopbackOrigin,
} from './skill-caller.ts';

export const CUSTOMIZATION_SKILL_KEY = 'yuri.customization';
export const FLEET_SKILL_KEY = 'yuri.fleet';
export const YURI_SKILL_ID = 'yuri';
export const YURI_GUI_SKILL_ID = 'change-yuri';
export const SCHEDULED_TASK_SKILL_REFERENCE = 'references/scheduled-tasks.md';

const SCRIPTS: Record<string, string> = {
  'remote-connections.mjs': 'remote-connections-client.mjs',
  'projects.mjs': 'projects-client.mjs',
  'fleet.mjs': 'fleet-client.mjs',
  'session-skill-command.mjs': 'session-skill-command.mjs',
};

const OPERATIONS_SKILL_DOCUMENTS = [
  'SKILL.md',
  'references/projects.md',
  'references/history-import.md',
  'references/remote-connections.md',
  'references/fleet.md',
  'references/deep-links.md',
  SCHEDULED_TASK_SKILL_REFERENCE,
  'references/automation.md',
  'references/scripts.md',
  'references/script-workflows.md',
] as const;

const GUI_SKILL_DOCUMENTS = [
  'SKILL.md',
  'references/appearance.md',
  'references/ui-surfaces.md',
  'references/plugin-styles.md',
  'references/gui-api.md',
  'references/host-plugin-tools.md',
  'references/workflow.md',
  'references/global-pages.md',
  'references/work-status.md',
  'references/icons.md',
  'references/file-previews.md',
  'references/preview-exports.md',
] as const;

interface ManagedSkillSpec {
  readonly id: string;
  readonly assetSubdir: 'skill' | 'gui-skill';
  readonly documents: readonly string[];
}

const OPERATIONS_SKILL_SPEC: ManagedSkillSpec = {
  id: YURI_SKILL_ID,
  assetSubdir: 'skill',
  documents: OPERATIONS_SKILL_DOCUMENTS,
};

const GUI_SKILL_SPEC: ManagedSkillSpec = {
  id: YURI_GUI_SKILL_ID,
  assetSubdir: 'gui-skill',
  documents: GUI_SKILL_DOCUMENTS,
};

export const PRIVATE_SKILLS: readonly ManagedSkillSpec[] = [
  OPERATIONS_SKILL_SPEC,
  GUI_SKILL_SPEC,
];

export interface CustomizationSkill {
  readonly file?: string | null;
  readonly projectsCommand?: string | null;
  readonly remoteCommand?: string | null;
  readonly fleetCommand?: string | null;
}

export interface SkillBinding {
  readonly hostOrigin: string;
  readonly upstreamOrigin?: string;
  readonly registrationFile?: string;
  readonly tokenFile?: string;
}

export interface CustomizationInstallerOptions {
  readonly yuriDataDir: string;
  /** Optional explicit directory containing `skill/` and `*-client.mjs` assets (tests / custom bundles). */
  readonly sourceDir?: string;
  /** Override node/bun executable path used when formatting helper commands. */
  readonly executable?: string;
}

export interface ResolveAssistantSkillOptions {
  readonly hostOrigin?: string | null;
  readonly upstreamOrigin?: string | null;
  readonly registrationFile?: string | null;
  readonly tokenFile?: string | null;
  /** Auth headers for local-gateway token mode; written to a `0600` file, never embedded in commands. */
  readonly authHeaders?: Record<string, string> | null;
  readonly hasRemoteConnections?: boolean;
  readonly hasProjects?: boolean;
  readonly hasFleet?: boolean;
}

export interface CustomizationResolveOptions {
  readonly remoteBinding?: SkillBinding | null;
  readonly projectBinding?: SkillBinding | null;
  readonly fleetBinding?: SkillBinding | null;
}

function resolveAssetPath(
  stagedName: string,
  customSourceDir?: string,
  assetSubdir: ManagedSkillSpec['assetSubdir'] = 'skill',
): string {
  const scriptSource = SCRIPTS[stagedName];
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates: string[] = [];

  if (customSourceDir) {
    candidates.push(
      scriptSource ? path.join(customSourceDir, scriptSource) : path.join(customSourceDir, assetSubdir, stagedName),
      path.join(customSourceDir, stagedName),
    );
  }

  if (scriptSource) {
    candidates.push(
      path.resolve(baseDir, scriptSource),
      path.resolve(baseDir, 'session-skills', scriptSource),
      path.resolve(baseDir, '../session-skills', scriptSource),
      path.resolve(baseDir, 'gui-customization', scriptSource),
      path.resolve(baseDir, '../gui-customization', scriptSource),
      path.resolve(baseDir, '../domains/gui-customization', scriptSource),
      path.resolve(baseDir, '..', scriptSource),
    );
  } else {
    candidates.push(
      path.resolve(baseDir, assetSubdir, stagedName),
      path.resolve(baseDir, '..', assetSubdir, stagedName),
      path.resolve(baseDir, '../..', assetSubdir, stagedName),
      path.resolve(baseDir, '../gui-customization', assetSubdir, stagedName),
      path.resolve(baseDir, '../domains/gui-customization', assetSubdir, stagedName),
    );
  }

  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) return candidate;
  }
  throw new Error(`Shipped customization skill asset not found: ${assetSubdir}/${stagedName}`);
}

export function readScheduledTaskSkillReference(): Promise<string> {
  return readPrivateSkill(YURI_SKILL_ID, SCHEDULED_TASK_SKILL_REFERENCE);
}

export async function readPrivateSkill(id: string, resource = 'SKILL.md'): Promise<string> {
  const spec = PRIVATE_SKILLS.find((entry) => entry.id === id);
  if (!spec?.documents.includes(resource)) throw new Error('Unknown Yuri skill resource');
  return readFile(resolveAssetPath(resource, undefined, spec.assetSubdir), 'utf8');
}

type ShippedSkillDefinition = {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly path: string;
};

const shippedDefinitions = new Map<string, Promise<ShippedSkillDefinition>>();

function readManagedSkillDefinition(spec: ManagedSkillSpec): Promise<ShippedSkillDefinition> {
  let pending = shippedDefinitions.get(spec.id);
  if (!pending) {
    pending = loadManagedSkillDefinition(spec).catch((error) => {
      shippedDefinitions.delete(spec.id);
      throw error;
    });
    shippedDefinitions.set(spec.id, pending);
  }
  return pending;
}

export function readYuriSkillDefinition(): Promise<ShippedSkillDefinition> {
  return readManagedSkillDefinition(OPERATIONS_SKILL_SPEC);
}

export function readYuriGuiSkillDefinition(): Promise<ShippedSkillDefinition> {
  return readManagedSkillDefinition(GUI_SKILL_SPEC);
}

async function loadManagedSkillDefinition(spec: ManagedSkillSpec): Promise<ShippedSkillDefinition> {
  const file = resolveAssetPath('SKILL.md', undefined, spec.assetSubdir);
  const { metadata, content } = parseSkillMarkdown(await readFile(file, 'utf8'));
  if (metadata.name !== spec.id || typeof metadata.description !== 'string' || !metadata.description.trim() || !content) {
    throw new Error(`Invalid shipped Yuri skill definition: ${spec.id}`);
  }
  return { id: spec.id, name: metadata.name, description: metadata.description, content, path: file };
}

async function writeAtomicFile(target: string, content: string, mode = 0o600): Promise<void> {
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

export interface CustomizationSkillInstaller {
  readonly resolve: (
    caller: { readonly sessionID: string } | { readonly assistantID: string },
    options?: CustomizationResolveOptions,
  ) => Promise<CustomizationSkill>;
  readonly resolveForAssistant: (
    assistantID: string,
    options?: ResolveAssistantSkillOptions,
  ) => Promise<CustomizationSkill>;
  readonly ensureTokenFile: (hostOrigin: string, authHeaders: Record<string, string>) => Promise<string>;
}

/** Stage immutable, shipped instructions; never edit the user's global skills/config. */
export function createCustomizationSkillInstaller({
  yuriDataDir,
  sourceDir,
  executable = process.execPath,
}: CustomizationInstallerOptions): CustomizationSkillInstaller {
  const resources = new Map<string, Promise<string>>();

  const prepare = (withRemote: boolean, withProjects: boolean, withFleet: boolean): Promise<string> => {
    const key = `${withRemote}:${withProjects}:${withFleet}`;
    if (!resources.has(key)) {
      resources.set(
        key,
        (async () => {
          const stagedFiles = [...OPERATIONS_SKILL_DOCUMENTS, ...Object.keys(SCRIPTS)].filter(
            (name) =>
              (name !== 'remote-connections.mjs' || withRemote)
              && (name !== 'projects.mjs' || withProjects)
              && (name !== 'fleet.mjs' || withFleet)
              && (name !== 'session-skill-command.mjs' || withRemote || withProjects || withFleet),
          );
          const contents = await Promise.all(
            stagedFiles.map((name) => readFile(resolveAssetPath(name, sourceDir), 'utf8')),
          );
          const hash = createHash('sha256').update(contents.join('\0')).digest('hex').slice(0, 16);
          const directory = path.join(yuriDataDir, 'session-skills', `yuri-customization-${hash}`);
          await mkdir(path.join(directory, 'references'), { recursive: true, mode: 0o700 });
          await Promise.all(
            stagedFiles.map((name, index) => writeAtomicFile(path.join(directory, name), contents[index]!, 0o600)),
          );
          return path.join(directory, 'SKILL.md');
        })().catch((error) => {
          resources.delete(key);
          throw error;
        }),
      );
    }
    return resources.get(key)!;
  };

  /** Write a `0600` credential file so auth headers never enter command args or instructions. */
  const ensureTokenFile = async (hostOrigin: string, authHeaders: Record<string, string>): Promise<string> => {
    const normalized = normalizeLoopbackOrigin(hostOrigin);
    if (!normalized) throw new Error('Invalid loopback hostOrigin for skill token file');
    const entries = Object.entries(authHeaders).filter(
      ([k, v]) => typeof k === 'string' && typeof v === 'string' && v.trim().length > 0,
    );
    if (entries.length === 0) throw new Error('Auth headers are empty');
    const payload = JSON.stringify({ hostOrigin: normalized, headers: Object.fromEntries(entries) });
    const hash = createHash('sha256').update(payload).digest('hex').slice(0, 16);
    const dir = path.join(yuriDataDir, 'session-skills');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tokenFile = path.join(dir, `.gateway-skill-auth-${hash}.json`);
    await writeAtomicFile(tokenFile, payload, 0o600);
    return tokenFile;
  };

  /** Stage the resource set and format the bound helper commands for one caller (`{sessionID}` or `{assistantID}`). */
  const resolve: CustomizationSkillInstaller['resolve'] = async (
    caller,
    { remoteBinding = null, projectBinding = null, fleetBinding = null } = {},
  ) => {
    const file = await prepare(Boolean(remoteBinding), Boolean(projectBinding), Boolean(fleetBinding));
    const encode = (binding: SkillBinding) => Buffer.from(JSON.stringify({ ...binding, ...caller })).toString('base64url');
    return {
      file,
      projectsCommand: projectBinding
        ? formatSessionSkillCommand(executable, path.join(path.dirname(file), 'projects.mjs'), encode(projectBinding), 'describe')
        : null,
      remoteCommand: remoteBinding
        ? formatSessionSkillCommand(executable, path.join(path.dirname(file), 'remote-connections.mjs'), encode(remoteBinding), 'describe')
        : null,
      fleetCommand: fleetBinding
        ? formatSessionSkillCommand(executable, path.join(path.dirname(file), 'fleet.mjs'), encode(fleetBinding), 'describe')
        : null,
    };
  };

  const resolveForAssistant: CustomizationSkillInstaller['resolveForAssistant'] = async (
    assistantID,
    options = {},
  ) => {
    const hostOrigin = normalizeLoopbackOrigin(options.hostOrigin);
    let binding: SkillBinding | null = null;
    if (hostOrigin) {
      if (options.registrationFile && options.upstreamOrigin) {
        binding = {
          hostOrigin,
          upstreamOrigin: options.upstreamOrigin,
          registrationFile: options.registrationFile,
        };
      } else if (options.tokenFile) {
        binding = { hostOrigin, tokenFile: options.tokenFile };
      } else if (options.authHeaders && Object.keys(options.authHeaders).length > 0) {
        const tokenFile = await ensureTokenFile(hostOrigin, options.authHeaders);
        binding = { hostOrigin, tokenFile };
      }
    }
    const projectBinding = binding && options.hasProjects !== false ? binding : null;
    const remoteBinding = binding && options.hasRemoteConnections === true ? binding : null;
    const fleetBinding = binding && options.hasFleet === true ? binding : null;
    return resolve({ assistantID }, { projectBinding, remoteBinding, fleetBinding });
  };

  return { resolve, resolveForAssistant, ensureTokenFile };
}
