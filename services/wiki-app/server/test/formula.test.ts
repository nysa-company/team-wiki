import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { computeFormula, formulaText, runFormula } from '../../shared/formula.ts';

const NOW = () => new Date('2026-12-20T00:00:00Z');
const ev = (src: string, props: Record<string, any> = {}) => runFormula(src, { now: NOW, prop: (n) => (Object.hasOwn(props, n) ? props[n] : (() => { throw new Error('x'); })()) });
const val = (src: string, props?: Record<string, any>) => { const r = ev(src, props); assert.ok(r.ok, `${src}: ${r.ok ? '' : r.error}`); return r.value; };

describe('formula evaluator', () => {
  test('arithmetic, strings, comparison, precedence', () => {
    assert.equal(val('1 + 2 * 3'), 7);
    assert.equal(val('(1 + 2) * 3 - -1'), 10);
    assert.equal(val('"a" + 1'), 'a1');
    assert.equal(val('10 / 4'), 2.5);
    assert.equal(val('2 > 1 && "b" > "a"'), true);
    assert.equal(val('1 == 1.0'), true);
    assert.equal(val('!(1 > 2) || false'), true);
  });
  test('functions', () => {
    assert.equal(val('if(1 < 2, "sí", 1 / 0)'), 'sí'); // untaken branch never runs
    assert.equal(val('concat("a", 1, true)'), 'a1Sí');
    assert.equal(val('length("hola")'), 4);
    assert.equal(val('round(2.456, 2)'), 2.46);
    assert.equal(val('round(2.5)'), 3);
    assert.equal(val('dateBetween(now(), "2026-12-10", "days")'), 10);
    assert.equal(val('dateBetween("2026-12-10", now(), "weeks")'), -1);
    assert.equal(val('dateBetween(now(), "2025-11-20", "months")'), 13);
    assert.equal(val('prop("Monto") * 2', { Monto: 21 }), 42);
    assert.equal(val('prop("Monto") + 1', { Monto: null }), 1);
  });
  test('errors never throw', () => {
    for (const bad of ['', '1 +', '(1', 'foo', 'foo(1)', '1 / 0', 'prop("nope")', 'prop(1)', 'dateBetween(1, 2, "days")', 'round(1, 99)', '"abc', '1 $ 2', 'if(1)', 'a.b', 'dateBetween(now(), now(), "years2")', '1 2']) {
      const r = ev(bad);
      assert.equal(r.ok, false, bad);
    }
  });
  test('malicious input is just an error', () => {
    for (const evil of [
      'constructor.constructor("return process")()', 'this', '__proto__', 'prop("__proto__")', 'prop("constructor")', 'toString()', 'process.exit(1)',
      'require("fs")', 'import("fs")', '`${1}`', '({}).x', '[1][0]', 'globalThis', 'eval("1")', 'Function("return 1")()', '"a".repeat(1e9)', 'hasOwnProperty("x")',
    ]) assert.equal(ev(evil).ok, false, evil);
    assert.equal((globalThis as any).__pwned, undefined);
  });
  test('limits: length, nesting, runaway strings', () => {
    assert.equal(ev('1+'.repeat(600) + '1').ok, false); // > 1000 chars
    assert.equal(ev('('.repeat(200) + '1' + ')'.repeat(200)).ok, false); // too nested
    assert.equal(ev('-'.repeat(500) + '1').ok, false);
    assert.equal(ev('if(' .repeat(100) + '1' + ',1,1)'.repeat(100)).ok, false);
    const big = 'x'.repeat(30_000);
    const r = ev('concat(prop("a"),prop("a"),prop("a"),prop("a"))', { a: big });
    assert.equal(r.ok, false); // 120k chars > cap
  });
  test('over a row: properties by type, nested formulas, cycles, relation titles', () => {
    const opts = [{ id: 'o1', value: 'Alto', color: 'red' as const }];
    const columns = [
      { id: 't', name: 'Nombre', type: 'title' as const }, { id: 'n', name: 'Monto', type: 'number' as const },
      { id: 's', name: 'Nivel', type: 'select' as const, options: opts }, { id: 'd', name: 'Vence', type: 'date' as const },
      { id: 'r', name: 'Rel', type: 'relation' as const },
      { id: 'f1', name: 'Doble', type: 'formula' as const, formula: 'prop("Monto") * 2' },
      { id: 'f2', name: 'Texto', type: 'formula' as const, formula: 'concat(prop("Nombre"), ": ", prop("Doble"), " ", prop("Nivel"), " ", prop("Rel"))' },
      { id: 'c1', name: 'A', type: 'formula' as const, formula: 'prop("B")' }, { id: 'c2', name: 'B', type: 'formula' as const, formula: 'prop("A")' },
    ];
    const cells = { t: 'Uno', n: 5, s: 'o1', d: '2026-12-15', r: ['x', 'y'] };
    const ctx = { columns, cells, now: NOW, relTitles: (_c: any, ids: string[]) => ids.map((i) => i.toUpperCase()) };
    const f = (id: string) => computeFormula(columns.find((c) => c.id === id)!, ctx);
    assert.deepEqual(f('f2'), { ok: true, value: 'Uno: 10 Alto X, Y' });
    assert.equal(f('c1').ok, false);
    assert.equal(formulaText(5.5), '5.5');
    assert.equal(formulaText(new Date('2026-12-20T05:00:00Z')), '2026-12-20');
    // without relation titles (server) the relation is simply empty
    assert.equal((computeFormula(columns[6], { columns, cells, now: NOW }) as any).value, 'Uno: 10 Alto ');
  });
});
