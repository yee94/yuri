import { isRecord } from '../core/values.ts';
import { turnAttachment } from './agent-attachments.ts';
import { engines, externalTerminals, isEngine, isEngineModel, modelEngine, ResumeUnavailable, type Engine, type RunTurn } from './agent-turn.ts';
import type { BuiltinMessage, TurnContext, TurnExecutor } from './drivers/builtin-engine.ts';
import { privateEngines, type AgentRegistry } from '../plugins/agent-registry.ts';
import type { AgentExtensions } from '../plugins/agent-contract.ts';
import { privateEngineAvailable } from '../plugins/agent-availability.ts';

type Runners = Partial<Record<Engine | 'opencode', RunTurn>>;
const drivers: Runners = {
  'claude-code': async input => (await import('./drivers/claude-code.ts')).runClaudeCode(input),
  codex: async input => (await import('./drivers/codex.ts')).runCodex(input),
  pi: async input => (await import('./drivers/pi.ts')).runPi(input),
  omp: async input => (await import('./drivers/pi.ts')).runOmp(input),
  amp: async input => (await import('./drivers/terminal-cli.ts')).runAmp(input),
  devin: async input => (await import('./drivers/terminal-cli.ts')).runDevin(input),
  grok: async input => (await import('./drivers/terminal-cli.ts')).runGrok(input),
  antigravity: async input => (await import('./drivers/antigravity.ts')).runAntigravity(input),
  opencode: async input => (await import('./drivers/antigravity.ts')).runOpenCode(input),
};
for (const engine of engines) {
  const preset = externalTerminals.get(engine);
  if (preset) drivers[engine] = async input => (await import('./drivers/external-acp.ts')).runExternalAcp(preset, input);
}

async function context(messages: readonly BuiltinMessage[], dataDir: string) {
  const images: { mime: string; data: string }[] = [];
  const lines: string[] = [];
  for (const message of messages) {
    const text = message.text ?? message.content?.map(part => part.type === 'text' ? part.text :
      part.type === 'tool' && part.state?.status === 'completed' && typeof part.state.output === 'string' ? `\n[${part.name} result] ${part.state.output}\n` : '').join('');
    if (text) lines.push(`${message.type} (${message.agent ?? 'user'}): ${text}`);
    for (const file of message.files ?? []) {
      if (!isRecord(file)) throw new Error('Invalid attachment');
      const { data, mime, uri } = await turnAttachment(file, dataDir);
      if (data && /^image\/(png|jpeg|gif|webp)$/i.test(mime)) {
        images.push({ mime, data });
        lines.push(`[Image ${images.length}: ${String(file.name ?? file.filename ?? mime)}]`);
      } else if (data && mime.startsWith('text/')) {
        lines.push(Buffer.from(data, 'base64').toString('utf8'));
      } else if (uri && !uri.startsWith('data:')) {
        // Do not dereference arbitrary client-provided paths or URLs with Host privileges.
        lines.push(`[Attachment reference: ${uri}]`);
      } else throw new Error(`Unsupported attachment: ${mime}`);
    }
  }
  return { images, transcript: lines.join('\n') };
}

function delegation(text: string) {
  const request = /^\/delegate(?:\s+([^\s]+)(?:\s+([\s\S]*))?)?$/u.exec(text.trim());
  if (!request) return null;
  const workers = [...new Set(request[1]?.split(',') ?? [])];
  const task = request[2]?.trim();
  if (!workers.length || !workers.every((id): id is Engine | 'opencode' => id === 'opencode' || isEngine(id)) || !task) {
    throw new Error(`Expected /delegate <opencode,${engines.join(',')}> <task>`);
  }
  return { workers, task };
}

