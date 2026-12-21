import express from 'express';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { apiErrorHandler, createApiRouter } from './api.ts';
import { createAuth } from './auth/session.ts';
import type { AuthDeps } from './auth/session.ts';
import type { Config } from './config.ts';
import { createStore } from './store.ts';

export interface AppDeps { config: Config; pool: Pool; fetch?: typeof fetch; now?: AuthDeps['now']; verifier?: AuthDeps['verifier'] }

const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'";

export function createApp(deps: AppDeps): express.Express {
  const { config: cfg } = deps;
  const f = deps.fetch ?? fetch;
  const auth = createAuth({ config: cfg, fetch: f, now: deps.now, verifier: deps.verifier });
  const store = createStore(deps.pool);
  const app = express();
  app.disable('x-powered-by');

  app.use((_req, res, next) => {
    res.set({
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Cross-Origin-Opener-Policy': 'same-origin',
      ...(cfg.publicUrl.startsWith('https:') ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
    });
    next();
  });

  app.get('/healthz', async (_req, res) => {
    try {
      await deps.pool.query('select 1');
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false });
    }
  });
  app.use('/auth', auth.router);
  app.use('/api', createApiRouter({ config: cfg, store, auth }), apiErrorHandler);
  app.use('/assets', express.static(join(cfg.webDist, 'assets'), { immutable: true, maxAge: '1y', index: false, fallthrough: false }));

  // web app: every other GET (client-side routing)
  app.use(async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return void res.status(404).type('text').send('No encontrado');
    if (!auth.session(req)) return void res.redirect(302, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
    try {
      res.set('Cache-Control', 'no-store').type('html').send(await readFile(join(cfg.webDist, 'index.html')));
    } catch {
      res.status(503).type('text').send('La app web aún no está compilada');
    }
  });

  app.use(((err, _req, res, next) => {
    if (res.headersSent) return next(err);
    const status = typeof err?.status === 'number' ? err.status : 500;
    if (status >= 500) console.error('error:', err?.message ?? err);
    res.status(status).type('text').send(status === 404 ? 'No encontrado' : 'Error');
  }) as express.ErrorRequestHandler);
  return app;
}
