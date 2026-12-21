export interface WikiAppEnv { url: string; token: string; publicUrl: string; redirectHosts: string[] }

/** undefined = stub backend. Both WIKI_APP_URL and WIKI_APP_TOKEN switch to wiki-app; one without the other is a mistake and fails fast
 *  (falling back to the stub would silently drop writes). */
export function wikiAppFromEnv(env: Record<string, string | undefined>): WikiAppEnv | undefined {
  const url = env.WIKI_APP_URL?.trim(), token = env.WIKI_APP_TOKEN?.trim();
  if (!url && !token) return undefined;
  if (!url || !token) throw new Error('WIKI_APP_URL and WIKI_APP_TOKEN must be set together');
  const publicUrl = env.WIKI_APP_PUBLIC_URL?.trim();
  if (!publicUrl) throw new Error('missing env WIKI_APP_PUBLIC_URL (the public address people are redirected to)');
  const strip = (u: string) => u.replace(/\/+$/, '');
  return {
    url: strip(url), token, publicUrl: strip(publicUrl),
    redirectHosts: (env.VIEWER_HOSTS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  };
}
