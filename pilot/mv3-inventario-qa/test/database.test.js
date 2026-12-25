// End-to-end check of the QA environment of Murano V3 inventario with its own database (WP-ADR-030):
// a token signed with the environment's throwaway key goes through tokenMdw, conexionMdw and
// desencriptacionMdw, and the service reads the seeded row from the environment's MySQL.
// The session values mirror the ones the environment seeds in Redis (compose.qa.yaml).
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, test } from 'node:test';

const APP_URL = (process.env.APP_URL ?? 'http://127.0.0.1:45103').replace(/\/$/, '');
const QA_TOKEN_KEY = 'harness-qa-db-key-not-a-secret';
const QA_SESSION = { codUsuario: 1, codEmpresa: 1, hashUsuario: 'harness-qa', keyAutorizacion: 'QA' };
// The list validation requires every filter, even when empty; codBodega takes "null".
const LIST_ROUTE = '/api/inventario/vehiculo?codEmpresa=1&codBodega=null&campoBusqueda=&estado=&order=&orderBy=&limit=10&offset=0';

const base64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** An HS256 token with the QA session claims, valid for one hour. */
function qaToken(claims = QA_SESSION, key = QA_TOKEN_KEY) {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${base64url({ alg: 'HS256', typ: 'JWT' })}.${base64url({ ...claims, iat: now, exp: now + 3600 })}`;
  return `${unsigned}.${createHmac('sha256', key).update(unsigned).digest('base64url')}`;
}

async function get(route, token = qaToken()) {
  const response = await fetch(`${APP_URL}${route}`, { headers: { authorization: `Bearer ${token}` } });
  const text = await response.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: keep the text for the assertion message.
  }
  return { status: response.status, body };
}

describe('database', () => {
  test('lists the seeded vehicle of the QA company', async () => {
    const { status, body } = await get(LIST_ROUTE);
    assert.equal(status, 200, JSON.stringify(body));
    assert.match(JSON.stringify(body), /"placas":"QAA-0001"/);
  });

  test('reads one vehicle through the decryption middleware', async () => {
    const { status, body } = await get('/api/inventario/vehiculo/1/1');
    assert.equal(status, 200, JSON.stringify(body));
    assert.match(JSON.stringify(body), /"placas":"QAA-0001"/);
  });

  test('a session without a seeded connection is refused', async () => {
    const { status } = await get(LIST_ROUTE, qaToken({ ...QA_SESSION, codUsuario: 2 }));
    assert.equal(status, 401);
  });
});
