// Suites that drive a browser (QA.txt section 8; WP-ADR-057): the browser the suite asks for, what
// the run captures, and the screenshots, traces and videos it leaves, taken into the evidence
// package within a size. The last test starts a real browser and runs only when asked to
// (HARNESS_BROWSER_TESTS=1), with a suite repository that carries a k0lmena engine.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { Pool } from '../src/db/pool.ts';
import { git } from '../src/git.ts';
import type { Subject } from '../src/handlers/followups.ts';
import { handleQa } from '../src/handlers/qa.ts';
import { profileProblems } from '../src/profile-file.ts';
import { FakeProvider } from '../src/provider/fake.ts';
import { evidenceEnvironment, evidenceProblems, type DeployAdapter, type DeployResult, type SuiteAdapter, type SuiteProfile, type SuiteResult, type SuiteRunOptions, type Verification } from '../src/qa/adapters.ts';
import { artifactKind, collectArtifacts, limitsFor } from '../src/qa/artifacts.ts';
import { verifyEvidence, writeEvidence } from '../src/qa/evidence.ts';
import { upsertResource } from '../src/qa/resources.ts';
import { browserInstallTargets, browserStartProblem, drivesBrowser, k0lmenaEnvironment, K0lmenaSuiteAdapter } from '../src/qa/suite-k0lmena.ts';
import { NodeTestSuiteAdapter } from '../src/qa/suite-node-test.ts';
import { claimNext, getWorkItem, submit, type WorkItemEnvelope } from '../src/queue.ts';
import { openTestPool, resetTables } from './helpers/db.ts';
import { context, makeProject, type TestProject } from './helpers/project.ts';

const MB = 1024 * 1024;
type K0lmenaSuite = Extract<SuiteProfile, { kind: 'k0lmena' }>;
const k0lmena = (extra: Partial<K0lmenaSuite> = {}): K0lmenaSuite => ({ kind: 'k0lmena', repo: 'r', ref: 'c', profile: 'web', ...extra });

let scratch: string;
beforeEach(() => {
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-ui-')));
});
afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

function write(relative: string, bytes: number | string): string {
  const file = path.join(scratch, 'run', ...relative.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof bytes === 'string' ? bytes : Buffer.alloc(bytes, 7));
  return file;
}

