import fs from 'node:fs/promises';
import path from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { OpenCode } from '@opencode/client';
import { projectProviderCatalog } from './provider-catalog.js';
import { isBlockedProviderId } from './blocked-providers.js';
import { getGlobalConfigDirectory, writeConfigText } from './config-files.js';

// Compose official v2 provider.list + model.list (+ optional default) into the
// catalog shape consumed by projectProviderCatalog. Missing arrays are failure.
const composeV2ProviderCatalogSource = (providers, models, defaultModel) => {
  if (!Array.isArray(providers) || !Array.isArray(models)) return null;

  const modelsByProvider = new Map();
  for (const model of models) {
    if (!model || typeof model !== 'object') continue;
    const providerID = typeof model.providerID === 'string' ? model.providerID : '';
    // ModelInfo.id is the external model id used in generate/session refs.
    // ModelInfo.modelID is a separate internal field and must not be preferred.
    const modelID = typeof model.id === 'string' && model.id
      ? model.id
      : (typeof model.modelID === 'string' ? model.modelID : '');
    if (!providerID || !modelID || isBlockedProviderId(providerID)) continue;
    if (!modelsByProvider.has(providerID)) modelsByProvider.set(providerID, Object.create(null));
    const entry = { id: modelID };
    if (typeof model.name === 'string' && model.name) entry.name = model.name;
    if (typeof model.family === 'string' && model.family) entry.family = model.family;
    if (model.limit && typeof model.limit === 'object') entry.limit = model.limit;
    if (model.capabilities) entry.capabilities = model.capabilities;
    // v2 cost is a tier array; v2 variants are `{ id }[]`. Projection owns the safe shape.
    if (model.cost && typeof model.cost === 'object') entry.cost = model.cost;
    if (model.variants && typeof model.variants === 'object') entry.variants = model.variants;
    if (typeof model.time?.released === 'number' && Number.isFinite(model.time.released)) {
      entry.release_date = new Date(model.time.released).toISOString().slice(0, 10);
    }
    modelsByProvider.get(providerID)[modelID] = entry;
  }

  const list = [];
  for (const provider of providers) {
    if (!provider || typeof provider.id !== 'string' || !provider.id || isBlockedProviderId(provider.id)) continue;
    list.push({
      id: provider.id,
      name: typeof provider.name === 'string' && provider.name ? provider.name : provider.id,
      models: modelsByProvider.get(provider.id) || Object.create(null),
    });
  }

  const defaults = Object.create(null);
  const defaultModelID = typeof defaultModel?.id === 'string' && defaultModel.id
    ? defaultModel.id
    : (typeof defaultModel?.modelID === 'string' ? defaultModel.modelID : '');
  if (defaultModel && typeof defaultModel.providerID === 'string' && !isBlockedProviderId(defaultModel.providerID) && defaultModelID) {
    defaults[defaultModel.providerID] = defaultModelID;
  }
  return { providers: list, default: defaults };
};

const createOpenCodeClient = ({ baseUrl, headers, fetch: fetchImpl }) =>
  OpenCode.make({ baseUrl, headers, fetch: fetchImpl });

// OpenCode model.list gives up after 5s with this error while location plugins
// are still booting. A relay connect can activate many locations at once, so
// the active project's catalog request must wait instead of caching the miss.
const PLUGIN_ACTIVATION_PENDING = 'did not finish activating';
const PLUGIN_ACTIVATION_RETRY_DELAYS_MS = [1000, 2000, 4000];

const defaultActivationWait = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

const activationErrorText = (error) => {
  const parts = [];
  const visit = (value, depth) => {
    if (depth > 4 || value == null) return;
    if (typeof value === 'string') {
      parts.push(value);
      return;
    }
    if (typeof value !== 'object') return;
    if (typeof value.message === 'string') parts.push(value.message);
    if (typeof value.reason === 'string') parts.push(value.reason);
    visit(value.cause, depth + 1);
    visit(value.error, depth + 1);
  };
  visit(error, 0);
  return parts.join(' ');
};

const isPluginActivationPendingError = (error) =>
  activationErrorText(error).includes(PLUGIN_ACTIVATION_PENDING);

const isMissingDirectoryError = (error) =>
  error === 'Directory not found' || error === 'Directory parameter or active project is required';

