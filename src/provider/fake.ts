// A provider that runs no model: for tests and for dry runs of the measurement script.
import type { ResultEnvelope } from './envelope.ts';
import type { Provider, RunOutcome, RunRequest } from './types.ts';

export type FakeBehavior = (request: RunRequest) => Partial<RunOutcome> | Promise<Partial<RunOutcome>>;

export const VALID_ENVELOPE: ResultEnvelope = {
  status: 'complete',
  confidence: 'high',
  validation: 'not_verifiable',
  summary: 'Fake run: no model was called.',
  deliverables: [],
  findings: [],
  limits: ['fake provider: nothing was analyzed'],
};

export class FakeProvider implements Provider {
  readonly name = 'fake';
  readonly requests: RunRequest[] = [];
  private readonly behavior: FakeBehavior;

  constructor(behavior: FakeBehavior = () => ({})) {
    this.behavior = behavior;
  }

  async run(request: RunRequest): Promise<RunOutcome> {
    this.requests.push(request);
    const overrides = await this.behavior(request);
    return {
      status: 'ok',
      exitCode: 0,
      durationMs: 1,
      providerDurationMs: 1,
      subtype: 'success',
      numTurns: 1,
      costUsd: 0,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
      modelIds: ['fake'],
      permissionDenials: [],
      envelope: VALID_ENVELOPE,
      envelopeSource: 'structured_output',
      envelopeProblems: [],
      errorText: null,
      details: {},
      guard: request.guard ? { decisions: 1, denied: [] } : null,
      rawPath: '',
      ...overrides,
    };
  }
}