describe('what a run leaves for a person to look at', () => {
  test('every file of the folder is taken, named by where the run put it and by what it is', () => {
    write('front-report.html', '<html></html>');
    write('cucumber-report.json', '[]');
    write('screenshots/screenshot-Login-chromium-1.png', 400);
    write('evidencias/ok-Login-chromium-2.png', 300);
    write('traces/trace-Login-chromium-1.zip', 900);
    write('videos/video-Login-chromium-1.webm', 2000);
    write('dom/dom-Login-chromium-1.html', '<body></body>');
    write('browser-console/login.log', 'error');
    write('videos/.tmp/half-written.webm', 5000);

    const { files, omitted } = collectArtifacts(path.join(scratch, 'run'), limitsFor(300));
    assert.deepEqual(omitted, []);
    assert.deepEqual(files.map((file) => [file.name, file.kind]), [
      ['suite/browser-console/login.log', 'log'],
      ['suite/cucumber-report.json', 'report'],
      ['suite/dom/dom-Login-chromium-1.html', 'page'],
      ['suite/evidencias/ok-Login-chromium-2.png', 'screenshot'],
      ['suite/front-report.html', 'report'],
      ['suite/screenshots/screenshot-Login-chromium-1.png', 'screenshot'],
      ['suite/traces/trace-Login-chromium-1.zip', 'trace'],
      ['suite/videos/video-Login-chromium-1.webm', 'video'],
    ], 'the half-written video of the runner is not evidence');
    assert.equal(files.find((file) => file.kind === 'video')!.sizeBytes, 2000);
    assert.deepEqual(['a/b.JPG', 'x.mp4', 'trace/t.zip', 'data.bin', 'notes.txt'].map(artifactKind), ['screenshot', 'video', 'trace', 'artifact', 'log']);
    assert.deepEqual(collectArtifacts(path.join(scratch, 'never-created'), limitsFor(300)), { files: [], omitted: [] });
  });

  test('a run cannot fill the disk: what does not fit is left out, the heaviest first, and named with why', () => {
    write('front-report.html', 1000);
    write('screenshots/a.png', 200_000);
    write('screenshots/b.png', 200_000);
    write('traces/t.zip', 300_000);
    write('videos/long.webm', 600_000);
    write('videos/huge.webm', 2 * MB);

    const limits = { maxBytes: MB, maxFileBytes: MB, maxFiles: 2000 };
    const { files, omitted } = collectArtifacts(path.join(scratch, 'run'), limits);
    assert.deepEqual(files.map((file) => file.name), ['suite/front-report.html', 'suite/screenshots/a.png', 'suite/screenshots/b.png', 'suite/traces/t.zip'], 'the report and the screenshots before the trace, the trace before the video');
    assert.deepEqual(omitted.map((entry) => [entry.path, entry.reason]), [
      ['videos/huge.webm', 'larger than the 1.0 MB one file may take'],
      ['videos/long.webm', 'the package takes 1.0 MB of a run (qa.evidence.maxMb)'],
    ]);
    assert.equal(collectArtifacts(path.join(scratch, 'run'), { ...limits, maxFiles: 1 }).files.length, 1);
    assert.deepEqual(limitsFor(300), { maxBytes: 300 * MB, maxFileBytes: 100 * MB, maxFiles: 2000 });
    assert.equal(limitsFor(4096).maxFileBytes, 200 * MB, 'one file never takes more than 200 MB');
  });

  test('a link is never followed out of the folder', () => {
    write('screenshots/a.png', 10);
    const outside = path.join(scratch, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'not of the run');
    fs.symlinkSync(outside, path.join(scratch, 'run', 'linked'), 'junction');

    const { files, omitted } = collectArtifacts(path.join(scratch, 'run'), limitsFor(300));
    assert.deepEqual(files.map((file) => file.name), ['suite/screenshots/a.png']);
    assert.deepEqual(omitted, [{ path: 'linked', sizeBytes: 0, reason: 'a link, not a file of the run' }]);
  });

  test('the package copies a file as it is, hashes it, and never writes outside itself', () => {
    const video = write('videos/v.webm', 3 * MB + 17);
    const dir = path.join(scratch, 'evidence');
    const evidence = writeEvidence(dir, 'QA-1', [{ name: 'verdict.json', kind: 'verdict', content: '{}' }, { name: 'suite/videos/v.webm', kind: 'video', source: video }]);
    const entry = evidence.entries.find((file) => file.kind === 'video')!;
    assert.equal(entry.sizeBytes, 3 * MB + 17);
    assert.equal(entry.sha256, crypto.createHash('sha256').update(fs.readFileSync(video)).digest('hex'));
    assert.deepEqual(verifyEvidence(dir), []);
    fs.appendFileSync(path.join(dir, 'suite', 'videos', 'v.webm'), 'x');
    assert.deepEqual(verifyEvidence(dir), ['suite/videos/v.webm']);
    assert.throws(() => writeEvidence(dir, 'QA-1', [{ name: '../escaped.txt', kind: 'log', content: 'x' }]), /would be written outside its package/);
  });
});

