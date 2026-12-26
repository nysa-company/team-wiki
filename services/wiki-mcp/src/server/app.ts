import express, { type Request, type RequestHandler } from 'express';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Store } from '../db/store.ts';
import { WikiOAuthProvider, SCOPES } from '../auth/provider.ts';
import type { Fetch } from '../auth/google.ts';
import type { Config } from './config.ts';
import { createMcpServer, failureText, WriteGuard, type WikiBackend } from './tools.ts';
import { redirectHandler } from '../wikiapp/redirect.ts';
import { tr } from '../i18n.ts';

/** Fixed-window per-IP limiter. shortcut: in-memory, single instance; use a shared store if we ever scale out. */
export function rateLimiter(max: number, windowMs: number, now: () => number = Date.now): RequestHandler {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req, res, next) => {
    const t = now();
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.reset < t) hits.delete(k);
    const key = req.ip ?? 'unknown';
    let h = hits.get(key);
    if (!h || h.reset < t) hits.set(key, (h = { n: 0, reset: t + windowMs }));
    if (++h.n > max) {
      res.status(429).json({ error: 'too_many_requests', error_description: tr('Demasiadas solicitudes') });
      return;
    }
    next();
  };
}

export interface AppDeps {
  config: Config;
  store: Store;
  backend: WikiBackend;
  fetch?: Fetch;
  now?: () => number;
}

export function createApp(deps: AppDeps): express.Express {
  const { config, store, backend } = deps;
  const now = deps.now ?? store.now;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Railway: one proxy in front

  app.get('/healthz', (_req, res) => void res.json({ ok: true })); // before the host check: platform probes use their own Host
  app.get('/readyz', (_req, res) => { const ok = backend.ready?.() ?? true; res.status(ok ? 200 : 503).json({ ok }); });

  app.use(hostHeaderValidation(config.allowedHosts));

  const provider = new WikiOAuthProvider({ store, config, fetch: deps.fetch });
  const baseUrl = new URL(config.baseUrl);
  const resourceUrl = new URL(`${config.baseUrl}/mcp`);

  app.use('/register', rateLimiter(20, 3_600_000, now));
  app.use('/token', rateLimiter(60, 900_000, now));
  app.use('/authorize', rateLimiter(100, 900_000, now));
  app.use('/consent', rateLimiter(100, 900_000, now));

  app.use(provider.router());
  app.use(mcpAuthRouter({
    provider,
    issuerUrl: baseUrl,
    baseUrl,
    resourceServerUrl: resourceUrl,
    scopesSupported: [...SCOPES],
    resourceName: config.wikiName.replace(/^w/, 'W'),
    // our own per-IP limiters above replace the SDK's (which need express-rate-limit proxy validation)
    authorizationOptions: { rateLimit: false },
    tokenOptions: { rateLimit: false },
    clientRegistrationOptions: { rateLimit: false },
    revocationOptions: { rateLimit: false },
  }));

  const guard = new WriteGuard(now);
  const auth = requireBearerAuth({
    verifier: provider,
    requiredScopes: ['wiki:read'],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
    expectedResource: resourceUrl,
  });

  // Stateless Streamable HTTP: fresh server + transport per request.
  app.post('/mcp', auth, express.json({ limit: '1mb' }), async (req: Request, res) => {
    const server = createMcpServer({ backend, store, config, guard });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    // every failed call passes here: refused arguments, thrown errors and answered ones
    const send = transport.send.bind(transport);
    transport.send = (m, o) => {
      const r = m as { id?: unknown; error?: { message: string }; result?: { isError?: boolean; content?: { text?: string }[] } };
      const call = [req.body].flat().find((c) => c?.method === 'tools/call' && c.id === r.id);
      const text = call && (r.error?.message ?? (r.result?.isError ? r.result.content?.[0]?.text ?? '' : null));
      const message = typeof text === 'string' ? failureText(text) : null;
      if (message !== null) try { store.logFailure(String(req.auth?.extra?.email ?? ''), String(call.params?.name ?? '').slice(0, 60), message); } catch { /* never lose the answer over the log */ }
      return send(m, o);
    };
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  });
  const notAllowed: RequestHandler = (_req, res) => {
    res.set('Allow', 'POST').status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  };
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);

  if (config.wikiApp) {
    app.use('/leer', redirectHandler(config.wikiApp.publicUrl));
    app.use(redirectHandler(config.wikiApp.publicUrl, config.wikiApp.redirectHosts));
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: express.Response, _next: express.NextFunction) => {
    const status = (err as { status?: number })?.status;
    res.status(status && status < 500 ? status : 500).json({ error: status && status < 500 ? 'invalid_request' : 'server_error' });
  });
  return app;
}
