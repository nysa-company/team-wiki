import { test } from 'node:test';
import assert from 'node:assert/strict';
import { norm } from './norm.ts';

test('norm folds accents but keeps ñ', () => {
  assert.equal(norm('Acción Pingüino AÑO'), 'accion pinguino a\u00f1o');
  assert.equal(norm('a\u006e\u0303o'), 'a\u00f1o'); // decomposed ñ
  assert.notEqual(norm('año'), norm('ano'));
});
