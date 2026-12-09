import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatUsd, splitEvenly, toCents } from '../src/money.js';

test('toCents rounds to whole cents', () => {
  assert.equal(toCents(12.345), 1235);
  assert.equal(toCents(-0.005), -1);
});

test('formatUsd groups thousands', () => {
  assert.equal(formatUsd(123456), '$1,234.56');
  assert.equal(formatUsd(-5), '-$0.05');
});

test('splitEvenly keeps the total', () => {
  assert.deepEqual(splitEvenly(100, 3), [34, 33, 33]);
});
