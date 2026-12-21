import type { Request, RequestHandler } from 'express';

/** Where an old viewer / AFFiNE URL lives in wiki-app. Page ids are identical after the migration; folders became pages. */
export function wikiAppTarget(path: string, search: string, base: string): string {
  let m: RegExpExecArray | null;
  if ((m = /^\/(?:p|f)\/([^/]+)\/?$/.exec(path))) return `${base}/p/${m[1]}`;
  if ((m = /^\/workspace\/[^/]+\/([^/]+)\/?$/.exec(path))) return m[1] === 'all' || m[1] === 'home' ? `${base}/` : `${base}/p/${m[1]}`;
  if (path === '/buscar') return `${base}/buscar${search}`;
  return `${base}/`;
}

/** Permanent redirect. Mounted on /leer (path relative to the mount) or, with `host`, on whole viewer hosts (full path). */
export function redirectHandler(publicUrl: string, onlyHosts?: string[]): RequestHandler {
  return (req: Request, res, next) => {
    if (onlyHosts && !onlyHosts.includes(req.hostname.toLowerCase())) return next();
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    res.redirect(301, wikiAppTarget(req.path, qs, publicUrl));
  };
}
