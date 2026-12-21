import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { checkUrl, importExternalFiles, isPublicIp, safeDownload, sniffType, type DownloadDeps } from '../../src/wikiapp/files.ts';
import type { Block } from '../../src/wikiapp/markdown.ts';

const actor = { email: 'ana@example.test', sub: 's', clientId: 'c' };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
type Reply = { status?: number; headers?: Record<string, string>; body?: Buffer | (() => Readable) };

/** Mocked DNS + sockets: `routes` maps hostname -> reply; nothing touches the network. */
function mock(routes: Record<string, Reply>, dns: Record<string, string[]> = {}): DownloadDeps & { opts: any[]; resolved: string[] } {
  const opts: any[] = [], resolved: string[] = [];
  return {
    opts, resolved,
    resolve: async (h) => { resolved.push(h); if (!dns[h]) throw new Error('nxdomain'); return dns[h]; },
    request: ((o: any, cb: any) => {
      opts.push(o);
      const req: any = new EventEmitter();
      req.end = () => setImmediate(() => {
        const r = routes[o.headers.host] ?? { status: 404 };
        const res: any = typeof r.body === 'function' ? r.body() : Readable.from([r.body ?? Buffer.alloc(0)]);
        res.statusCode = r.status ?? 200; res.headers = r.headers ?? {};
        cb(res);
      });
      req.destroy = () => {};
      return req;
    }) as any,
  };
}
const PUB = ['93.184.216.34'];

