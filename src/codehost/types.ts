// Code hosts (WP-ADR-052): where a team keeps its merge requests and its pipelines. A project may
// declare one. The harness reads a merge request to test exactly its head commit, reads the jobs of
// that commit to keep their artifacts with its evidence, and writes on the merge request only when the
// profile says so. Hosts sit behind one interface: GitLab first. The profile carries no credential.

export const CODE_HOST_KINDS = ['gitlab'] as const;
export type CodeHostKind = (typeof CODE_HOST_KINDS)[number];

export interface CodeHostProfile {
  kind: CodeHostKind;
  /** Base URL of the server. Plain http is accepted only for a loopback address. */
  url: string;
  /** The project there: its path (group/app) or its numeric id. */
  project: string;
  /** Name of the secret with the access token of the API (WP-ADR-043). Default GITLAB_API_TOKEN. */
  secret?: string;
  /**
   * What the harness writes on a merge request it tested. `comment`: the verdict of each QA run, as
   * one comment. Default `none`: nothing is ever written there.
   */
  feedback?: 'none' | 'comment';
  /** The template of that comment. Default: the one shipped with the harness. */
  feedbackTemplate?: string;
  /** CI jobs, by name, whose artifacts join the evidence of the QA of a merge request. */
  artifacts?: { jobs: string[]; maxMegabytes?: number };
  /** Which merge requests get their QA queued without a person asking (WP-ADR-053). Without it, none does. */
  intake?: IntakeSettings;
}

export interface IntakeSettings {
  /**
   * Name of the secret the host signs its events with. A signing token (whsec_...) is checked as a
   * signature over the body and its date; any other value is compared with the token the host sends.
   * Without it, events of this project are refused.
   */
  webhookSecret?: string;
  /** The harness asks the host for its open merge requests: for a machine the host cannot reach. Default false. */
  poll?: boolean;
  /** Draft merge requests too. Default false: a draft says it is not ready. */
  drafts?: boolean;
  /** Only merge requests that carry this label. */
  label?: string;
  /** The queue class of what is queued this way (WP-ADR-049). Default: the project's. */
  queueClass?: string;
}

export const DEFAULT_CODE_HOST_SECRET: Record<CodeHostKind, string> = { gitlab: 'GITLAB_API_TOKEN' };
export const DEFAULT_ARTIFACT_MEGABYTES = 50;

export interface MergeRequest {
  iid: number;
  title: string;
  /** opened, closed, merged or locked. */
  state: string;
  draft: boolean;
  sourceBranch: string;
  targetBranch: string;
  /** Head of the source branch as the host has it now. */
  headSha: string;
  url: string;
  /** False when the source branch lives in another project: a fork. */
  sameProject: boolean;
  labels: string[];
}

export interface CiJob {
  id: number;
  name: string;
  stage: string;
  status: string;
  pipelineId: number;
  /** Size of its artifacts archive; null when it kept none. */
  artifactsBytes: number | null;
  url: string;
}

/** What the server says about the configuration, read without writing anything. */
export interface CodeHostProbe {
  user: string;
  project: { id: string; name: string; url: string };
}

export interface CodeHost {
  readonly kind: string;
  /** null when the project has no such merge request. */
  mergeRequest(iid: number): Promise<MergeRequest | null>;
  /** The open merge requests into a branch, the most recently changed first. */
  openMergeRequests(targetBranch: string): Promise<MergeRequest[]>;
  changedFiles(iid: number): Promise<string[]>;
  /** The jobs of the newest pipeline of a commit; none when it has no pipeline. */
  jobs(sha: string): Promise<CiJob[]>;
  /** The artifacts archive of a job, by its id and never by a branch; null when it kept none. Refused above `maxBytes`. */
  artifacts(jobId: number, maxBytes: number): Promise<Buffer | null>;
  /** Writes one comment on a merge request and returns its address. */
  comment(mergeRequest: Pick<MergeRequest, 'iid' | 'url'>, text: string): Promise<{ url: string }>;
  /** The ref the head of a merge request is fetched from. */
  headRef(iid: number): string;
  probe(): Promise<CodeHostProbe>;
}

export class CodeHostError extends Error {
  override name = 'CodeHostError';
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** Everything wrong with the codeHost block of a profile, in words a person can act on. Empty when it can be used. */
export function codeHostProfileProblems(value: unknown): string[] {
  if (!isRecord(value) || !CODE_HOST_KINDS.includes(value.kind as CodeHostKind) || !isText(value.url) || !isText(value.project)) {
    return [`codeHost needs kind (${CODE_HOST_KINDS.join(' or ')}), url and project (its path, as group/app, or its numeric id)`];
  }
  const problems: string[] = [];
  if (!/^https:\/\//i.test(value.url) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/i.test(value.url)) problems.push('codeHost.url must be https (plain http only for a loopback address)');
  if (value.secret !== undefined && !(typeof value.secret === 'string' && /^[A-Z][A-Z0-9_]*$/.test(value.secret))) problems.push('codeHost.secret is the name of a secret: capital letters, digits and underscores');
  if (value.feedback !== undefined && value.feedback !== 'none' && value.feedback !== 'comment') problems.push('codeHost.feedback is none (nothing is written on a merge request) or comment (the verdict of each QA run)');
  if (value.feedbackTemplate !== undefined && !isText(value.feedbackTemplate)) problems.push('codeHost.feedbackTemplate is the file with the text of the comment');
  if (value.artifacts !== undefined) {
    const artifacts = value.artifacts;
    const jobsOk = isRecord(artifacts) && Array.isArray(artifacts.jobs) && artifacts.jobs.length > 0 && artifacts.jobs.every(isText);
    const sizeOk = isRecord(artifacts) && (artifacts.maxMegabytes === undefined || (typeof artifacts.maxMegabytes === 'number' && artifacts.maxMegabytes > 0 && artifacts.maxMegabytes <= 500));
    if (!jobsOk || !sizeOk) problems.push('codeHost.artifacts is { jobs, maxMegabytes? }: the names of the CI jobs whose artifacts to keep, and the size limit of each (up to 500)');
  }
  if (value.intake !== undefined) {
    const intake = value.intake;
    if (!isRecord(intake)) problems.push('codeHost.intake is { webhookSecret?, poll?, drafts?, label?, queueClass? }');
    else {
      if (intake.webhookSecret !== undefined && !(typeof intake.webhookSecret === 'string' && /^[A-Z][A-Z0-9_]*$/.test(intake.webhookSecret))) problems.push('codeHost.intake.webhookSecret is the name of a secret: capital letters, digits and underscores');
      if ((intake.poll !== undefined && typeof intake.poll !== 'boolean') || (intake.drafts !== undefined && typeof intake.drafts !== 'boolean')) problems.push('codeHost.intake.poll and codeHost.intake.drafts are true or false');
      if ((intake.label !== undefined && !isText(intake.label)) || (intake.queueClass !== undefined && !isText(intake.queueClass))) problems.push('codeHost.intake.label and codeHost.intake.queueClass are texts');
      if (intake.webhookSecret === undefined && intake.poll !== true) problems.push('codeHost.intake needs webhookSecret (the host tells the harness) or poll: true (the harness asks the host)');
    }
  }
  return problems;
}
