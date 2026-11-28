/**
 * FILE: src/api/HealthServer.js
 * PURPOSE: Express app exposing GET /health with the corridor state snapshot, plus a generic JSON 500 handler.
 * CONNECTS TO: src/state/CorridorStateStore.js (snapshot source), src/index.js (owns listen and shutdown)
 */
import express from 'express';

/**
 * Builds the health Express app. Does not listen; the caller owns the server lifecycle.
 * @param {{ snapshot: () => object }} store Anything exposing a snapshot() method, e.g. CorridorStateStore.
 * @returns {import('express').Express}
 */
export function createHealthApp(store) {
  const app = express();

  app.get('/health', (req, res) => {
    res.json(store.snapshot());
  });

  // Logs only the message: stack traces and request details must not reach clients or logs.
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    console.error('health endpoint error:', err.message);
    res.status(500).json({ error: 'internal error' });
  });

  return app;
}
