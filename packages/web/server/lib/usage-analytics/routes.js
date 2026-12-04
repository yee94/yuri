export function registerUsageAnalyticsRoutes(app, { getUsageAnalyticsStore }) {
  app.get('/api/usage/analytics', async (req, res) => {
    try {
      const store = await getUsageAnalyticsStore();
      if (!store) {
        return res.status(503).json({ error: 'Usage analytics store is not available' });
      }

      const range = typeof req.query.range === 'string' ? req.query.range.trim() : '7d';
      const groupBy = typeof req.query.groupBy === 'string' ? req.query.groupBy.trim() : 'provider';
      const provider = typeof req.query.provider === 'string' && req.query.provider.trim() ? req.query.provider.trim() : undefined;
      const model = typeof req.query.model === 'string' && req.query.model.trim() ? req.query.model.trim() : undefined;
      const project = typeof req.query.project === 'string' && req.query.project.trim() ? req.query.project.trim() : undefined;
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const tzRaw = typeof req.query.tzOffsetMinutes === 'string' ? Number(req.query.tzOffsetMinutes) : undefined;
      const tzOffsetMinutes = typeof tzRaw === 'number' && Number.isFinite(tzRaw) ? tzRaw : undefined;

      const data = store.getAnalytics({
        range,
        groupBy,
        provider,
        model,
        project,
        refresh,
        tzOffsetMinutes,
      });

      res.setHeader('Cache-Control', 'no-store');
      return res.json(data);
    } catch (error) {
      console.error('Failed to compute usage analytics:', error);
      return res.status(500).json({ error: 'Failed to compute usage analytics' });
    }
  });
}