const isLocationNotFoundError = (error) => {
  const visit = (value, depth) => {
    if (depth > 4 || !value || typeof value !== 'object') return false;
    if (value._tag === 'LocationNotFoundError') return true;
    return visit(value.cause, depth + 1) || visit(value.error, depth + 1) || visit(value.data, depth + 1);
  };
  return visit(error, 0) || activationErrorText(error).includes('LocationNotFoundError');
};

const loadProviderCatalogUpstream = async (client, location, wait) => {
  const request = location ? { location } : undefined;
  const delays = PLUGIN_ACTIVATION_RETRY_DELAYS_MS;
  let lastError;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      const [providersResult, modelsResult, defaultResult] = await Promise.all([
        client.provider.list(request),
        client.model.list(request),
        client.model.default(request).catch(() => undefined),
      ]);
      return { providersResult, modelsResult, defaultResult };
    } catch (error) {
      lastError = error;
      if (location && isLocationNotFoundError(error)) {
        return loadProviderCatalogUpstream(client, undefined, wait);
      }
      if (!isPluginActivationPendingError(error) || attempt === delays.length) throw error;
      await wait(delays[attempt]);
    }
  }
  throw lastError;
};

const MAX_GLOBAL_CONFIG_SIZE = 2 * 1024 * 1024;
const GLOBAL_CONFIG_FILES = {
  opencode: ['opencode.jsonc', 'opencode.json'],
};

const truncateDescription = (value, maximum = 160) => {
  const normalized = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
  const codePoints = Array.from(normalized);
  return codePoints.length > maximum ? `${codePoints.slice(0, maximum).join('')}…` : normalized;
};

const isSafeCommandCatalogName = (value) => typeof value === 'string'
  && value.length > 0
  && !/[\]\r\n]/u.test(value);

const isSafeCommandCatalogReference = (value) => typeof value === 'string'
  && value.length <= 8_192
  && !/[\]\r\n]/u.test(value);

function resolveGlobalConfigPath(target, configDirectory) {
  const fileNames = GLOBAL_CONFIG_FILES[target];
  if (!fileNames) {
    return null;
  }
  if (target === 'opencode' && process.env.OPENCODE_CONFIG) {
    const filePath = path.resolve(process.env.OPENCODE_CONFIG);
    return { target, fileNames: [path.basename(filePath)], fileName: path.basename(filePath), filePath };
  }
  return {
    target,
    fileNames,
    fileName: fileNames[0],
    filePath: path.join(configDirectory, fileNames[0]),
  };
}

