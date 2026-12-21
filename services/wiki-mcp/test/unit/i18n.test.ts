import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { en } from '../../src/i18n/en.ts';

const run = (lang: string | undefined) => {
  const { DEFAULT_LANG: _, ...env } = process.env;
  const code = `import { createMcpServer } from './src/server/tools.ts';
    const s = createMcpServer({ backend: { db: {} }, config: { wikiName: 'X' } });
    console.log(JSON.stringify(Object.entries(s._registeredTools).map(([name, t]) => [name, t.title, t.description])));`;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd: new URL('../..', import.meta.url), env: { ...env, ...(lang ? { DEFAULT_LANG: lang } : {}) }, stdio: ['ignore', 'pipe', 'ignore'] }).toString()) as [string, string, string][];
};

test('English is the default; tool names are the same in both languages, titles and descriptions are not', () => {
  const e = run(undefined), s = run('es');
  assert.equal(e.length, 18);
  assert.deepEqual(e.map((x) => x[0]), s.map((x) => x[0]));
  e.forEach((x, i) => { assert.notEqual(x[1], s[i][1]); assert.notEqual(x[2], s[i][2]); assert.doesNotMatch(x[1] + x[2], /[áéíóúñ¿¡]/, x[0]); });
  assert.throws(() => run('xx'));
});

test('no translation drops or invents a {n}', () => {
  // Spanish agrees participles in number, English does not
  const plural = new Set(['{0} fila{1} agregada{2} a la base', '{0} fila{1} editada{2}']);
  for (const [k, v] of Object.entries(en)) if (!plural.has(k)) assert.deepEqual([...new Set(v.match(/\{\d\}/g))].sort(), [...new Set(k.match(/\{\d\}/g))].sort(), k);
});
