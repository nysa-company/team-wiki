// Files for the wiki: SSRF-safe download of external URLs, type sniffing, and importing external image/file blocks.
// Nothing here trusts the remote side: https only, public IPs only (DNS resolved here and pinned for the connection),
// size/time/redirect caps, and the content type comes from the bytes.
import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import type { Readable } from 'node:stream';
import type { Actor } from '../server/tools.ts';
import type { Block } from './markdown.ts';
import { tr } from '../i18n.ts';

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_REDIRECTS = 3;
export const DOWNLOAD_TIMEOUT_MS = 15_000;
export const MAX_IMPORTS_PER_CALL = 10;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
export const isImageType = (t: string): boolean => IMAGE_TYPES.has(t);

// ---- IP rules
const v4ToInt = (s: string): number => s.split('.').reduce((a, x) => a * 256 + Number(x), 0);
// [network, prefix length]: everything that is not ordinary public unicast
const BLOCKED_V4: [string, number][] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4], // multicast, reserved + broadcast
];
const inV4 = (n: number, [net, bits]: [string, number]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(v4ToInt(net) / 2 ** (32 - bits));

/** Eight 16-bit groups of an IPv6 address (handles `::` and a trailing dotted IPv4). */
function v6Groups(ip: string): number[] {
  ip = ip.split('%')[0].toLowerCase();
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (dotted) { const n = v4ToInt(dotted[1]); ip = ip.slice(0, -dotted[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`; }
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [], t = tail === undefined ? [] : tail ? tail.split(':') : [];
  const mid = tail === undefined ? [] : Array(8 - h.length - t.length).fill('0');
  return [...h, ...mid, ...t].map((x) => parseInt(x, 16));
}

/** true = a public, routable address we may connect to. Anything unparseable is refused. */
export function isPublicIp(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) { const n = v4ToInt(ip); return !BLOCKED_V4.some((b) => inV4(n, b)); }
  if (fam !== 6) return false;
  const g = v6Groups(ip);
  if (g.length !== 8 || g.some((x) => !Number.isInteger(x))) return false;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return isPublicIp(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`); // ::ffff:a.b.c.d
  if ((g[0] & 0xe000) !== 0x2000) return false; // only global unicast 2000::/3: refuses ::, ::1, fc00::/7 (incl. fd00::/8), fe80::/10, ff00::/8, 64:ff9b::/96, ::/96
  if (g[0] === 0x2001 && (g[1] === 0x0db8 || g[1] === 0)) return false; // documentation, Teredo
  if (g[0] === 0x2002) return false; // 6to4 (embeds an IPv4 we would have to re-check)
  return true;
}

// ---- URL rules
export function checkUrl(raw: string | URL): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error(tr('La URL no es válida.')); }
  if (u.protocol !== 'https:') throw new Error(tr('Solo se permiten URLs https.'));
  if (u.username || u.password) throw new Error(tr('La URL no puede llevar usuario ni contraseña.'));
  if (u.port && u.port !== '443') throw new Error(tr('Solo se permite el puerto 443.'));
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!isIP(host) && (!host.includes('.') || /(^|\.)(localhost|internal|local|railway\.internal)$/.test(host))) throw new Error(tr('No se permiten direcciones internas.'));
  return u;
}

export interface DownloadDeps {
  /** Resolve a hostname to all its IPs (default: system DNS). */
  resolve?: (host: string) => Promise<string[]>;
  /** Default: node:https `request`. */
  request?: typeof httpsRequest;
  timeoutMs?: number;
  maxBytes?: number;
}
export interface Downloaded { bytes: Buffer; type: string; url: string }

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Download a public https URL. See the rules at the top of this file. */
export async function safeDownload(rawUrl: string, deps: DownloadDeps = {}): Promise<Downloaded> {
  const resolve = deps.resolve ?? (async (h) => (await lookup(h, { all: true, verbatim: true })).map((a) => a.address));
  const request = deps.request ?? httpsRequest;
  const max = deps.maxBytes ?? MAX_FILE_BYTES;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), deps.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);
  const aborted = new Promise<never>((_, rej) => ctl.signal.addEventListener('abort', () => rej(new Error(tr('La descarga tardó demasiado (15 s).')))));
  aborted.catch(() => {});

  const hop = async (u: URL): Promise<{ status: number; location?: string; body: Buffer }> => {
    const host = u.hostname.replace(/^\[|\]$/g, '');
    let ips: string[];
    if (isIP(host)) ips = [host];
    else try { ips = await resolve(host); } catch { throw new Error(tr('No se pudo resolver el dominio.')); }
    if (!ips.length || !ips.every(isPublicIp)) throw new Error(tr('El dominio apunta a una dirección no permitida.')); // every IP, so no rebinding mix
    const ip = ips[0]; // connect to this exact IP: the name is not resolved a second time
    return new Promise((res, rej) => {
      const req = request({
        host: ip, port: 443, path: u.pathname + u.search, method: 'GET', ...(isIP(host) ? {} : { servername: host }),
        headers: { host: u.host, 'user-agent': 'team-wiki-mcp', accept: '*/*', 'accept-encoding': 'identity' },
      }, (r: Readable & { statusCode?: number; headers: Record<string, string | string[] | undefined> }) => {
        const status = r.statusCode ?? 0;
        const location = Array.isArray(r.headers.location) ? r.headers.location[0] : r.headers.location;
        if (REDIRECTS.has(status)) { r.resume(); res({ status, location, body: Buffer.alloc(0) }); return; }
        if (status < 200 || status > 299) { r.resume(); rej(new Error(tr('El servidor respondió HTTP {0}.', status))); return; }
        if (Number(r.headers['content-length']) > max) { r.destroy(); rej(new Error(tr('El archivo pasa de 25 MB.'))); return; }
        const chunks: Buffer[] = []; let n = 0;
        r.on('data', (c: Buffer) => { n += c.length; if (n > max) { r.destroy(); rej(new Error(tr('El archivo pasa de 25 MB.'))); } else chunks.push(c); });
        r.on('end', () => res({ status, body: Buffer.concat(chunks) }));
        r.on('error', () => rej(new Error(tr('Se cortó la descarga.'))));
      });
      req.on('error', () => rej(new Error(tr('No se pudo descargar el archivo.'))));
      ctl.signal.addEventListener('abort', () => req.destroy());
      req.end();
    });
  };

  try {
    return await Promise.race([aborted, (async () => {
      let u = checkUrl(rawUrl);
      for (let i = 0; i <= MAX_REDIRECTS; i++) {
        const r = await hop(u);
        if (!REDIRECTS.has(r.status)) return { bytes: r.body, type: sniffType(r.body), url: u.href };
        if (!r.location || i === MAX_REDIRECTS) throw new Error(tr('Demasiadas redirecciones.'));
        u = checkUrl(new URL(r.location, u)); // each hop is re-checked from scratch
      }
      throw new Error(tr('Demasiadas redirecciones.'));
    })()]);
  } finally { clearTimeout(timer); }
}

