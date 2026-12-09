import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { checkEnvFile, exitCodeFor, type CheckResult } from '../src/doctor.ts';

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
});
