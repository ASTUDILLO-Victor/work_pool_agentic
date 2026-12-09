import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { runProcess } from '../src/process.ts';
import { buildArgs, childEnvironment, classify, parseOutput } from '../src/provider/claude-headless.ts';
import { envelopeProblems } from '../src/provider/envelope.ts';
import { FakeProvider, VALID_ENVELOPE } from '../src/provider/fake.ts';
import type { RunRequest } from '../src/provider/types.ts';

const request = (overrides: Partial<RunRequest> = {}): RunRequest => ({
  runId: 'WI-1#01',
  cwd: '.',
  prompt: 'do it',
  model: 'opus',
  effort: 'low',
  allowedTools: ['Read', 'Glob', 'Grep'],
  maxBudgetUsd: 1,
  timeoutMs: 60_000,
  isolation: 'project-settings',
  rawDir: '.',
  ...overrides,
});

const valueAfter = (args: string[], flag: string): string | undefined => args[args.indexOf(flag) + 1];

describe('buildArgs', () => {
  test('passes model, effort, budget, tools and the denial of every permission prompt', () => {
    const args = buildArgs(request(), '{"type":"object"}');
    assert.equal(args[0], '-p');
    assert.equal(valueAfter(args, '--model'), 'opus');
    assert.equal(valueAfter(args, '--effort'), 'low');
    assert.equal(valueAfter(args, '--max-budget-usd'), '1');
    assert.equal(valueAfter(args, '--permission-prompts'), 'none');
    assert.equal(valueAfter(args, '--allowedTools'), 'Read,Glob,Grep');
    assert.equal(valueAfter(args, '--json-schema'), '{"type":"object"}');
    assert.ok(!args.includes('do it'), 'the prompt goes through stdin, not argv');
  });

  test('isolation variants', () => {
    const project = buildArgs(request({ isolation: 'project-settings' }));
    assert.equal(valueAfter(project, '--setting-sources'), 'project');
    assert.ok(project.includes('--strict-mcp-config') && !project.includes('--safe-mode'));
    const safe = buildArgs(request({ isolation: 'safe-mode' }));
    assert.ok(safe.includes('--safe-mode') && !safe.includes('--setting-sources'));
  });
});

test('the child environment drops the variables of the parent Claude Code session', () => {
  const env = childEnvironment({ PATH: 'x', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_EFFORT: 'high', CLAUDE_PID: '1', CLAUDE_CONFIG_DIR: 'keep' });
  assert.deepEqual(Object.keys(env).sort(), ['CLAUDE_CONFIG_DIR', 'PATH']);
});

describe('parseOutput and classify', () => {
  const sample = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 4200,
    num_turns: 3,
    result: 'done',
    total_cost_usd: 0.0123,
    usage: { input_tokens: 10, output_tokens: 200, cache_read_input_tokens: 15000, cache_creation_input_tokens: 3000 },
    modelUsage: { 'claude-opus-5-5': {} },
    permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'git push' } }],
    structured_output: VALID_ENVELOPE,
  };
  const ok = { timedOut: false, stderr: '' };

  test('reads usage, denials, model ids and the structured envelope', () => {
    const parsed = parseOutput(JSON.stringify(sample));
    assert.equal(parsed.costUsd, 0.0123);
    assert.equal(parsed.numTurns, 3);
    assert.deepEqual(parsed.usage, { inputTokens: 10, outputTokens: 200, cacheReadTokens: 15000, cacheCreationTokens: 3000 });
    assert.deepEqual(parsed.modelIds, ['claude-opus-5-5']);
    assert.deepEqual(parsed.permissionDenials, [{ tool: 'Bash', input: 'git push' }]);
    assert.equal(parsed.envelopeSource, 'structured_output');
    assert.equal(classify(parsed, ok), 'ok');
  });

  test('falls back to an envelope written in the result text', () => {
    const { structured_output: _, ...rest } = sample;
    const asText = parseOutput(JSON.stringify({ ...rest, result: JSON.stringify(VALID_ENVELOPE) }));
    assert.equal(asText.envelopeSource, 'result_json');
    const embedded = parseOutput(JSON.stringify({ ...rest, result: `Here it is:\n${JSON.stringify(VALID_ENVELOPE)}\nBye.` }));
    assert.equal(embedded.envelopeSource, 'result_embedded');
    assert.deepEqual(embedded.envelope, VALID_ENVELOPE);
  });

  test('classifies timeouts, budget stops, usage limits, errors and missing JSON', () => {
    const parsed = parseOutput(JSON.stringify(sample));
    assert.equal(classify(parsed, { timedOut: true, stderr: '' }), 'timeout');
    assert.equal(classify(parseOutput(JSON.stringify({ ...sample, subtype: 'error_max_budget_usd', is_error: true })), ok), 'budget_exceeded');
    assert.equal(classify(parseOutput(JSON.stringify({ ...sample, is_error: true, result: 'Claude usage limit reached. Resets 5pm' })), ok), 'usage_limit');
    assert.equal(classify(parseOutput(JSON.stringify({ ...sample, subtype: 'error_max_turns', is_error: true })), ok), 'error');
    assert.equal(classify(parseOutput('not json'), ok), 'no_json');
  });
});

describe('envelope', () => {
  test('a complete envelope is valid', () => {
    assert.deepEqual(envelopeProblems(VALID_ENVELOPE), []);
  });

  test('empty limits, bad enums and extra fields are rejected', () => {
    const problems = envelopeProblems({ ...VALID_ENVELOPE, limits: [], status: 'done', extra: 1 });
    assert.ok(problems.some((p) => p.startsWith('limits')));
    assert.ok(problems.some((p) => p.startsWith('status')));
    assert.ok(problems.some((p) => p.includes('unexpected field extra')));
  });
});

describe('runProcess', () => {
  test('kills the whole process tree when the timeout fires', async () => {
    // The child starts a grandchild that would live for a minute, prints its pid, then waits too.
    const script = [
      "const { spawn } = require('node:child_process');",
      "const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });",
      'console.log(g.pid);',
      'setTimeout(() => {}, 60000);',
    ].join('\n');
    const result = await runProcess(process.execPath, ['-e', script], { cwd: '.', timeoutMs: 1500 });
    assert.equal(result.timedOut, true);
    assert.ok(result.durationMs < 15_000, `took ${result.durationMs} ms`);

    const grandchild = Number(result.stdout.trim());
    assert.ok(grandchild > 0, 'the child printed the pid of its own child');
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.throws(() => process.kill(grandchild, 0), 'the grandchild must be gone too');
  });

  test('passes stdin and returns the exit code', async () => {
    const result = await runProcess(process.execPath, ['-e', "process.stdin.on('data', d => process.stdout.write(String(d).toUpperCase())); process.stdin.on('end', () => process.exit(3))"], {
      cwd: '.',
      input: 'hola',
      timeoutMs: 10_000,
    });
    assert.equal(result.stdout, 'HOLA');
    assert.equal(result.exitCode, 3);
    assert.equal(result.timedOut, false);
  });
});

test('the fake provider records requests and returns a valid envelope', async () => {
  const provider = new FakeProvider(() => ({ costUsd: 0.5 }));
  const outcome = await provider.run(request());
  assert.equal(provider.requests.length, 1);
  assert.equal(outcome.costUsd, 0.5);
  assert.deepEqual(envelopeProblems(outcome.envelope), []);
});
