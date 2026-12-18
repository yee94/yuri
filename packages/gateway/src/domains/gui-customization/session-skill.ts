import fsSync from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RouteTier, type GatewayRouter } from '../../core/router.ts';
import { parseSkillMarkdown } from '../../core/skill-markdown.ts';
import { route } from '../assistants/support.ts';
import {
  formatSessionSkillCommand,
  normalizeLoopbackOrigin,
  type SkillSessionClient,
} from './skill-caller.ts';

export const CUSTOMIZATION_SKILL_KEY = 'yuri.customization';
export const FLEET_SKILL_KEY = 'yuri.fleet';
export const YURI_SKILL_ID = 'yuri';
export const YURI_GUI_SKILL_ID = 'change-yuri';
export const SCHEDULED_TASK_SKILL_REFERENCE = 'references/scheduled-tasks.md';

const LEGACY_MANAGED_SKILL_IDS = ['yuri-customization', 'yuri-gui-customization'] as const;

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

const MANAGED_OPEN_CODE_SKILLS: readonly ManagedSkillSpec[] = [
  OPERATIONS_SKILL_SPEC,
  GUI_SKILL_SPEC,
];

const MANAGED_SKILL_MARKER = '.yuri-managed';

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
  readonly fleetContextXml?: string | null;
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
  return readFile(resolveAssetPath(SCHEDULED_TASK_SKILL_REFERENCE, undefined, 'skill'), 'utf8');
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

async function installManagedOpenCodeSkill(skillsRoot: string, spec: ManagedSkillSpec): Promise<void> {
  const directory = path.join(skillsRoot, spec.id);
  const documents = await Promise.all(spec.documents.map(async (name) => ({
    name,
    content: await readFile(resolveAssetPath(name, undefined, spec.assetSubdir), 'utf8'),
  })));
  const expectedRefs = new Set(
    spec.documents
      .filter((name) => name.startsWith('references/'))
      .map((name) => name.slice('references/'.length)),
  );
  const installDocuments = async (target: string) => {
    const refsDir = path.join(target, 'references');
    await mkdir(refsDir, { recursive: true, mode: 0o700 });
    const [entry, ...references] = documents;
    await Promise.all(references.map(publish));
    await publish(entry!);

    const existingRefs = await readdir(refsDir).catch(() => [] as string[]);
    await Promise.all(
      existingRefs
        .filter((name) => !expectedRefs.has(name))
        .map((name) => rm(path.join(refsDir, name), { recursive: true, force: true })),
    );

    async function publish({ name, content }: (typeof documents)[number]) {
      const file = path.join(target, name);
      if (await readFile(file, 'utf8').catch(() => null) !== content) await writeAtomicFile(file, content);
    }
  };

  await mkdir(skillsRoot, { recursive: true });
  const current = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!current) {
    const staging = await mkdtemp(path.join(skillsRoot, '.yuri-skill-'));
    try {
      await installDocuments(staging);
      await writeFile(path.join(staging, MANAGED_SKILL_MARKER), `${spec.id}\n`, { mode: 0o600 });
      try {
        await rename(staging, directory);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'EPERM') throw error;
      }
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  if (!(await lstat(directory)).isDirectory() ||
      await readFile(path.join(directory, MANAGED_SKILL_MARKER), 'utf8').catch(() => null) !== `${spec.id}\n`) {
    throw new Error(`OpenCode skill ${spec.id} is already installed outside Yuri`);
  }
  await installDocuments(directory);
}

/** Install the public Markdown and references for all built-in Yuri skills in OpenCode's standard skill directory. */
export async function installYuriOpenCodeSkill(skillsRoot: string): Promise<void> {
  const results = await Promise.allSettled(
    MANAGED_OPEN_CODE_SKILLS.map((spec) => installManagedOpenCodeSkill(skillsRoot, spec)),
  );
  // Retire renamed legacy Yuri-managed skill directories while preserving any user-owned directory.
  await Promise.allSettled(
    LEGACY_MANAGED_SKILL_IDS.map(async (legacyId) => {
      const legacyDir = path.join(skillsRoot, legacyId);
      const stat = await lstat(legacyDir).catch(() => null);
      if (!stat?.isDirectory()) return;
      const marker = await readFile(path.join(legacyDir, MANAGED_SKILL_MARKER), 'utf8').catch(() => null);
      if (marker === `${legacyId}\n`) {
        await rm(legacyDir, { recursive: true, force: true });
      }
    }),
  );
  const firstRejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (firstRejected) throw firstRejected.reason;
}