async function findGlobalConfigPath(target, configDirectory) {
  const configPath = resolveGlobalConfigPath(target, configDirectory);
  if (!configPath) {
    return null;
  }

  for (const fileName of configPath.fileNames) {
    const filePath = path.join(path.dirname(configPath.filePath), fileName);
    try {
      if ((await fs.stat(filePath)).isFile()) {
        return { ...configPath, fileName, filePath };
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  return target === 'opencode' ? configPath : null;
}

function validateGlobalConfigContent(content) {
  if (typeof content !== 'string') {
    return 'Configuration content must be a string';
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_GLOBAL_CONFIG_SIZE) {
    return `Configuration content exceeds ${MAX_GLOBAL_CONFIG_SIZE} bytes`;
  }

  const errors = [];
  const parsed = parseJsonc(content, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0 || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return 'Invalid JSONC configuration';
  }
  return null;
}

export const registerConfigEntityRoutes = (app, dependencies) => {
  const {
    resolveProjectDirectory,
    resolveOptionalProjectDirectory,
    waitForOpenCodeReady,
    getAgentSources,
    getAgentConfig,
    listDisabledAgentOverrides,
    createAgent,
    updateAgent,
    deleteAgent,
    getCommandSources,
    buildOpenCodeUrl,
    getOpenCodeAuthHeaders,
    getOpenCodePort,
    createCommand,
    updateCommand,
    deleteCommand,
    listMcpConfigs,
    getMcpConfig,
    createMcpConfig,
    updateMcpConfig,
    deleteMcpConfig,
    configDirectory = getGlobalConfigDirectory(),
    waitForPluginActivation = defaultActivationWait,
  } = dependencies;

  app.get('/api/config/catalog/providers', async (req, res) => {
    try {
      const { directory, error } = await resolveProjectDirectory(req);
      if (!directory && !isMissingDirectoryError(error)) {
        return res.status(400).json({ error });
      }
      // Gate on managed-OpenCode readiness like the generic proxy: without this
      // the SDK hits an upstream that is still starting (or a stale orphan from
      // a nodemon restart) and gets HTML/401 back, surfacing as a spurious 502.
      if (typeof waitForOpenCodeReady === 'function') {
        await waitForOpenCodeReady(20_000, 200);
      }
      const client = createOpenCodeClient({
        baseUrl: buildOpenCodeUrl('/', '').replace(/\/$/, ''),
        headers: getOpenCodeAuthHeaders(),
        // Forward the full init: the SDK carries Authorization in init.headers.
        // Dropping init (the old `(request) => fetch(request, { signal })` shape)
        // silently stripped auth and produced spurious upstream 401s.
        fetch: (request, init) => fetch(request, { ...init, signal: AbortSignal.timeout(8_000) }),
      });
      // A deleted worktree still has an openable session and live global models;
      // degrade missing-directory reads to OpenCode's global catalog instead of 400.
      const location = directory ? { directory } : undefined;
      const { providersResult, modelsResult, defaultResult } = await loadProviderCatalogUpstream(
        client,
        location,
        waitForPluginActivation,
      );
      const source = composeV2ProviderCatalogSource(
        providersResult?.data,
        modelsResult?.data,
        defaultResult?.data,
      );
      if (!source) {
        console.error('Provider catalog upstream response failed');
        return res.status(502).json({ error: 'Provider catalog is unavailable' });
      }
      const catalog = projectProviderCatalog(source);
      if (!catalog.ok) {
        console.error('Provider catalog upstream response is malformed');
        return res.status(502).json({ error: 'Provider catalog is unavailable' });
      }
      return res.json(catalog.value);
    } catch (catalogError) {
      console.error('Provider catalog request failed', catalogError?.reason ? `(${catalogError.reason})` : catalogError?.message ?? catalogError);
      return res.status(502).json({ error: 'Provider catalog is unavailable' });
    }
  });

  app.get('/api/config/global', async (_req, res) => {
    try {
      const targets = (await Promise.all(Object.keys(GLOBAL_CONFIG_FILES).map(async (target) => (
        findGlobalConfigPath(target, configDirectory)
      )))).filter(Boolean).map(({ target, fileName }) => ({ target, fileName }));
      return res.json({ targets });
    } catch (error) {
      console.error('Failed to discover global configuration files:', error);
      return res.status(500).json({ error: 'Failed to discover global configuration files' });
    }
  });

  app.get('/api/config/global/:target', async (req, res) => {
    const target = await findGlobalConfigPath(req.params.target, configDirectory);
    if (!target) {
      return res.status(404).json({ error: 'Global configuration file does not exist' });
    }

    try {
      const content = await fs.readFile(target.filePath, 'utf8');
      return res.json({ target: req.params.target, fileName: target.fileName, content });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        if (req.params.target === 'opencode') {
          return res.json({ target: 'opencode', fileName: target.fileName,
            content: '{\n  "$schema": "https://opencode.ai/config.json"\n}\n' });
        }
        return res.status(404).json({ error: `${target.fileName} does not exist` });
      }
      console.error('Failed to read global configuration:', error);
      return res.status(500).json({ error: 'Failed to read global configuration' });
    }
  });

  app.put('/api/config/global/:target', async (req, res) => {
    const configuredTarget = resolveGlobalConfigPath(req.params.target, configDirectory);
    if (!configuredTarget) {
      return res.status(404).json({ error: 'Unknown global configuration target' });
    }

    const target = await findGlobalConfigPath(req.params.target, configDirectory) || configuredTarget;

    const content = req.body?.content;
    const validationError = validateGlobalConfigContent(content);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    try {
      writeConfigText(content, target.filePath);
      return res.json({
        target: req.params.target,
        fileName: target.fileName,
        content,
        requiresManualRestart: false,
        application: 'watch',
      });
    } catch (error) {
      console.error('Failed to write global configuration:', error);
      return res.status(500).json({ error: 'Failed to write global configuration' });
    }
  });

  // A receipt confirms persistence, not runtime activation. V2 watches local
  // configuration; domain events confirm changes without rebuilding locations.
  const configSaved = () => ({ success: true, requiresReload: false, application: 'watch' });

  const readMutationBody = (req) => (
    req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
  );

  const completeMcpMutation = async (res, action, name, applyChange) => {
    applyChange();

    return res.json({ ...configSaved(), message: `MCP server "${name}" ${action}d.` });
  };

  app.post('/api/config/agents/metadata', async (req, res) => {
    try {
      const { directory, error } = await resolveProjectDirectory(req);
      if (!directory) {
        return res.status(400).json({ error });
      }
      if (!Array.isArray(req.body?.names)) {
        return res.status(400).json({ error: 'names must be an array' });
      }

      const names = [...new Set(req.body.names
        .filter((name) => typeof name === 'string')
        .map((name) => name.trim())
        .filter(Boolean))]
        .slice(0, 500);
      const agents = {};
      for (const agentName of names) {
        const sources = getAgentSources(agentName, directory);
        const scope = sources.md.exists
          ? sources.md.scope
          : (sources.json.exists ? sources.json.scope : null);
        agents[agentName] = {
          scope,
          isBuiltIn: !sources.md.exists && !sources.json.exists,
          sources,
        };
      }
      const disabled = typeof listDisabledAgentOverrides === 'function'
        ? listDisabledAgentOverrides(directory)
        : [];
      return res.json(disabled.length > 0 ? { agents, disabled } : { agents });
    } catch (error) {
      console.error('Failed to get agent metadata batch:', error);
      return res.status(500).json({ error: 'Failed to get agent configuration metadata' });
    }
  });

  app.get('/api/config/agents/:name', async (req, res) => {
    try {
      const agentName = req.params.name;
      const { directory, error } = await resolveProjectDirectory(req);
      if (!directory) {
        return res.status(400).json({ error });
      }
      const sources = getAgentSources(agentName, directory);

      const scope = sources.md.exists
        ? sources.md.scope
        : (sources.json.exists ? sources.json.scope : null);

      res.json({
        name: agentName,
        sources: sources,
        scope,
        isBuiltIn: !sources.md.exists && !sources.json.exists
      });
    } catch (error) {
      console.error('Failed to get agent sources:', error);
      res.status(500).json({ error: 'Failed to get agent configuration metadata' });
    }
  });

  app.get('/api/config/agents/:name/config', async (req, res) => {
    try {
      const agentName = req.params.name;
      const { directory, error } = await resolveProjectDirectory(req);
      if (!directory) {
        return res.status(400).json({ error });
      }

      const configInfo = getAgentConfig(agentName, directory);
      res.json(configInfo);
    } catch (error) {
      console.error('Failed to get agent config:', error);
      res.status(500).json({ error: 'Failed to get agent configuration' });
    }
  });

  app.post('/api/config/agents/:name', async (req, res) => {
    try {
      const agentName = req.params.name;
      const { scope, ...config } = readMutationBody(req);
      const { directory, error } = await resolveProjectDirectory(req);
      if (!directory) {
        return res.status(400).json({ error });
      }

      console.log('[Server] Creating agent');

      createAgent(agentName, config, directory, scope);
      res.json(configSaved());
    } catch (error) {
      if (error?.code === 'drop-confirmation') {
        return res.status(409).json({ code: 'drop-confirmation', dropped: error.dropped, error: error.message });
      }
      console.error('Failed to create agent');
      res.status(500).json({ error: error.message || 'Failed to create agent' });
    }
  });

  app.patch('/api/config/agents/:name', async (req, res) => {
    try {
      const agentName = req.params.name;
      const updates = req.body;
      const { directory, error } = await resolveProjectDirectory(req);
      if (!directory) {
        return res.status(400).json({ error });
      }

      console.log('[Server] Updating agent');

      updateAgent(agentName, updates, directory);

      console.log('[Server] Agent updated successfully');

      res.json(configSaved());
    } catch (error) {
      if (error?.code === 'drop-confirmation') {
        return res.status(409).json({ code: 'drop-confirmation', dropped: error.dropped, error: error.message });
      }
      console.error('[Server] Failed to update agent');
      res.status(500).json({ error: error.message || 'Failed to update agent' });
    }
  });

  app.delete('/api/config/agents/:name', async (req, res) => {
    try {
      const agentName = req.params.name;
      const { directory, error } = await resolveProjectDirectory(req);
      if (!directory) {
        return res.status(400).json({ error });
      }

      const scope = req.body?.scope;
      deleteAgent(agentName, directory, scope);
      res.json(configSaved());
    } catch (error) {
      console.error('Failed to delete agent');
      res.status(500).json({ error: error.message || 'Failed to delete agent' });
    }
  });

  app.get('/api/config/mcp', async (req, res) => {
    try {
      const { directory, error } = await resolveOptionalProjectDirectory(req);
      if (error && error !== 'Directory not found') {
        return res.status(400).json({ error });
      }
      const configs = listMcpConfigs(directory);
      res.json(configs);
    } catch (error) {
      console.error('[API:GET /api/config/mcp] Failed:', error);
      res.status(500).json({ error: error.message || 'Failed to list MCP configs' });
    }
  });

  app.get('/api/config/mcp/:name', async (req, res) => {
    try {
      const name = req.params.name;
      const { directory, error } = await resolveOptionalProjectDirectory(req);
      if (error) {
        return res.status(400).json({ error });
      }
      const config = getMcpConfig(name, directory);
      if (!config) {
        return res.status(404).json({ error: `MCP server "${name}" not found` });
      }
      res.json(config);
    } catch (error) {
      console.error('[API:GET /api/config/mcp/:name] Failed:', error);
      res.status(500).json({ error: error.message || 'Failed to get MCP config' });
    }
  });

  app.post('/api/config/mcp/:name', async (req, res) => {
    try {
      const name = req.params.name;
      const { scope, ...config } = req.body || {};
      const { directory, error } = await resolveOptionalProjectDirectory(req);
      if (error) {
        return res.status(400).json({ error });
      }
      console.log(`[API:POST /api/config/mcp] Creating MCP server: ${name}`);

      await completeMcpMutation(res, 'create', name, () => {
        createMcpConfig(name, config, directory, scope);
      });
    } catch (error) {
      console.error('[API:POST /api/config/mcp/:name] Failed:', error);
      res.status(500).json({ error: error.message || 'Failed to create MCP server' });
    }
  });

  app.patch('/api/config/mcp/:name', async (req, res) => {
    try {
      const name = req.params.name;
      const updates = req.body;
      const { directory, error } = await resolveOptionalProjectDirectory(req);
      if (error) {
        return res.status(400).json({ error });
      }
      console.log(`[API:PATCH /api/config/mcp] Updating MCP server: ${name}`);

      await completeMcpMutation(res, 'update', name, () => {
        updateMcpConfig(name, updates, directory);
      });
    } catch (error) {
      console.error('[API:PATCH /api/config/mcp/:name] Failed:', error);
      if (error?.message === `MCP server "${req.params.name}" not found`) {
        return res.status(404).json({ error: error.message });
      }
      res.status(500).json({ error: error.message || 'Failed to update MCP server' });
    }
  });

  app.delete('/api/config/mcp/:name', async (req, res) => {
    try {
      const name = req.params.name;
      const { directory, error } = await resolveOptionalProjectDirectory(req);
      if (error) {
        return res.status(400).json({ error });
      }
      console.log(`[API:DELETE /api/config/mcp] Deleting MCP server: ${name}`);

      await completeMcpMutation(res, 'delete', name, () => {
        deleteMcpConfig(name, directory);
      });
    } catch (error) {
      console.error('[API:DELETE /api/config/mcp/:name] Failed:', error);
      res.status(500).json({ error: error.message || 'Failed to delete MCP server' });
    }
  });

  app.post('/api/config/commands/metadata', async (req, res) => {
    try {
      const { directory, error } = await resolveProjectDirectory(req);
      const allowGlobalFallback = req.body?.catalog === true && !directory && isMissingDirectoryError(error);
      if (!directory && !allowGlobalFallback) {
        return res.status(400).json({ error });
      }
      if (req.body?.catalog === true) {
        if (!getOpenCodePort()) {
          return res.json({ commands: [] });
        }
        const client = createOpenCodeClient({
          baseUrl: buildOpenCodeUrl('/', '').replace(/\/$/, ''),
          headers: getOpenCodeAuthHeaders(),
          fetch: (request, init) => fetch(request, {
            ...init,
            signal: init?.signal
              ? AbortSignal.any([init.signal, AbortSignal.timeout(8_000)])
              : AbortSignal.timeout(8_000),
          }),
        });
        let response;
        try {
          response = await client.command.list(directory ? { location: { directory } } : undefined);
        } catch (commandError) {
          if (directory && isLocationNotFoundError(commandError)) {
            response = await client.command.list(undefined);
          } else {
            throw commandError;
          }
        }
        if (!Array.isArray(response?.data)) {
          console.error('Command catalog upstream response failed');
          return res.status(502).json({ error: 'Command catalog is unavailable' });
        }
        const commands = response.data;
        return res.json({
          commands: commands
            .filter((command) => command?.source !== 'skill')
            .map((command) => {
              const rawName = command?.name;
              if (!isSafeCommandCatalogName(rawName)) return null;
              const name = rawName.trim();
              if (!isSafeCommandCatalogName(name)) return null;
              const sources = getCommandSources(name, directory);
              const scope = sources.md.exists
                ? sources.md.scope
                : (sources.json.exists ? sources.json.scope : null);
              return {
                name,
                description: truncateDescription(command.description),
                agent: typeof command.agent === 'string' ? command.agent : null,
                model: typeof command.model === 'string' ? command.model : null,
                source: typeof command.source === 'string' ? command.source : null,
                scope,
                isBuiltIn: !sources.md.exists && !sources.json.exists,
                reference: sources.md.exists && isSafeCommandCatalogReference(sources.md.path) ? sources.md.path : name,
              };
            })
            .filter(Boolean),
        });
      }
      if (!Array.isArray(req.body?.names)) {
        return res.status(400).json({ error: 'names must be an array' });
      }

      const names = [...new Set(req.body.names
        .filter((name) => typeof name === 'string')
        .map((name) => name.trim())
        .filter(Boolean))]
        .slice(0, 500);
      const commands = {};
      for (const commandName of names) {
        const sources = getCommandSources(commandName, directory);
        const scope = sources.md.exists
          ? sources.md.scope
          : (sources.json.exists ? sources.json.scope : null);
        commands[commandName] = {
          scope,
          isBuiltIn: !sources.md.exists && !sources.json.exists,
        };
      }
      return res.json({ commands });
    } catch (error) {
      console.error('Failed to get command metadata batch:', error);
      return res.status(500).json({ error: 'Failed to get command configuration metadata' });
    }
  });

  app.get('/api/config/commands/:name', async (req, res) => {
    try {
      const commandName = req.params.name;
      const { directory, error } = await resolveProjectDirectory(req);
      if (!directory) {
        return res.status(400).json({ error });
      }
      const sources = getCommandSources(commandName, directory);

      const scope = sources.md.exists
        ? sources.md.scope
        : (sources.json.exists ? sources.json.scope : null);

      res.json({
        name: commandName,
        sources: sources,
        scope,
        isBuiltIn: !sources.md.exists && !sources.json.exists
      });
    } catch (error) {
      console.error('Failed to get command sources:', error);
      res.status(500).json({ error: 'Failed to get command configuration metadata' });
    }
  });

  app.post('/api/config/commands/:name', async (req, res) => {
    try {
      const commandName = req.params.name;
      const { scope, ...config } = readMutationBody(req);
      const { directory, error } = await resolveProjectDirectory(req);
      if (!directory) {
        return res.status(400).json({ error });
      }

      console.log('[Server] Creating command');

      createCommand(commandName, config, directory, scope);
      res.json(configSaved());
    } catch (error) {
      console.error('Failed to create command');
      res.status(500).json({ error: error.message || 'Failed to create command' });
    }
  });

  app.patch('/api/config/commands/:name', async (req, res) => {
    try {
      const commandName = req.params.name;
      const updates = req.body;
      const { directory, error } = await resolveProjectDirectory(req);
      if (!directory) {
        return res.status(400).json({ error });
      }

      console.log('[Server] Updating command');

      updateCommand(commandName, updates, directory);

      console.log('[Server] Command updated successfully');

      res.json(configSaved());
    } catch (error) {
      console.error('[Server] Failed to update command');
      res.status(500).json({ error: error.message || 'Failed to update command' });
    }
  });

  app.delete('/api/config/commands/:name', async (req, res) => {
    try {
      const commandName = req.params.name;
      const { directory, error } = await resolveProjectDirectory(req);
      if (!directory) {
        return res.status(400).json({ error });
      }

      deleteCommand(commandName, directory);
      res.json(configSaved());
    } catch (error) {
      console.error('Failed to delete command');
      res.status(500).json({ error: error.message || 'Failed to delete command' });
    }
  });

};
