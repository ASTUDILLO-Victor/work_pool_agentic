// Suite adapter for node:test (owner decision of 2026-12-09; k0lmena comes in stage 2). The suite
// repository is checked out at the commit pinned in the QA profile, never at its latest version.
import fs from 'node:fs';
import path from 'node:path';
import { addWorktree, removeWorktree } from '../git.ts';
import { checkEnvironment } from '../handlers/context.ts';
import { runProcess } from '../process.ts';
import { DEFAULT_SUITE_MINUTES, evidenceEnvironment, type FailedTest, type SuiteAdapter, type SuiteProfile, type SuiteResult, type SuiteRunOptions, type TestOutcome } from './adapters.ts';

function decodeOnce(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// node:test escapes some characters twice in attributes (a quote becomes &amp;quot;).
const decode = (text: string): string => decodeOnce(decodeOnce(text));

// Attribute values may contain an unescaped ">" (seen in real node:test output), so tags are read
// attribute by attribute instead of up to the first ">".
const ATTRIBUTES = String.raw`((?:\s+[\w:.-]+="[^"]*")*)`;
const TESTCASE = new RegExp(String.raw`<testcase${ATTRIBUTES}\s*(\/>|>([\s\S]*?)<\/testcase>)`, 'g');
const FAILURE = new RegExp(String.raw`<failure${ATTRIBUTES}\s*\/?>`);
const SKIPPED = new RegExp(String.raw`<skipped${ATTRIBUTES}\s*\/?>`);
const attribute = (attributes: string, name: string): string | undefined => new RegExp(String.raw`\s${name}="([^"]*)"`).exec(attributes)?.[1];

/** Counts the test cases of a JUnit report, extracts the failing ones and lists how each one ended. */
export function parseJunit(xml: string): Pick<SuiteResult, 'total' | 'passed' | 'failed' | 'skipped' | 'failures' | 'tests'> {
  const failures: FailedTest[] = [];
  const tests: TestOutcome[] = [];
  let total = 0;
  let skipped = 0;
  for (const match of xml.matchAll(TESTCASE)) {
    total++;
    const attributes = match[1] ?? '';
    const body = match[3] ?? '';
    const name = decode(attribute(attributes, 'name') ?? '(unnamed)');
    const wasSkipped = SKIPPED.test(body);
    if (wasSkipped) skipped++;
    const failure = FAILURE.exec(body);
    if (failure) failures.push({ name, message: decode(attribute(failure[1] ?? '', 'message') ?? 'failed').trim() });
    tests.push({ name, outcome: failure ? 'failed' : wasSkipped ? 'skipped' : 'passed' });
  }
  return { total, failed: failures.length, skipped, passed: total - failures.length - skipped, failures, tests };
}

export class NodeTestSuiteAdapter implements SuiteAdapter {
  readonly name = 'node-test';

  async run(suite: SuiteProfile, appUrl: string, workDir: string, options: SuiteRunOptions = {}): Promise<SuiteResult> {
    removeWorktree(suite.repo, workDir);
    addWorktree(suite.repo, workDir, { from: suite.ref });
    const junitPath = path.join(workDir, '.junit.xml');
    try {
      const result = await runProcess(
        process.execPath,
        ['--test', '--test-reporter=junit', `--test-reporter-destination=${junitPath}`, '--test-reporter=spec', '--test-reporter-destination=stdout'],
        // QA_ARTIFACTS_DIR and what to capture: a test that drives a browser leaves its screenshots and traces there (WP-ADR-057).
        { cwd: workDir, timeoutMs: (suite.timeoutMinutes ?? DEFAULT_SUITE_MINUTES['node-test']) * 60_000, env: { ...checkEnvironment(), ...options.env, ...evidenceEnvironment(options.evidence, options.artifactsDir), APP_URL: appUrl } },
      );
      const junitXml = fs.existsSync(junitPath) ? fs.readFileSync(junitPath, 'utf8') : '';
      return {
        exitCode: result.timedOut ? null : result.exitCode,
        ...parseJunit(junitXml),
        reports: [{ name: 'junit.xml', kind: 'junit', content: junitXml }],
        output: `${result.stdout}\n${result.stderr}`.trim(),
        durationMs: result.durationMs,
      };
    } finally {
      removeWorktree(suite.repo, workDir);
    }
  }
}