describe('what a browser suite is told', () => {
  test('any runner learns where to leave its artifacts and what to capture', () => {
    assert.deepEqual(evidenceEnvironment(undefined, 'C:/run/artifacts'), { QA_ARTIFACTS_DIR: 'C:/run/artifacts', QA_EVIDENCE_SCREENSHOTS: 'on', QA_EVIDENCE_VIDEOS: 'on-failure', QA_EVIDENCE_TRACES: 'on-failure' });
    assert.deepEqual(evidenceEnvironment({ screenshots: false, videos: 'off', traces: 'on' }, undefined), { QA_EVIDENCE_SCREENSHOTS: 'off', QA_EVIDENCE_VIDEOS: 'off', QA_EVIDENCE_TRACES: 'on' });
  });

  test('k0lmena gets its own names for the same things, runs without a window, and reports into the folder the harness collects', () => {
    const engine = path.join(scratch, 'engine');
    fs.mkdirSync(engine);
    const defaults = k0lmenaEnvironment(engine, scratch, k0lmena({ browser: 'firefox' }), 'http://under-test', {}, { artifactsDir: 'C:/run/artifacts' });
    assert.deepEqual([defaults.BROWSER, defaults.HEADLESS, defaults.REPORT_DIR, defaults.TRACE, defaults.VIDEO, defaults.EVIDENCE, defaults.NAVEGADOR_CANAL], ['firefox', 'true', 'C:/run/artifacts', 'on-failure', 'on-failure', 'captura', undefined]);
    assert.equal(defaults.QA_ARTIFACTS_DIR, 'C:/run/artifacts');

    const chosen = k0lmenaEnvironment(engine, scratch, k0lmena({ channel: 'msedge' }), 'http://under-test', { HEADLESS: 'false', REPORT_DIR: 'elsewhere' }, { artifactsDir: 'C:/run/artifacts', evidence: { screenshots: false, videos: 'off', traces: 'on' } });
    assert.deepEqual([chosen.BROWSER, chosen.NAVEGADOR_CANAL, chosen.TRACE, chosen.VIDEO, chosen.EVIDENCE], ['chromium', 'msedge', 'on', 'off', 'off']);
    assert.deepEqual([chosen.HEADLESS, chosen.REPORT_DIR], ['true', 'C:/run/artifacts'], 'what the harness sets for the run is not replaced');
  });

  test('the harness installs the browser a suite declares, with the suite\'s own engine, and never a browser of the machine', () => {
    assert.equal(drivesBrowser(k0lmena()), false, 'an API suite declares none');
    assert.deepEqual(browserInstallTargets(k0lmena(), undefined), []);
    assert.deepEqual(browserInstallTargets(k0lmena({ browser: 'chromium' }), undefined), ['chromium']);
    assert.deepEqual(browserInstallTargets(k0lmena({ browser: 'webkit' }), { videos: 'off' }), ['webkit']);
    assert.deepEqual(browserInstallTargets(k0lmena({ channel: 'msedge' }), undefined), ['ffmpeg'], 'Edge is the worker\'s; only the recorder of videos is fetched');
    assert.deepEqual(browserInstallTargets(k0lmena({ channel: 'chrome' }), { videos: 'off' }), []);
  });

  test('a browser that never started is told apart from tests that failed', () => {
    assert.match(browserStartProblem("Error: browserType.launch: Executable doesn't exist at C:\\ms-playwright\\chromium-1228\\chrome.exe")!, /Executable doesn't exist/);
    assert.match(browserStartProblem("\u001b[31mbrowserType.launch: Chromium distribution 'msedge' is not found at C:\\Program Files\\Edge\u001b[39m")!, /distribution 'msedge' is not found/);
    assert.equal(browserStartProblem('1 scenario (1 failed)\nAssertionError: expected 200, got 500'), null);
  });

  test('a suite without Playwright that declares a browser is not run: nothing was tested', async () => {
    const repo = path.join(scratch, 'suite');
    const engine = path.join(repo, 'herramientas', 'k0lmena');
    fs.mkdirSync(engine, { recursive: true });
    fs.writeFileSync(path.join(engine, 'package.json'), '{"name":"engine","version":"1.0.0"}');
    fs.writeFileSync(path.join(engine, 'package-lock.json'), '{"name":"engine","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"engine","version":"1.0.0"}}}');
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'engine');
    // The dependencies as an earlier run left them: Cucumber, and no Playwright.
    const cache = path.join(scratch, 'cache');
    const key = crypto.createHash('sha256').update(fs.readFileSync(path.join(engine, 'package-lock.json'))).update(`${process.platform}-${process.arch}-node${process.versions.node.split('.')[0]}`).digest('hex').slice(0, 16);
    fs.mkdirSync(path.join(cache, key, 'node_modules', '@cucumber', 'cucumber', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(cache, key, 'node_modules', '@cucumber', 'cucumber', 'bin', 'cucumber.js'), 'process.exit(0);');
    fs.writeFileSync(path.join(cache, key, '.harness-installed'), 'test');

    const result = await new K0lmenaSuiteAdapter(cache).run({ kind: 'k0lmena', repo, ref: git(repo, 'rev-parse', 'HEAD'), profile: 'web', browser: 'chromium' }, 'http://fake', path.join(scratch, 'work'));
    assert.equal(result.setupError, 'the suite drives a browser, but its engine does not depend on Playwright');
    assert.equal(result.total, 0);
    assert.equal(fs.existsSync(path.join(scratch, 'work')), false, 'the checkout is given back');
  });

  test('a profile is told what is wrong with its browser and its evidence', () => {
    assert.deepEqual(evidenceProblems({ screenshots: true, videos: 'on', traces: 'off', maxMb: 50 }), []);
    assert.match(evidenceProblems({ videos: 'failure_only' })[0]!, /qa\.evidence\.videos is one of off, on-failure, on/);
    assert.match(evidenceProblems({ screenshots: 'yes' })[0]!, /qa\.evidence\.screenshots is true or false/);
    assert.match(evidenceProblems({ maxMb: 0 })[0]!, /qa\.evidence\.maxMb is a number of megabytes/);
    assert.match(evidenceProblems([])[0]!, /qa\.evidence is an object/);

    const profile = (suite: Record<string, unknown>, qa: Record<string, unknown> = {}) => ({
      id: 'demo',
      repository: { path: '/repo', branch: 'main' },
      context: 'A project.',
      dev: { checks: [{ command: 'node', args: ['--test'] }], scopeAllow: ['src/**'], scopeDeny: [], risk: 'R1', effort: 'low', budgetUsd: 1, timeoutMinutes: 10 },
      review: { effort: 'low', budgetUsd: 1, timeoutMinutes: 10 },
      qa: { suite: { repo: '/suite', ref: 'HEAD', ...suite }, environment: { resourceId: 'qa', composeFile: 'compose.yaml', port: 4000, readyPath: '/ready', versionPath: '/version', readyTimeoutSeconds: 60 }, ...qa },
    });
    assert.deepEqual(profileProblems(profile({ kind: 'k0lmena', profile: 'web', browser: 'chromium', channel: 'msedge' }, { evidence: { traces: 'on' } })), []);
    assert.match(profileProblems(profile({ kind: 'k0lmena', profile: 'web', browser: 'safari' }))[0]!, /qa\.suite\.browser is one of chromium, firefox, webkit/);
    assert.match(profileProblems(profile({ kind: 'k0lmena', profile: 'web', channel: 'opera' }))[0]!, /qa\.suite\.channel is chrome or msedge/);
    assert.match(profileProblems(profile({ kind: 'k0lmena', profile: 'web', browser: 'firefox', channel: 'chrome' }))[0]!, /channel only applies to chromium/);
    assert.match(profileProblems(profile({ kind: 'node-test', browser: 'chromium' }))[0]!, /a node-test suite starts its own browser/);
    assert.match(profileProblems(profile({ kind: 'node-test' }, { evidence: { traces: 'always' } }))[0]!, /qa\.evidence\.traces is one of/);
  });

  test('node:test tests read where to leave their artifacts, and what they leave is there when they end', async () => {
    const repo = path.join(scratch, 'suite');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, 'shot.test.js'), [
      "const test = require('node:test');",
      "const assert = require('node:assert');",
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "test('leaves a screenshot', () => {",
      "  assert.equal(process.env.QA_EVIDENCE_TRACES, 'on');",
      "  fs.mkdirSync(path.join(process.env.QA_ARTIFACTS_DIR, 'screenshots'), { recursive: true });",
      "  fs.writeFileSync(path.join(process.env.QA_ARTIFACTS_DIR, 'screenshots', 'home.png'), 'png');",
      '});',
      '',
    ].join('\n'));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'suite');
    const artifactsDir = path.join(scratch, 'artifacts');
    fs.mkdirSync(artifactsDir);
    const result = await new NodeTestSuiteAdapter().run({ kind: 'node-test', repo, ref: git(repo, 'rev-parse', 'HEAD') }, 'http://fake', path.join(scratch, 'work'), { artifactsDir, evidence: { traces: 'on' } });
    assert.deepEqual([result.total, result.passed], [1, 1], result.output);
    assert.deepEqual(collectArtifacts(artifactsDir, limitsFor(300)).files.map((file) => [file.name, file.kind]), [['suite/screenshots/home.png', 'screenshot']]);
  });
});