test('isPublicIp: private, loopback, link-local, CGNAT, multicast, unspecified and mapped ranges are refused', () => {
  for (const ip of ['127.0.0.1', '127.255.255.254', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.255',
    '0.0.0.0', '0.1.2.3', '224.0.0.1', '239.255.255.255', '255.255.255.255', '240.0.0.1', '192.0.2.1', '198.18.0.1',
    '::', '::1', 'fd00::1', 'fc00::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', '64:ff9b::7f00:1', '2001:db8::1', '2002:7f00:1::1', '2001::1', 'fd12:3456:789a::1', 'not-an-ip'])
    assert.equal(isPublicIp(ip), false, ip);
  for (const ip of ['93.184.216.34', '8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '100.63.255.255', '100.128.0.1', '2606:2800:220:1:248:1893:25c8:1946', '2001:4860:4860::8888', '::ffff:8.8.8.8'])
    assert.equal(isPublicIp(ip), true, ip);
});

test('checkUrl: https only, no credentials, only port 443, no internal names', () => {
  for (const u of ['http://example.com/a.png', 'ftp://example.com/a', 'file:///etc/passwd', 'https://u:p@example.com/a', 'https://example.com:8443/a', 'https://localhost/a',
    'https://foo.localhost/a', 'https://wiki-app.railway.internal/a', 'https://db.internal/a', 'https://intranet/a', 'https://printer.local/a', 'not a url'])
    assert.throws(() => checkUrl(u), Error, u);
  assert.equal(checkUrl('https://example.com/a.png').hostname, 'example.com');
});

test('literal private IPs in the URL are refused before any connection', async () => {
  const m = mock({});
  for (const u of ['https://127.0.0.1/a', 'https://[::1]/a', 'https://169.254.169.254/latest/meta-data', 'https://[::ffff:127.0.0.1]/a', 'https://0.0.0.0/a'])
    await assert.rejects(safeDownload(u, m), /no permitida|internas/, u);
  assert.equal(m.opts.length, 0);
});

test('a name that resolves to ANY private address is refused (no connection made)', async () => {
  const m = mock({}, { 'evil.example': ['93.184.216.34', '10.0.0.5'], 'meta.example': ['169.254.169.254'], 'six.example': ['fd00::1'], 'cg.example': ['100.64.0.9'] });
  for (const h of ['evil.example', 'meta.example', 'six.example', 'cg.example']) await assert.rejects(safeDownload(`https://${h}/a`, m), /no permitida/, h);
  assert.equal(m.opts.length, 0);
  await assert.rejects(safeDownload('https://nx.example/a', mock({})), /resolver/);
});

test('connects to the resolved IP (pinned) with SNI and Host = hostname; type comes from the bytes', async () => {
  const m = mock({ 'img.example': { body: PNG, headers: { 'content-type': 'text/html' } } }, { 'img.example': PUB });
  const r = await safeDownload('https://img.example/x/a.png?v=1', m);
  assert.equal(r.type, 'image/png'); // the header said text/html; the bytes say png
  assert.deepEqual(r.bytes, PNG);
  assert.equal(m.opts.length, 1);
  assert.equal(m.opts[0].host, '93.184.216.34'); assert.equal(m.opts[0].servername, 'img.example'); assert.equal(m.opts[0].headers.host, 'img.example');
  assert.equal(m.opts[0].path, '/x/a.png?v=1'); assert.equal(m.opts[0].headers['accept-encoding'], 'identity');
  assert.equal(m.resolved.length, 1); // resolved once, never again by the socket layer
});

test('redirects: followed up to 3, each hop re-checked (https, public IP)', async () => {
  const dns = { a: PUB, b: PUB, c: PUB, d: PUB, e: PUB, evil: ['10.0.0.1'] }; const h = (n: string) => `${n}.example`;
  const d = Object.fromEntries(Object.entries(dns).map(([k, v]) => [h(k), v]));
  const chain = mock({
    [h('a')]: { status: 302, headers: { location: `https://${h('b')}/` } },
    [h('b')]: { status: 307, headers: { location: `https://${h('c')}/` } },
    [h('c')]: { status: 308, headers: { location: `https://${h('d')}/` } },
    [h('d')]: { body: PNG },
  }, d);
  assert.equal((await safeDownload(`https://${h('a')}/`, chain)).type, 'image/png'); // exactly 3 redirects
  const four = mock({ ...Object.fromEntries(['a', 'b', 'c', 'd'].map((n, i) => [h(n), { status: 302, headers: { location: `https://${h('abcde'[i + 1])}/` } }])), [h('e')]: { body: PNG } }, d);
  await assert.rejects(safeDownload(`https://${h('a')}/`, four), /redirecciones/);
  const toHttp = mock({ [h('a')]: { status: 302, headers: { location: `http://${h('b')}/` } } }, d);
  await assert.rejects(safeDownload(`https://${h('a')}/`, toHttp), /https/);
  const toPrivate = mock({ [h('a')]: { status: 302, headers: { location: 'https://evil.example/' } } }, { ...d, 'evil.example': ['10.0.0.1'] });
  await assert.rejects(safeDownload(`https://${h('a')}/`, toPrivate), /no permitida/);
  const toMeta = mock({ [h('a')]: { status: 302, headers: { location: 'https://169.254.169.254/latest' } } }, d);
  await assert.rejects(safeDownload(`https://${h('a')}/`, toMeta), /no permitida/);
  const noLoc = mock({ [h('a')]: { status: 302 } }, d);
  await assert.rejects(safeDownload(`https://${h('a')}/`, noLoc), /redirecciones/);
});

test('non-2xx is refused', async () => {
  for (const status of [404, 500, 403, 199]) {
    const m = mock({ 'x.example': { status, body: PNG } }, { 'x.example': PUB });
    await assert.rejects(safeDownload('https://x.example/a', m), /HTTP/);
  }
});

test('size cap: content-length and streamed bytes without content-length', async () => {
  const big = mock({ 'x.example': { headers: { 'content-length': String(26 * 1024 * 1024) }, body: PNG } }, { 'x.example': PUB });
  await assert.rejects(safeDownload('https://x.example/a', big), /25 MB/);
  const small = { resolve: async () => PUB, ...mock({ 'x.example': { body: () => Readable.from([Buffer.alloc(600), Buffer.alloc(600)]) } }, { 'x.example': PUB }) };
  await assert.rejects(safeDownload('https://x.example/a', { ...small, maxBytes: 1000 }), /25 MB/); // no content-length: cut while streaming
  assert.equal((await safeDownload('https://x.example/a', { ...small, maxBytes: 1200 })).bytes.length, 1200);
});

test('total timeout (15 s, shortened here) covers a body that never ends', async () => {
  const m = mock({ 'x.example': { body: () => new Readable({ read() {} }) } }, { 'x.example': PUB });
  await assert.rejects(safeDownload('https://x.example/a', { ...m, timeoutMs: 30 }), /tardó demasiado/);
  const slowDns: DownloadDeps = { resolve: () => new Promise(() => {}), timeoutMs: 30 };
  await assert.rejects(safeDownload('https://x.example/a', slowDns), /tardó demasiado/);
});

test('sniffType: magic numbers; SVG, HTML and unknown stay octet-stream', () => {
  const b = (s: string | number[]) => Buffer.from(s as any, typeof s === 'string' ? 'latin1' : undefined);
  assert.equal(sniffType(PNG), 'image/png');
  assert.equal(sniffType(b([0xff, 0xd8, 0xff, 0xe0, 0])), 'image/jpeg');
  assert.equal(sniffType(b('GIF89a....')), 'image/gif');
  assert.equal(sniffType(b('GIF87a....')), 'image/gif');
  assert.equal(sniffType(b('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.equal(sniffType(b('\0\0\0\x1cftypavif....')), 'image/avif');
  assert.equal(sniffType(b('%PDF-1.7\n')), 'application/pdf');
  assert.equal(sniffType(b('<svg xmlns="http://www.w3.org/2000/svg"/>')), 'application/octet-stream');
  assert.equal(sniffType(b('<!doctype html><script>')), 'application/octet-stream');
  assert.equal(sniffType(Buffer.alloc(0)), 'application/octet-stream');
});

const img = (url: string, extra: Record<string, unknown> = {}): Block => ({ type: 'image', props: { url, caption: '' }, children: [], ...extra } as unknown as Block);
const file = (url: string): Block => ({ type: 'file', props: { url, name: '', caption: '' }, children: [] } as unknown as Block);

test('importExternalFiles: rewrites to file:<id>, dedupes the same url, nested blocks, leaves file: and non-image alone', async () => {
  const up: string[] = []; let dl = 0;
  const deps = {
    download: async (u: string) => { dl++; return { bytes: PNG, type: u.includes('doc') ? 'application/pdf' : 'image/png', url: u }; },
    upload: async (_b: Buffer, type: string, name: string) => { up.push(`${type}|${name}`); return `file:id${up.length}`; },
  };
  const blocks = [img('https://cdn.example/a%20b.png'), img('file:existing'), { type: 'paragraph', props: {}, content: [], children: [img('https://cdn.example/a%20b.png')] } as unknown as Block, file('https://cdn.example/doc.pdf')];
  const out = await importExternalFiles(blocks, actor, deps);
  assert.equal(dl, 2); assert.equal(up.length, 2);
  assert.equal((out[0].props as any).url, 'file:id1');
  assert.equal((out[0].props as any).name, 'a b.png');
  assert.equal((out[1].props as any).url, 'file:existing');
  assert.equal((out[2].children![0].props as any).url, 'file:id1');
  assert.equal((out[3].props as any).url, 'file:id2');
  assert.equal(await importExternalFiles(blocks, actor), blocks); // no deps: untouched
});

test('importExternalFiles: max 10 per call, failures and non-images keep the url and warn', async () => {
  const warns: string[] = []; let dl = 0;
  const many = Array.from({ length: 12 }, (_, i) => img(`https://cdn.example/${i}.png`));
  await importExternalFiles(many, actor, { download: async (u) => { dl++; return { bytes: PNG, type: 'image/png', url: u }; }, upload: async () => 'file:x', warn: (m) => warns.push(m) });
  assert.equal(dl, 10);
  assert.equal(many.filter((b) => (b.props as any).url === 'file:x').length, 10);
  assert.equal(warns.length, 2);
  const w2: string[] = [];
  const b2 = [img('https://cdn.example/bad'), img('https://cdn.example/page.html')];
  await importExternalFiles(b2, actor, {
    download: async (u) => { if (u.endsWith('bad')) throw new Error('nope'); return { bytes: Buffer.from('<html>'), type: 'application/octet-stream', url: u }; },
    upload: async () => 'file:z', warn: (m) => w2.push(m),
  });
  assert.equal((b2[0].props as any).url, 'https://cdn.example/bad'); assert.equal((b2[1].props as any).url, 'https://cdn.example/page.html');
  assert.equal(w2.length, 2);
});

test('importExternalFiles leaves urls that were already on the page alone (keep)', async () => {
  const old = { type: 'image', props: { url: 'https://example.com/old.png' }, children: [] } as never;
  const neu = { type: 'image', props: { url: 'https://example.com/new.png' }, children: [] } as never;
  const fetched: string[] = [];
  const png = Buffer.from('89504e470d0a1a0a0000', 'hex');
  await importExternalFiles([old, neu], { email: 'a@example.com', sub: 's', clientId: 'c' }, {
    keep: new Set(['https://example.com/old.png']),
    download: async (u) => { fetched.push(u); return { bytes: png, type: 'image/png', url: u }; },
    upload: async () => 'file:x',
  });
  assert.deepEqual(fetched, ['https://example.com/new.png']);
  assert.equal((old as { props: { url: string } }).props.url, 'https://example.com/old.png');
  assert.equal((neu as { props: { url: string } }).props.url, 'file:x');
});
