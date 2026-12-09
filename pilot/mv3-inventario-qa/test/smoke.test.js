// Smoke contract of Murano V3 inventario (WP-ADR-020). It runs against a container that has no
// database setting, so it only checks what needs none: the service is up, publishes its contract and
// refuses every request without a valid token. It never logs in and never reaches the data layer.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';

const APP_URL = (process.env.APP_URL ?? 'http://127.0.0.1:58103').replace(/\/$/, '');
let spec;

before(async () => {
  const response = await fetch(`${APP_URL}/openapi.json`);
  spec = response.ok ? await response.json() : null;
});

describe('contract', () => {
  test('publishes an OpenAPI 3 document with routes', () => {
    assert.ok(spec, '/openapi.json answered');
    assert.match(String(spec.openapi), /^3\./);
    assert.ok(Object.keys(spec.paths ?? {}).length > 0);
  });

  test('serves the API reference', async () => {
    assert.equal((await fetch(`${APP_URL}/docs`)).status, 200);
  });
});

describe('authentication', () => {
  // One GET route without path parameters per module, taken from the contract itself.
  const routesByModule = () => {
    const routes = new Map();
    for (const [route, operations] of Object.entries(spec?.paths ?? {})) {
      const module = /^\/api\/inventario\/([^/]+)\//.exec(route)?.[1];
      if (module && operations.get && !route.includes('{') && !routes.has(module)) routes.set(module, route);
    }
    return routes;
  };

  test('every module refuses a request without a token', async () => {
    const routes = routesByModule();
    assert.ok(routes.size > 0, 'the contract lists GET routes');
    for (const [module, route] of routes) {
      const response = await fetch(`${APP_URL}${route}`);
      assert.equal(response.status, 401, `${module}: ${route}`);
    }
  });

  test('a forged token is refused', async () => {
    const [route] = routesByModule().values();
    const response = await fetch(`${APP_URL}${route}`, { headers: { authorization: 'Bearer forged.token.value' } });
    assert.equal(response.status, 401);
  });
});