/** Content type from the first bytes. Anything unknown (SVG, HTML, ...) is octet-stream: the app serves it as a download. */
export function sniffType(b: Buffer): string {
  const s = (from: number, str: string) => b.subarray(from, from + str.length).toString('latin1') === str;
  if (b.length >= 8 && b[0] === 0x89 && s(1, 'PNG\r\n\x1a\n')) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (s(0, 'GIF87a') || s(0, 'GIF89a')) return 'image/gif';
  if (s(0, 'RIFF') && s(8, 'WEBP')) return 'image/webp';
  if (s(4, 'ftyp') && (s(8, 'avif') || s(8, 'avis'))) return 'image/avif';
  if (s(0, '%PDF-')) return 'application/pdf';
  return 'application/octet-stream';
}

/** Last path segment of a URL as a file name (no slashes or control characters). */
export const nameFromUrl = (url: string): string => {
  try { return decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() ?? '').replace(/[\x00-\x1f/\\]/g, '').slice(0, 200) || 'archivo'; } catch { return 'archivo'; }
};

export interface ImportDeps {
  /** Store bytes in the wiki; returns the `file:<id>` url. */
  upload: (bytes: Buffer, type: string, name: string) => Promise<string>;
  download?: (url: string) => Promise<Downloaded>;
  /** Called for each external file that could not be imported (the block keeps its external url). */
  warn?: (msg: string) => void;
  /** External urls already on the page before this edit: left alone (only what the edit adds is imported). */
  keep?: Set<string>;
}

/**
 * Replace external https urls of image/file blocks with `file:<id>` (downloaded and stored in the wiki).
 * Mutates the given blocks in place and returns them. At most 10 distinct downloads per call; the same url is fetched once.
 * Failures never block the write: the block keeps its external url and `warn` is called.
 * Without `deps` it is a no-op (callers that cannot upload).
 */
export async function importExternalFiles(blocks: Block[], _actor: Actor, deps?: ImportDeps): Promise<Block[]> {
  if (!deps) return blocks;
  const hits: Block[] = [];
  const walk = (bs: Block[]) => bs.forEach((b) => {
    const url = (b.props as { url?: unknown } | undefined)?.url;
    if ((b.type === 'image' || b.type === 'file') && typeof url === 'string' && /^https:\/\//i.test(url) && !deps.keep?.has(url)) hits.push(b);
    walk(b.children ?? []);
  });
  walk(blocks);
  const urls = [...new Set(hits.map((b) => (b.props as { url: string }).url))];
  const download = deps.download ?? ((u: string) => safeDownload(u));
  const done = new Map<string, { type: string; fileUrl: string; name: string } | string>(); // string = failure reason
  await Promise.all(urls.map(async (u, i) => {
    if (i >= MAX_IMPORTS_PER_CALL) { done.set(u, tr('se importan máximo {0} archivos externos por escritura', MAX_IMPORTS_PER_CALL)); return; }
    try {
      const d = await download(u);
      const name = nameFromUrl(u);
      done.set(u, { type: d.type, name, fileUrl: await deps.upload(d.bytes, d.type, name) });
    } catch (e) { done.set(u, e instanceof Error ? e.message : tr('error desconocido')); }
  }));
  const warned = new Set<string>();
  for (const b of hits) {
    const p = b.props as { url: string; name?: string };
    const r = done.get(p.url)!;
    if (typeof r === 'string' || (b.type === 'image' && !isImageType(r.type))) {
      if (!warned.has(p.url)) { warned.add(p.url); deps.warn?.(tr('no se pudo importar {0}{1}: {2}', new URL(p.url).host, new URL(p.url).pathname.slice(0, 40), typeof r === 'string' ? r : tr('no es una imagen'))); }
      continue;
    }
    p.url = r.fileUrl;
    if (!p.name) p.name = r.name;
  }
  return blocks;
}
