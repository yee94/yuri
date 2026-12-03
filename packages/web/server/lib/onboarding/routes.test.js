import express from 'express';
import request from 'supertest';
import { expect, test, vi } from 'vitest';
import { registerOnboardingRoutes } from './routes.js';

const setup = ({
  context = { type: 'client', clientId: 'device-1' },
  tools = { 'ego-lite': 'installed', cue: 'missing' },
} = {}) => {
  const app = express();
  const resolveAuthContext = vi.fn(async () => context);
  const detectDesktopTools = vi.fn(async () => tools);
  registerOnboardingRoutes(app, {
    uiAuthController: { resolveAuthContext },
    detectDesktopTools,
  });
  return { app, resolveAuthContext, detectDesktopTools };
};

test('rejects unauthenticated requests with 401 and does not run detector', async () => {
  const { app, detectDesktopTools, resolveAuthContext } = setup({ context: null });
  const response = await request(app).get('/api/yuri/onboarding/desktop-tools');

  expect(response.status).toBe(401);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(resolveAuthContext.mock.calls[0][2]).toEqual({ allowUrlToken: false });
  expect(detectDesktopTools).not.toHaveBeenCalled();

  const incompleteClient = setup({ context: { type: 'client' } });
  const incompleteResponse = await request(incompleteClient.app).get('/api/yuri/onboarding/desktop-tools');
  expect(incompleteResponse.status).toBe(401);
  expect(incompleteClient.detectDesktopTools).not.toHaveBeenCalled();
});

test('rejects preview proxy credentials with 403 even with an authenticated session', async () => {
  const { app, detectDesktopTools, resolveAuthContext } = setup({ context: { type: 'session' } });

  const queryResponse = await request(app).get('/api/yuri/onboarding/desktop-tools?yuri_preview_token=preview');
  expect(queryResponse.status).toBe(403);
  expect(queryResponse.headers['cache-control']).toBe('no-store');

  const cookieResponse = await request(app)
    .get('/api/yuri/onboarding/desktop-tools')
    .set('Cookie', 'yuri_preview_token=preview');
  expect(cookieResponse.status).toBe(403);
  expect(cookieResponse.headers['cache-control']).toBe('no-store');

  expect(resolveAuthContext).not.toHaveBeenCalled();
  expect(detectDesktopTools).not.toHaveBeenCalled();
});

test('returns 200 with Cache-Control: no-store and detected tools for authenticated callers', async () => {
  const { app, detectDesktopTools, resolveAuthContext } = setup({
    context: { type: 'client', clientId: 'device-1' },
    tools: { 'ego-lite': 'installed', cue: 'unknown' },
  });

  const response = await request(app).get('/api/yuri/onboarding/desktop-tools');

  expect(response.status).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body).toEqual({
    tools: { 'ego-lite': 'installed', cue: 'unknown' },
  });
  expect(resolveAuthContext.mock.calls[0][2]).toEqual({ allowUrlToken: false });
  expect(detectDesktopTools).toHaveBeenCalledTimes(1);
});

test('returns 500 without leaking internal error details or faking missing when detector throws', async () => {
  const { app, detectDesktopTools } = setup();
  detectDesktopTools.mockRejectedValueOnce(new Error('/Users/secret/private-path failed'));

  const response = await request(app).get('/api/yuri/onboarding/desktop-tools');

  expect(response.status).toBe(500);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body).toEqual({ error: 'Failed to detect desktop tools' });
});
