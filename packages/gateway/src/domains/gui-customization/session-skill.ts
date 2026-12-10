import fsSync from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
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
export const YURI_SKILL_ID = 'yuri-customization';
export const SCHEDULED_TASK_SKILL_REFERENCE = 'references/scheduled-tasks.md';

const SCRIPTS: Record<string, string> = {
  'remote-connections.mjs': 'remote-connections-client.mjs',
  'projects.mjs': 'projects-client.mjs',
  'session-skill-command.mjs': 'session-skill-command.mjs',
};

const SKILL_DOCUMENTS = [
  'SKILL.md',
  'references/projects.md',
  'references/history-import.md',
  'references/appearance.md',
  'references/ui-surfaces.md',
  'references/plugin-styles.md',
  'references/gui-api.md',
  'references/workflow.md',
  'references/global-pages.md',
  'references/work-status.md',
  'references/icons.md',
  'references/file-previews.md',
  'references/preview-exports.md',
  'references/remote-connections.md',
  'references/deep-links.md',
  SCHEDULED_TASK_SKILL_REFERENCE,
] as const;

const MANAGED_SKILL_MARKER = '.yuri-managed';

export interface CustomizationSkill {
  readonly file?: string | null;
  readonly projectsCommand?: string | null;
  readonly remoteCommand?: string | null;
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
}

export interface CustomizationResolveOptions {
  readonly remoteBinding?: SkillBinding | null;
  readonly projectBinding?: SkillBinding | null;
}

function resolveAssetPath(stagedName: string, customSourceDir?: string): string {
  const scriptSource = SCRIPTS[stagedName];
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates: string[] = [];

  if (customSourceDir) {
    candidates.push(
      scriptSource ? path.join(customSourceDir, scriptSource) : path.join(customSourceDir, 'skill', stagedName),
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
      path.resolve(baseDir, 'skill', stagedName),
      path.resolve(baseDir, '../skill', stagedName),
      path.resolve(baseDir, '../../skill', stagedName),
      path.resolve(baseDir, '../gui-customization/skill', stagedName),
      path.resolve(baseDir, '../domains/gui-customization/skill', stagedName),
    );
  }

  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) return candidate;
  }
  throw new Error(`Shipped customization skill asset not found: ${stagedName}`);
}

export function readScheduledTaskSkillReference(): Promise<string> {
  return readFile(resolveAssetPath(SCHEDULED_TASK_SKILL_REFERENCE), 'utf8');
}

let shippedDefinition: ReturnType<typeof loadYuriSkillDefinition> | undefined;

export function readYuriSkillDefinition() {
  shippedDefinition ??= loadYuriSkillDefinition().catch((error) => {
    shippedDefinition = undefined;
    throw error;
  });
  return shippedDefinition;
}

async function loadYuriSkillDefinition() {
  const file = resolveAssetPath('SKILL.md');
  const { metadata, content } = parseSkillMarkdown(await readFile(file, 'utf8'));
  if (metadata.name !== YURI_SKILL_ID || typeof metadata.description !== 'string' || !metadata.description.trim() || !content) {
    throw new Error('Invalid shipped Yuri skill definition');
  }
  return { id: YURI_SKILL_ID, name: metadata.name, description: metadata.description, content, path: file };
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

/** Install the public Markdown and references in OpenCode's standard skill directory. */
export async function installYuriOpenCodeSkill(skillsRoot: string): Promise<void> {
  const directory = path.join(skillsRoot, YURI_SKILL_ID);
  const documents = await Promise.all(SKILL_DOCUMENTS.map(async (name) => ({
    name,
    content: await readFile(resolveAssetPath(name), 'utf8'),
  })));
  const installDocuments = async (target: string) => {
    await mkdir(path.join(target, 'references'), { recursive: true, mode: 0o700 });
    const [entry, ...references] = documents;
    await Promise.all(references.map(publish));
    await publish(entry!);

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
      await writeFile(path.join(staging, MANAGED_SKILL_MARKER), `${YURI_SKILL_ID}\n`, { mode: 0o600 });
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
      await readFile(path.join(directory, MANAGED_SKILL_MARKER), 'utf8').catch(() => null) !== `${YURI_SKILL_ID}\n`) {
    throw new Error(`OpenCode skill ${YURI_SKILL_ID} is already installed outside Yuri`);
  }
  await installDocuments(directory);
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

  const prepare = (withRemote: boolean, withProjects: boolean): Promise<string> => {
    const key = `${withRemote}:${withProjects}`;
    if (!resources.has(key)) {
      resources.set(
        key,
        (async () => {
          const stagedFiles = [...SKILL_DOCUMENTS, ...Object.keys(SCRIPTS)].filter(
            (name) =>
              (name !== 'remote-connections.mjs' || withRemote)
              && (name !== 'projects.mjs' || withProjects)
              && (name !== 'session-skill-command.mjs' || withRemote || withProjects),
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
    { remoteBinding = null, projectBinding = null } = {},
  ) => {
    const file = await prepare(Boolean(remoteBinding), Boolean(projectBinding));
    const encode = (binding: SkillBinding) => Buffer.from(JSON.stringify({ ...binding, ...caller })).toString('base64url');
    return {
      file,
      projectsCommand: projectBinding
        ? formatSessionSkillCommand(executable, path.join(path.dirname(file), 'projects.mjs'), encode(projectBinding), 'describe')
        : null,
      remoteCommand: remoteBinding
        ? formatSessionSkillCommand(executable, path.join(path.dirname(file), 'remote-connections.mjs'), encode(remoteBinding), 'describe')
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
    return resolve({ assistantID }, { projectBinding, remoteBinding });
  };

  const injectSessionInstructions: CustomizationSkillInstaller['injectSessionInstructions'] = async (
    client,
    sessionID,
    options = {},
  ) => {
    const skill = await resolve({ sessionID }, options);
    const { projectsCommand, remoteCommand } = skill;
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
    await put({
      sessionID,
      key: CUSTOMIZATION_SKILL_KEY,
      value: `Load the Yuri skill with skill({"id":"${YURI_SKILL_ID}"}) before using these session-bound helpers.${projects}${remote}`,
    });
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