describe('the artifacts of a run in its evidence package', () => {
  let pool: Pool;
  let project: TestProject;
  const RESOURCE = 'qa-ui';

  before(async () => {
    pool = await openTestPool();
  });
  after(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetTables(pool);
    project = await makeProject(pool, 'demo', {
      qa: {
        suite: { kind: 'node-test', repo: 'unused', ref: 'pinned-ref' },
        environment: { resourceId: RESOURCE, composeFile: 'compose.qa.yaml', port: 1, readyPath: '/health/ready', versionPath: '/version', readyTimeoutSeconds: 1 },
        evidence: { maxMb: 1, traces: 'on' },
      },
    });
    await upsertResource(pool, { id: RESOURCE, projectId: 'demo', url: 'http://fake', baselineSha: null }, new Date());
  });
  afterEach(() => project.cleanup());

  class FakeDeploy implements DeployAdapter {
    readonly name = 'fake-deploy';
    async deploy(): Promise<DeployResult> {
      return { ok: true, durationMs: 1, outputTail: '' };
    }
    async verify(_: unknown, commit: string): Promise<Verification> {
      return { ready: true, level: 'MACHINE_VERIFIED', reportedCommit: commit, version: { commit } };
    }
    async healthy(): Promise<boolean> {
      return true;
    }
    async logs(): Promise<string> {
      return 'app: started';
    }
  }

  /** A suite whose tests leave what a browser run leaves. */
  class BrowserSuite implements SuiteAdapter {
    readonly name = 'fake-browser-suite';
    options: SuiteRunOptions = {};
    async run(_: SuiteProfile, __: string, ___: string, options: SuiteRunOptions = {}): Promise<SuiteResult> {
      this.options = options;
      const dir = options.artifactsDir!;
      assert.deepEqual(fs.readdirSync(dir), [], 'the folder of a run starts empty');
      fs.mkdirSync(path.join(dir, 'screenshots'));
      fs.mkdirSync(path.join(dir, 'videos'));
      fs.writeFileSync(path.join(dir, 'screenshots', 'screenshot-Checkout-chromium-1.png'), Buffer.alloc(2048, 1));
      fs.writeFileSync(path.join(dir, 'front-report.html'), '<html>1 scenario</html>');
      fs.writeFileSync(path.join(dir, 'videos', 'video-Checkout-chromium-1.webm'), Buffer.alloc(2 * MB, 2));
      return { exitCode: 0, total: 1, passed: 1, failed: 0, skipped: 0, failures: [], reports: [], output: 'ran in a browser', durationMs: 1 };
    }
  }

  test('screenshots and reports go into the package with their hashes; what does not fit is named; the folder of the run is given back', async () => {
    const commit = git(project.repo, 'rev-parse', 'main');
    const subject: Subject = { repo: project.repo, branch: 'main', base: commit, commit, diff_sha256: '0'.repeat(64) };
    const envelope: WorkItemEnvelope = {
      id: 'QA-1', type: 'qa', pool: 'qa', project_id: 'demo', risk: 'R1', idempotency_key: 'demo:qa:QA-1',
      goal: 'The checkout works in a browser', inputs: [{ kind: 'commit', ...subject }], scope: { allow: ['src/**'] },
      requires: ['docker', 'git'], deliverable: { kind: 'verdict' }, budget: { minutes_max: 30, on_exceed: 'abort' },
      resource_id: RESOURCE, subject, checks: [{ command: 'node', args: ['--test'] }],
    };
    await submit(pool, envelope, new Date());
    const claimed = await claimNext(pool, { workerId: 'test-worker', capabilities: ['docker', 'git'], pools: ['qa'], ttlSeconds: 120, now: new Date() });
    assert.ok(claimed);
    const suite = new BrowserSuite();
    await handleQa({ ...context(pool, new FakeProvider(), project.dataDir), qa: { deploy: new FakeDeploy(), suites: { 'node-test': suite } } }, claimed.item, claimed.lease);

    assert.equal((await getWorkItem(pool, 'QA-1'))?.verdict, 'PASSED');
    assert.deepEqual(suite.options.evidence, { maxMb: 1, traces: 'on' }, 'the suite is told what the profile asks to capture');
    assert.equal(suite.options.artifactsDir, path.join(project.dataDir, 'qa', 'QA-1', 'artifacts'));

    const dir = path.join(project.dataDir, 'evidence', 'QA-1');
    assert.deepEqual(verifyEvidence(dir), []);
    assert.equal(fs.readFileSync(path.join(dir, 'suite', 'front-report.html'), 'utf8'), '<html>1 scenario</html>');
    assert.equal(fs.statSync(path.join(dir, 'suite', 'screenshots', 'screenshot-Checkout-chromium-1.png')).size, 2048);
    assert.equal(fs.existsSync(path.join(dir, 'suite', 'videos')), false, 'the video is larger than this project lets one file be');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'suite-artifacts-omitted.json'), 'utf8')), [{ path: 'videos/video-Checkout-chromium-1.webm', sizeBytes: 2 * MB, reason: 'larger than the 0.3 MB one file may take' }]);

    const { rows } = await pool.query<{ kind: string; path: string }>("SELECT kind, path FROM artifacts WHERE kind IN ('screenshot', 'report', 'omitted', 'video') ORDER BY kind, path");
    assert.deepEqual(rows.map((row) => [row.kind, path.relative(dir, row.path).split(path.sep).join('/')]), [
      ['omitted', 'suite-artifacts-omitted.json'],
      ['report', 'suite/front-report.html'],
      ['screenshot', 'suite/screenshots/screenshot-Checkout-chromium-1.png'],
    ]);
    assert.equal(fs.existsSync(path.join(project.dataDir, 'qa', 'QA-1', 'artifacts')), false);
  });
});

