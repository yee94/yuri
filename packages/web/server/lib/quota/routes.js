import express from 'express';
import { deleteManagedCredential, getManagedCredentialStatus, normalizers, readManagedCredential, writeManagedCredential } from './credentials/providers.js';
import { fetchOpenCodeGoUsage } from './providers/opencode-go.js';
import { fetchOllamaCloudUsage } from './providers/ollama-cloud.js';
import { importCursorCredential, validateCursorCredential } from './providers/cursor.js';
import { fetchMagpieQuotas, refreshMagpieQuota } from './magpie.js';

const validators = {
  'opencode-go': fetchOpenCodeGoUsage,
  'ollama-cloud': fetchOllamaCloudUsage,
  cursor: validateCursorCredential,
};

const getProvider = (req, res) => {
  const providerId = req.params.providerId;
  if (!normalizers[providerId]) {
    res.status(404).json({ code: 'UNSUPPORTED_PROVIDER', error: 'Unsupported credential provider' });
    return null;
  }
  return providerId;
};

const credentialError = (res, error) => res.status(400).json({
  code: 'INVALID_CREDENTIAL',
  error: error instanceof Error ? error.message : 'Credential validation failed',
});

export function registerQuotaRoutes(app, { getQuotaProviders, readSettingsFromDisk = async () => ({}) }) {
  app.get('/api/quota/magpie', async (req, res) => {
    try {
      const settings = await readSettingsFromDisk();
      res.json(await fetchMagpieQuotas({ directory: typeof req.query.directory === 'string' ? req.query.directory : undefined,
        manualURL: settings.magpieUsageUrl || '', refresh: req.query.refresh === '1' }));
    } catch {
      res.status(502).json({ error: 'Unable to discover Magpie quota sources' });
    }
  });
  app.post('/api/quota/magpie/refresh', express.json({ limit: '16kb' }), async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const directory = typeof body.directory === 'string'
        ? body.directory
        : (typeof req.query.directory === 'string' ? req.query.directory : undefined);
      const sourceId = typeof body.sourceId === 'string' ? body.sourceId.trim() : '';
      const provider = typeof body.provider === 'string' ? body.provider.trim() : '';
      const user = typeof body.user === 'string' ? body.user : '';
      if (!sourceId || !provider) {
        return res.status(400).json({ code: 'INVALID_MAGPIE_REFRESH', error: 'Magpie sourceId and provider are required' });
      }
      const settings = await readSettingsFromDisk();
      res.json(await refreshMagpieQuota({
        directory,
        manualURL: settings.magpieUsageUrl || '',
        sourceId,
        provider,
        user,
      }));
    } catch (error) {
      const status = typeof error?.status === 'number' ? error.status : 502;
      const code = typeof error?.code === 'string' ? error.code : 'MAGPIE_REFRESH_FAILED';
      const message = error instanceof Error && /^(Magpie |Invalid Magpie |The endpoint|This Magpie )/.test(error.message)
        ? error.message
        : 'Unable to refresh Magpie quota';
      res.status(status).json({
        code,
        error: message,
        ...(error?.clearPrevious ? { clearPrevious: true } : {}),
      });
    }
  });
  app.get('/api/quota/providers', async (_req, res) => {
    try {
      const { listConfiguredQuotaProviders } = await getQuotaProviders();
      res.json({ providers: await listConfiguredQuotaProviders() });
    } catch (error) {
      console.error('Failed to list quota providers:', error);
      res.status(500).json({ error: error.message || 'Failed to list quota providers' });
    }
  });

  app.get('/api/quota/credentials/:providerId', (req, res) => {
    const providerId = getProvider(req, res);
    if (providerId) res.json(getManagedCredentialStatus(providerId));
  });

  app.put('/api/quota/credentials/:providerId', express.json({ limit: '16kb' }), async (req, res) => {
    const providerId = getProvider(req, res);
    if (!providerId) return;
    const credential = normalizers[providerId](req.body);
    if (!credential) return credentialError(res, new Error('Invalid credential'));
    try {
      await validators[providerId](credential);
      res.json(writeManagedCredential(providerId, credential));
    } catch (error) {
      credentialError(res, error);
    }
  });

  app.post('/api/quota/credentials/:providerId/validate', async (req, res) => {
    const providerId = getProvider(req, res);
    if (!providerId) return;
    const credential = readManagedCredential(providerId);
    if (!credential) return res.status(404).json({ code: 'NOT_CONFIGURED', error: 'Not configured' });
    try {
      await validators[providerId](credential);
      res.json({ valid: true });
    } catch (error) {
      credentialError(res, error);
    }
  });

  app.post('/api/quota/credentials/:providerId/import', async (req, res) => {
    const providerId = getProvider(req, res);
    if (!providerId) return;
    if (providerId !== 'cursor') return res.status(404).json({ code: 'IMPORT_UNAVAILABLE', error: 'Import unavailable' });
    try {
      res.json(await importCursorCredential());
    } catch (error) {
      credentialError(res, error);
    }
  });

  app.delete('/api/quota/credentials/:providerId', (req, res) => {
    const providerId = getProvider(req, res);
    if (!providerId) return;
    deleteManagedCredential(providerId);
    res.json({ configured: false });
  });

  app.get('/api/quota/:providerId', async (req, res) => {
    try {
      const { providerId } = req.params;
      if (!providerId) return res.status(400).json({ error: 'Provider ID is required' });
      const { fetchQuotaForProvider } = await getQuotaProviders();
      res.json(await fetchQuotaForProvider(providerId));
    } catch (error) {
      console.error('Failed to fetch quota:', error);
      res.status(500).json({ error: error.message || 'Failed to fetch quota' });
    }
  });
}
