import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Environment } from '../src/qa/adapters.ts';
import { upArguments } from '../src/qa/deploy-compose.ts';

const environment: Environment = {
  resourceId: 'qa-test',
  url: 'http://127.0.0.1:58999',
  composeFile: 'compose.qa.yaml',
  port: 58999,
  readyPath: '/health',
  versionPath: '/version',
  readyTimeoutSeconds: 120,
};

describe('compose deployment arguments', () => {
  test('a stateless environment keeps the containers whose image and configuration did not change', () => {
    assert.deepEqual(upArguments(environment), ['up', '-d', '--build', '--wait', '--wait-timeout', '120']);
  });

  test('an environment with state is recreated with fresh anonymous volumes on every deployment', () => {
    const args = upArguments({ ...environment, recreate: true });
    assert.ok(args.includes('--force-recreate'));
    assert.ok(args.includes('--renew-anon-volumes'));
    assert.deepEqual(args.slice(-3), ['--wait', '--wait-timeout', '120']);
  });
});