// A real browser, a real engine and a page served from this process. It needs a suite repository with
// a k0lmena engine (HARNESS_BROWSER_SUITE), the dependencies of that engine already installed
// (HARNESS_BROWSER_CACHE) and its browser on this machine, so it runs only when asked to.
describe('a k0lmena scenario in a real browser', { skip: process.env.HARNESS_BROWSER_TESTS !== '1' }, () => {
  test('a passing and a failing scenario leave their screenshots, a trace and a video; the run is read from the message stream', async () => {
    const source = process.env.HARNESS_BROWSER_SUITE!;
    const cache = process.env.HARNESS_BROWSER_CACHE!;
    const repo = path.join(scratch, 'suite');
    git(scratch, 'clone', '-q', source, repo);
    const engine = path.join(repo, 'herramientas', 'k0lmena');
    fs.writeFileSync(path.join(engine, 'web', 'features', 'shop.feature'), [
      'Feature: The shop in a browser',
      '',
      '  @smoke',
      '  Scenario: The home page greets the visitor',
      '    Given I open the shop',
      '    Then I read "Welcome to the shop"',
      '',
      '  Scenario: The cart shows its total',
      '    Given I open the shop',
      '    Then I read "Total: 16.99"',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(engine, 'web', 'steps', 'shop.steps.ts'), [
      "import { Given, Then } from '@cucumber/cucumber';",
      "import { pages } from '../hooks/hook';",
      '',
      "Given('I open the shop', async function () {",
      "  await pages[0].goto(process.env.BASEURL as string);",
      '});',
      '',
      "Then('I read {string}', async function (text: string) {",
      "  await pages[0].getByText(text).waitFor({ timeout: 3000 });",
      '});',
      '',
    ].join('\n'));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'a web feature for the rehearsal');

    const server = http.createServer((_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Shop</title><h1>Welcome to the shop</h1><p>Total: 16.98</p>'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const artifactsDir = path.join(scratch, 'artifacts');
    fs.mkdirSync(artifactsDir);
    try {
      const channel = process.env.HARNESS_BROWSER_CHANNEL as 'chrome' | 'msedge' | undefined;
      const suite: SuiteProfile = { kind: 'k0lmena', repo, ref: git(repo, 'rev-parse', 'HEAD'), profile: 'web', retries: 0, ...(channel ? { channel } : { browser: 'chromium' }) };
      const result = await new K0lmenaSuiteAdapter(cache).run(suite, `http://127.0.0.1:${(server.address() as AddressInfo).port}`, path.join(scratch, 'work'), { artifactsDir, evidence: { traces: 'on-failure', videos: 'on-failure' } });
      assert.equal(result.setupError, undefined, result.output);
      assert.deepEqual([result.total, result.passed, result.failed], [2, 1, 1], result.output);
      assert.equal(result.failures[0]!.name, 'The cart shows its total');
      assert.deepEqual(result.tests!.map((entry) => [entry.name, entry.outcome, entry.tags ?? []]), [['The home page greets the visitor', 'passed', ['@smoke']], ['The cart shows its total', 'failed', []]]);

      const kinds = collectArtifacts(artifactsDir, limitsFor(300)).files.map((file) => `${file.kind}:${file.name.split('/').slice(1, -1).join('/')}`);
      for (const expected of ['screenshot:screenshots', 'screenshot:evidencias', 'trace:traces', 'video:videos', 'page:dom']) assert.ok(kinds.includes(expected), `${expected} among ${[...new Set(kinds)].join(', ')}`);
      assert.ok(kinds.includes('report:'), 'the HTML and JSON reports of the runner');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