async function run(ctx: TurnContext, runners: Runners, engine: keyof Runners, prompt: string, images: Awaited<ReturnType<typeof context>>['images'], resume?: string, extensions?: AgentExtensions) {
  const model = ctx.session.model;
  const started = new Map<string, number>();
  let events = Promise.resolve();
  const execute: RunTurn | undefined = extensions && engine === 'opencode' && runners === drivers
    ? async input => (await import('./drivers/private-opencode.ts')).runPrivateOpenCode(input) : runners[engine];
  if (!execute) throw new Error('Execution engine unavailable');
  const result = await execute({
    directory: ctx.session.location.directory, signal: extensions?.signal ?? ctx.signal, prompt, images, resume, extensions,
    agent: engine === 'opencode' ? ctx.session.agent : undefined,
    model: model && (engine === 'opencode' ? `${model.providerID}/${model.id}` : model.id === '__default__' ? undefined : model.id),
    onText: delta => { events = events.then(() => ctx.emitText(delta)); },
    onImage: (mime, data) => {
      if (/^image\/(png|jpeg|gif|webp)$/i.test(mime) && /^[A-Za-z0-9+/]+=*$/.test(data)) ctx.emitImage(mime, data);
    },
    onTool: (id, name, status, detail) => {
      const now = Date.now();
      const start = started.get(id) ?? now;
      started.set(id, start);
      const state = { status, input: {}, title: name, time: { start, ...(status === 'running' ? {} : { end: now }) },
        ...(status === 'error' ? { error: detail } : { output: detail }) };
      events = events.then(() => ctx.emitTool({ type: 'tool', name, id: `${ctx.prompt.id}:${id}`, state }));
    },
    approve: async (id, description) => {
      const answer = await ctx.ask('permission', { action: engine, resources: [description], metadata: { id, engine } });
      const reply = answer.decision ?? answer.reply ?? answer.response;
      return reply === 'once' || reply === 'always';
    },
  }).finally(async () => { await events; });
  if (!extensions && result.resume) ctx.checkpoint(result.resume);
}

export function skillIDs(message: Readonly<BuiltinMessage>) {
  return message.skills?.flatMap(skill => skill.id || skill.name ? [skill.id || skill.name!] : []) ?? [];
}

