import { hasPreviewProxyCredential } from '../opencode/core-routes.js';
import { detectOnboardingDesktopTools } from './desktop-tools.js';

export function registerOnboardingRoutes(app, {
  uiAuthController,
  detectDesktopTools = detectOnboardingDesktopTools,
} = {}) {
  app.get('/api/yuri/onboarding/desktop-tools', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (hasPreviewProxyCredential(req)) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    try {
      const context = await uiAuthController?.resolveAuthContext(req, res, { allowUrlToken: false });
      if (!context || (context.type === 'client' && !context.clientId)) {
        res.status(401).json({ error: 'Authentication required' });
        return;
      }

      const tools = await detectDesktopTools();
      res.status(200).json({ tools });
    } catch {
      res.status(500).json({ error: 'Failed to detect desktop tools' });
    }
  });
}
