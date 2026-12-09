import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from '../src/server.js';

let server;
let base;

before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('health endpoints answer', async () => {
  assert.equal((await fetch(`${base}/health/live`)).status, 200);
  assert.equal((await fetch(`${base}/health/ready`)).status, 200);
});

test('version reports the deployed commit', async () => {
  const body = await (await fetch(`${base}/version`)).json();
  assert.equal(body.application, 'demo-app');
  assert.ok('commit' in body);
});

test('slugify endpoint', async () => {
  const ok = await fetch(`${base}/api/slugify?text=Hello%20World`);
  assert.deepEqual(await ok.json(), { slug: 'hello-world' });
  assert.equal((await fetch(`${base}/api/slugify`)).status, 400);
});

test('unknown paths are 404', async () => {
  assert.equal((await fetch(`${base}/nope`)).status, 404);
});
