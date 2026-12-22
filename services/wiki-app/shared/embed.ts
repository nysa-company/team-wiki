/** Services that can be shown in a frame (Figma passes through www.figma.com before showing a file). The frame's address is always built here from the pasted link, never taken from the page's content. */
export const EMBED_HOSTS = ['www.youtube-nocookie.com', 'player.vimeo.com', 'www.loom.com', 'embed.figma.com', 'www.figma.com', 'docs.google.com', 'drive.google.com'] as const;

export interface Embed { src: string; name: string; video: boolean }
/** null = not a service we can show (the block falls back to a link). */
export function embedOf(link: string): Embed | null {
  let u: URL;
  try { u = new URL(link.trim()); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.replace(/^(www|m)\./, ''), p = u.pathname;
  const m = (re: RegExp) => re.exec(p);
  const out = (name: string, src: string, video = false): Embed => ({ name, src, video });
  if (host === 'youtu.be' || host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const id = host === 'youtu.be' ? m(/^\/([\w-]{11})\/?$/)?.[1] : p === '/watch' ? /^[\w-]{11}$/.exec(u.searchParams.get('v') ?? '')?.[0] : m(/^\/(?:embed|shorts|live)\/([\w-]{11})\/?$/)?.[1];
    const start = /^(\d+)s?$/.exec(u.searchParams.get('t') ?? '')?.[1];
    return id ? out('YouTube', `https://www.youtube-nocookie.com/embed/${id}${start ? `?start=${start}` : ''}`, true) : null;
  }
  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    const v = m(/^\/(?:video\/)?(\d+)(?:\/(\w+))?\/?$/), h = v?.[2] ?? /^\w+$/.exec(u.searchParams.get('h') ?? '')?.[0];
    return v ? out('Vimeo', `https://player.vimeo.com/video/${v[1]}${h ? `?h=${h}` : ''}`, true) : null;
  }
  if (host === 'loom.com') { const id = m(/^\/(?:share|embed)\/(\w+)\/?$/)?.[1]; return id ? out('Loom', `https://www.loom.com/embed/${id}`, true) : null; }
  if (host === 'figma.com' || host === 'embed.figma.com') {
    const f = m(/^\/(file|design|proto|board|slides|deck)\/(\w+)/); if (!f) return null;
    const node = /^[\w:;,-]+$/.exec(u.searchParams.get('node-id') ?? '')?.[0];
    return out('Figma', `https://embed.figma.com/${f[1] === 'file' ? 'design' : f[1]}/${f[2]}?${node ? `node-id=${encodeURIComponent(node)}&` : ''}embed-host=share`);
  }
  if (host === 'docs.google.com') {
    const pub = m(/^\/(document|spreadsheets|presentation)\/d\/e\/([\w-]+)\/pub/); // "publish to the web" links
    if (pub) return out('Google', pub[1] === 'presentation' ? `https://docs.google.com/presentation/d/e/${pub[2]}/embed` : `https://docs.google.com/${pub[1]}/d/e/${pub[2]}/${pub[1] === 'document' ? 'pub?embedded=true' : 'pubhtml?widget=true'}`);
    const d = m(/^\/(document|spreadsheets|presentation)\/(?:u\/\d+\/)?d\/([\w-]{10,})/); if (d) return out('Google', `https://docs.google.com/${d[1]}/d/${d[2]}/preview`);
    const f = m(/^\/forms\/d\/e\/([\w-]+)\//); return f ? out('Google', `https://docs.google.com/forms/d/e/${f[1]}/viewform?embedded=true`) : null;
  }
  if (host === 'drive.google.com') { const id = m(/^\/file\/d\/([\w-]+)/)?.[1]; return id ? out('Google', `https://drive.google.com/file/d/${id}/preview`) : null; }
  return null;
}
