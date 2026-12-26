import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failureText } from '../../src/server/tools.ts';
import { callTool, startHarness } from './server-harness.ts';

test('failed calls are logged once per message, whatever way they fail; good calls are not', async () => {
  const h = await startHarness();
  try {
    const t = (await h.login()).access_token;
    h.backend.readPage = async () => { throw new Error('No existe la carpeta "Nómina secreta" (o no tengo acceso).'); };
    for (const _ of [1, 2]) assert.ok((await callTool(h, t, 'leer_pagina', { docId: 'x' })).isError); // a read that throws
    assert.ok((await callTool(h, t, 'leer_pagina', { otro: 'dato privado' })).isError); // refused arguments
    assert.ok((await callTool(h, t, 'editar_pagina', { docId: 'nope', markdown: 'dato privado' })).isError); // a write that fails
    assert.ok((await callTool(h, t, 'no_existe')).isError);
    assert.ok(!(await callTool(h, t, 'buscar', { consulta: 'x' })).isError);

    const out = JSON.parse((await callTool(h, t, 'leer_comentarios')).text.split('\n').slice(1, -1).join('\n'));
    assert.deepEqual(out.comentarios.map((c: any) => c.id), [1]); // the resolved one is left out
    assert.deepEqual(out.busquedasSinResultados.map((c: any) => [c.text, c.times]), [['vacaciones', 4]]);
    assert.deepEqual(out.fallas.map((f: any) => f.tool).sort(), ['editar_pagina', 'leer_pagina', 'leer_pagina', 'no_existe']);
    assert.equal(out.fallas.find((f: any) => f.message.includes('carpeta')).times, 2);
    assert.ok(out.fallas.some((f: any) => f.message.includes('docId'))); // says which argument was wrong
    assert.doesNotMatch(JSON.stringify(out.fallas), /secreta|privado/);

    h.backend.listFeedback = async () => { throw new Error('caída'); }; // the wiki is down: failures still show
    assert.equal(JSON.parse((await callTool(h, t, 'leer_comentarios')).text.split('\n').slice(1, -1).join('\n')).fallas.length, 4);
    h.clock.t += 31 * 86_400_000;
    h.store.purgeExpired();
    assert.equal(h.store.listFailures().length, 0);
  } finally { await h.close(); }
});

test('failureText cuts wiki content and skips the ask to confirm', () => {
  assert.equal(failureText('Fila 1: Columna "Sueldo" (select): la opción "Alto "x"" no existe. Opciones: Bajo, Medio.'), 'Fila 1: Columna "…" no existe. Opciones: …');
  assert.equal(failureText('No existe la columna "A". Columnas: Sueldo, Bono.'), 'No existe la columna "…". Columnas: …');
  assert.equal(failureText('Este cambio elimina 60% … repite con confirmar: true.'), null);
});

test('leer_comentarios is for admins', async () => {
  const h = await startHarness({ adminEmails: new Set(['jefa@example.com']) });
  try { assert.ok((await callTool(h, (await h.login()).access_token, 'leer_comentarios')).isError); } finally { await h.close(); }
});

test('a read-only connection reads but never writes, also after a refresh', async () => {
  const h = await startHarness();
  try {
    const t = await h.login({ decision: 'read' });
    assert.equal(t.scope, 'wiki:read');
    const r = (await (await h.refresh(t)).json()) as { access_token: string; scope: string };
    assert.equal(r.scope, 'wiki:read');
    assert.ok(!(await callTool(h, r.access_token, 'buscar', { consulta: 'x' })).isError);
    for (const [name, args] of [['editar_pagina', { docId: 'x', markdown: 'y' }], ['papelera', { docId: 'x' }], ['revertir', { changeId: 'x' }], ['borrar_filas', { id: 'x', filaIds: ['y'] }]] as const)
      assert.match((await callTool(h, r.access_token, name, args)).text, /solo lectura|read-only/);
    assert.deepEqual(h.backend.calls.filter((c) => /edit|trash|delete/.test(c)), []);
  } finally { await h.close(); }
});
