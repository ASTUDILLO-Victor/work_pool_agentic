import assert from 'node:assert/strict';
import { test } from 'node:test';
import { slugify } from '../src/slugify.js';

test('separates words with hyphens', () => {
  assert.equal(slugify('Hello World'), 'hello-world');
});

test('removes accents and punctuation and collapses repeated separators', () => {
  assert.equal(slugify('  Árbol de   Navidad! '), 'arbol-de-navidad');
});

test('never starts or ends with a hyphen', () => {
  assert.equal(slugify('--Ya--'), 'ya');
});
