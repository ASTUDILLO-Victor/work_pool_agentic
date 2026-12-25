// API contract of demo-app, checked against a deployed environment (APP_URL).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const APP_URL = (process.env.APP_URL ?? 'http://127.0.0.1:45080').replace(/\/$/, '');
const get = (path) => fetch(`${APP_URL}${path}`);

describe('health', () => {
  test('live and ready answer 200', async () => {
    assert.equal((await get('/health/live')).status, 200);
    assert.equal((await get('/health/ready')).status, 200);
  });
});

describe('version', () => {
  test('identifies the application and its commit', async () => {
    const body = await (await get('/version')).json();
    assert.equal(body.application, 'demo-app');
    assert.match(body.commit, /^[0-9a-f]{7,40}$/);
    assert.equal(body.environment, 'qa');
  });
});

describe('slugify', () => {
  const cases = [
    ['Hello World', 'hello-world'],
    ['  Árbol de   Navidad! ', 'arbol-de-navidad'],
    ['--Ya--', 'ya'],
    ['Año 2026: ¡Feliz!', 'ano-2026-feliz'],
  ];
  for (const [text, slug] of cases) {
    test(`"${text}" becomes "${slug}"`, async () => {
      const response = await get(`/api/slugify?text=${encodeURIComponent(text)}`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { slug });
    });
  }

  test('missing text is a 400', async () => {
    assert.equal((await get('/api/slugify')).status, 400);
  });
});