export function makeEngineExecutor(fallback?: TurnExecutor, runners: Runners = drivers, returnToOpenCode?: TurnExecutor, plugins?: AgentRegistry): TurnExecutor {
  return async ctx => {
    const engine = modelEngine(ctx.session.model) ?? 'opencode';
    if (engine === 'opencode' && isEngineModel(ctx.session.model)) throw new Error('Execution engine unavailable');
    const text = ctx.prompt.text ?? '';
    const group = delegation(text);
    if (ctx.pluginRevision || ctx.privateOpenCode) {
      if (!plugins || !privateEngines.some(id => id === engine)) throw new Error('Private engine unavailable');
      // The private OpenCode driver verifies the actual model and credentials during launch.
      if (runners === drivers && engine !== 'opencode' && !await privateEngineAvailable(engine)) throw new Error('Private agent requires a verified CLI and independent credentials');
      const { images, transcript } = await context(ctx.history, ctx.dataDir);
      const send = async (extensions: AgentExtensions) => {
        if (group) return delegate(ctx, group, transcript, images, extensions.signal);
        const prompt = ctx.history.length === 1 && !ctx.prompt.files?.length ? text : `Continue the following conversation. Prior messages are context. Respond to the latest user request.\n${transcript}`;
        extensions.signal.throwIfAborted();
        return run(ctx, runners, engine, extensions.context ? `${extensions.context}\n\n${prompt}` : prompt, images, undefined, extensions);
      };
      if (!ctx.pluginRevision) return send({ tools: [], system: '', developer: '', context: '', signal: ctx.signal,
        call: async () => { throw new Error('No tools authorized'); } });
      return plugins.run({
        instanceID: plugins.instanceID, directory: ctx.session.location.directory, sessionID: ctx.session.id,
        messageID: ctx.prompt.id, engine, signal: ctx.signal, skills: skillIDs(ctx.prompt),
        approve: async (id, description, signal) => {
          const answer = await ctx.ask('permission', { action: 'yuri.plugin', resources: [description], metadata: { id, engine } }, signal);
          return (answer.decision ?? answer.reply ?? answer.response) === 'once';
        },
        delegate: ctx.session.parentID ? undefined : async (worker, task, signal) => {
          if (!isEngine(worker) && worker !== 'opencode') throw new Error('Invalid delegate');
          const child = await ctx.delegate(worker, task, [], async () => {}, signal);
          return child.content?.map(part => part.text ?? '').join('') ?? '';
        },
      }, ctx.pluginRevision, send);
    }
    if (!group && engine === 'opencode') {
      if (fallback) return fallback(ctx);
      if (!ctx.managed) {
        throw Object.assign(new Error('No model executor is configured for the built-in runtime'), { type: 'MODEL_EXECUTOR_UNAVAILABLE' });
      }
    }
    const execute = (text: string, images: Awaited<ReturnType<typeof context>>['images'], resume?: string) => {
      if (engine === 'opencode' && returnToOpenCode) {
        const files = images.map(({ mime, data }) => ({ uri: `data:${mime};base64,${data}` }));
        return returnToOpenCode({ ...ctx, resume, prompt: { ...ctx.prompt, text, files } });
      }
      return run(ctx, runners, engine, text, images, resume);
    };
    if (ctx.resume && !group) {
      const current = await context([ctx.prompt], ctx.dataDir);
      try {
        return await execute(ctx.prompt.files?.length ? current.transcript : text, current.images, ctx.resume);
      } catch (error) {
        if (!(error instanceof ResumeUnavailable)) throw error;
        ctx.signal.throwIfAborted();
      }
    }
    const { images, transcript } = await context(ctx.history, ctx.dataDir);
    ctx.signal.throwIfAborted();
    const prompt = ctx.history.length === 1 && !ctx.prompt.files?.length ? text : `Continue the following conversation. Prior messages are context. Respond to the latest user request.\n${transcript}`;
    if (!group) return execute(prompt, images);
    return delegate(ctx, group, transcript, images);
  };
}

async function delegate(ctx: TurnContext, group: NonNullable<ReturnType<typeof delegation>>, transcript: string, images: Awaited<ReturnType<typeof context>>['images'], signal = ctx.signal) {
    if (ctx.session.parentID) throw new Error('Nested delegation is disabled');
    const files = images.map(image => ({ ...image, type: 'file' }));
    const reports = await Promise.all(group.workers.map(async (worker, index) => {
      const start = Date.now();
      let sessionId: string | undefined;
      const update = (status: string, output: string) => ctx.emitTool({
        type: 'tool', id: `${ctx.prompt.id}:task:${index}`, name: 'task', state: {
          status, title: worker, input: { subagent_type: worker, description: group.task },
          metadata: { sessionId, sessionID: sessionId }, time: { start, ...(status === 'running' ? {} : { end: Date.now() }) },
          ...(status === 'error' ? { error: output } : { output }),
        },
      });
      try {
        const reply = await ctx.delegate(worker, `Execute the delegated task.\nContext:\n${transcript}\nTask: ${group.task}`, files, async id => {
          sessionId = id;
          await update('running', '');
        }, signal);
        const result = reply.content?.map(part => part.text ?? '').join('') ?? '';
        await update('completed', result);
        return { worker, ok: true, result };
      } catch (error) {
        ctx.signal.throwIfAborted();
        const result = error instanceof Error ? error.message : 'Worker failed';
        await update('error', result);
        return { worker, ok: false, result };
      }
    }));
    ctx.signal.throwIfAborted();
    await ctx.emitText(reports.map(report => `### ${report.worker}${report.ok ? '' : ' (failed)'}\n${report.result}`).join('\n\n'));
    if (!reports.some(report => report.ok)) throw new Error('All workers failed');
}