export interface CustomizationSkillInstaller {
  (client: SkillSessionClient, sessionID: string, options?: CustomizationResolveOptions): Promise<CustomizationSkill>;
  readonly resolve: (
    caller: { readonly sessionID: string } | { readonly assistantID: string },
    options?: CustomizationResolveOptions,
  ) => Promise<CustomizationSkill>;
  readonly resolveForAssistant: (
    assistantID: string,
    options?: ResolveAssistantSkillOptions,
  ) => Promise<CustomizationSkill>;
  readonly injectSessionInstructions: (
    client: SkillSessionClient,
    sessionID: string,
    options?: CustomizationResolveOptions,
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

  const injectSessionInstructions: CustomizationSkillInstaller['injectSessionInstructions'] = async (
    client,
    sessionID,
    options = {},
  ) => {
    const skill = await resolve({ sessionID }, options);
    const { projectsCommand, remoteCommand, fleetCommand } = skill;
    const projects = projectsCommand
      ? `\nBound project helper: ${projectsCommand}\n`
      : ' No bound project helper is provided.';
    const remote = remoteCommand
      ? ` Bound local desktop helper: ${remoteCommand}`
      : ' No bound SSH/Relay command is provided.';
    const put = client?.session?.instructions?.entry?.put;
    if (typeof put !== 'function') {
      throw new Error('OpenCode client does not support session.instructions.entry.put');
    }
    const moveHint = projectsCommand
      ? ' To move a session to a Yuri project or multi-directory workspace, use the bound project helper (`move-session` with `projectId` from `list`) rather than `tools.opencode.session.move` alone (OpenCode only changes the raw directory and cannot bind Yuri workspace ownership).'
      : '';
    await put({
      sessionID,
      key: CUSTOMIZATION_SKILL_KEY,
      value: `Load the Yuri skill with skill({"id":"${YURI_SKILL_ID}"}) before using these session-bound helpers.${moveHint}${projects}${remote}`,
    });
    if (fleetCommand) {
      const fleetLines = [
        options.fleetContextXml?.trim() || '',
        'Coding agents inherit the parent model unless the host has a default-model override. On model mismatch, choose an explicit target from details.suggestions and re-delegate with a fresh launchKey. Surface waiting_input to the user.',
        'Multi-machine orchestration rules: (1) Call fleet-list before acting if you need live online status or remote project paths; (2) Use host-exec for single commands on access="full" hosts; (3) Use delegate (async by default) to drive another machine as a remote subagent/A2A worker—you will be woken with its report on completion.',
        `For fleet & remote delegation details, load skill({"id":"${YURI_SKILL_ID}"}) and read references/fleet.md.`,
        `Bound fleet helper: ${fleetCommand}`,
      ].filter(Boolean).join('\n');
      await put({
        sessionID,
        key: FLEET_SKILL_KEY,
        value: fleetLines,
      });
    }
    return skill;
  };

  const install = Object.assign(
    (client: SkillSessionClient, sessionID: string, options?: CustomizationResolveOptions) =>
      injectSessionInstructions(client, sessionID, options),
    {
      resolve,
      resolveForAssistant,
      injectSessionInstructions,
      ensureTokenFile,
    },
  );

  return install;
}

export interface RegisterCustomizationSessionSkillOptions {
  readonly yuriDataDir: string;
  readonly sourceDir?: string;
  readonly shouldIntercept?: () => boolean;
  readonly waitForOpenCodeReady?: () => Promise<void>;
  readonly createClient: () => SkillSessionClient;
  readonly resolveBindings?: (req: Request) => Promise<CustomizationResolveOptions> | CustomizationResolveOptions;
}

/** Managed local servers share the resource filesystem; external servers do not. */
export function registerCustomizationSessionSkill(
  router: GatewayRouter,
  options: RegisterCustomizationSessionSkillOptions,
): CustomizationSkillInstaller {
  const installer = createCustomizationSkillInstaller({
    yuriDataDir: options.yuriDataDir,
    sourceDir: options.sourceDir,
  });

  router.post(
    '/api/session',
    route(async (ctx) => {
      if (options.shouldIntercept && !options.shouldIntercept()) {
        return Response.json({ error: 'Not handled by customization session admission' }, { status: 404 });
      }
      let rawText: string;
      try {
        rawText = await ctx.request.text();
      } catch {
        return Response.json({ error: 'Session input must be an object' }, { status: 400 });
      }
      if (Buffer.byteLength(rawText, 'utf8') > 1024 * 1024) {
        return Response.json({ error: 'Payload too large' }, { status: 413 });
      }
      let body: unknown = {};
      if (rawText.trim()) {
        try {
          body = JSON.parse(rawText);
        } catch {
          return Response.json({ error: 'Session input must be an object' }, { status: 400 });
        }
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return Response.json({ error: 'Session input must be an object' }, { status: 400 });
      }
      const input = body as Record<string, unknown>;
      let client: SkillSessionClient | undefined;
      let created: Record<string, unknown> | undefined;
      try {
        await options.waitForOpenCodeReady?.();
        client = options.createClient();
        if (typeof client.session.create !== 'function') {
          throw new Error('Session creation unavailable');
        }
        created = await client.session.create(input);
        if (typeof created?.id !== 'string' || !created.id) {
          throw new Error('Session creation was not confirmed');
        }
        const bindings = options.resolveBindings ? await options.resolveBindings(ctx.request) : {};
        await installer.injectSessionInstructions(client, created.id, bindings);
        return Response.json({ data: created });
      } catch {
        let retainedSessionID = typeof created?.id === 'string' ? created.id : undefined;
        if (retainedSessionID && !input.id && typeof client?.session?.remove === 'function') {
          try {
            await client.session.remove({ sessionID: retainedSessionID });
            retainedSessionID = undefined;
          } catch {
            // Preserve the ID when rollback cannot be confirmed.
          }
        }
        return Response.json(
          {
            code: 'session_skill_initialization_failed',
            error: 'New session capability initialization failed',
            ...(retainedSessionID ? { sessionID: retainedSessionID } : {}),
          },
          { status: 503 },
        );
      }
    }),
    RouteTier.YURI_DOMAINS,
  );

  return installer;
}
