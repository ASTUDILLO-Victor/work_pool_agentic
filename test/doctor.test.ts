import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { checkEnvFile, checkNpmrc, exitCodeFor, type CheckResult } from '../src/doctor.ts';

const check = (id: string, state: CheckResult['state']): CheckResult => ({ id, label: id, state, detail: '' });

describe('doctor', () => {
  test('exit codes: 0 ready, 1 something automatable missing, 2 only human actions, 3 Node unusable', () => {
    assert.equal(exitCodeFor([check('node', 'OK'), check('git', 'OK'), check('x', 'OPCIONAL')]), 0);
    assert.equal(exitCodeFor([check('node', 'OK'), check('git', 'FALTA'), check('docker-daemon', 'ACCION-HUMANA')]), 1);
    assert.equal(exitCodeFor([check('node', 'OK'), check('docker-daemon', 'ACCION-HUMANA'), check('claude', 'BLOQUEADO')]), 2);
    assert.equal(exitCodeFor([check('node', 'FALTA'), check('git', 'OK')]), 3);
  });

  test('the env file check never prints the values it reads', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-doctor-'));
    const file = path.join(dir, 'harness.env');
    try {
      fs.writeFileSync(file, 'HARNESS_PG_PASSWORD=super-secret-value\nHARNESS_DATA_DIR=/data\n');
      const result = checkEnvFile(file);
      assert.equal(result.state, 'OK');
      assert.ok(!JSON.stringify(result).includes('super-secret-value'));

      fs.writeFileSync(file, 'HARNESS_DATA_DIR=/data\n');
      const missing = checkEnvFile(file);
      assert.equal(missing.state, 'FALTA');
      assert.match(missing.detail, /HARNESS_PG_PASSWORD/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an npm configuration of its own is checked with the secrets it references, and never printed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-doctor-'));
    const file = path.join(dir, 'harness.env');
    const template = path.join(dir, 'npmrc');
    const token = path.join(dir, 'token.txt');
    try {
      fs.writeFileSync(file, 'HARNESS_DATA_DIR=/data\n');
      assert.deepEqual(checkNpmrc(file), [], 'nothing to report while no template is configured');

      fs.writeFileSync(template, '@acme:registry=https://packages.example.com/npm/\n//packages.example.com/npm/:_authToken=${REGISTRY_TOKEN}\n');
      fs.writeFileSync(file, `HARNESS_NPMRC_FILE=${template}\n`);
      const missing = checkNpmrc(file);
      assert.equal(missing[0]?.state, 'FALTA');
      assert.match(missing[0]?.detail ?? '', /HARNESS_SECRET_REGISTRY_TOKEN_FILE is not set/);

      fs.writeFileSync(token, 'registry-secret-value\n');
      fs.writeFileSync(file, `HARNESS_NPMRC_FILE=${template}\nHARNESS_SECRET_REGISTRY_TOKEN_FILE=${token}\n`);
      const ready = checkNpmrc(file);
      assert.equal(ready[0]?.state, 'OK');
      assert.match(ready[0]?.detail ?? '', /secrets present: REGISTRY_TOKEN/);
      assert.ok(!JSON.stringify(ready).includes('registry-secret-value'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
