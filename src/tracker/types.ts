// Issue trackers (WP-ADR-031): where the team of a project registers product bugs. The harness is the
// primary record of a finding; a tracker receives a ticket only after a person approved its exact
// text. Trackers sit behind one interface (search, create, read the status): Redmine and Jira
// (WP-ADR-051). The harness never edits nor closes a ticket.

export const DRAFT_PRIORITIES = ['low', 'normal', 'high', 'urgent', 'immediate'] as const;
export type DraftPriority = (typeof DRAFT_PRIORITIES)[number];

export const TRACKER_KINDS = ['redmine', 'jira'] as const;
export type TrackerKind = (typeof TRACKER_KINDS)[number];

/** What a project profile declares about its tracker. It carries no credential. */
export interface TrackerProfile {
  kind: TrackerKind;
  /** Base URL of the server. Plain http is accepted only for a loopback address. */
  url: string;
  /** Project of the tracker: its identifier or numeric id in Redmine, its key in Jira. */
  project: string;
  /** Id of the issue type for a product bug (the "tracker" of Redmine, the issue type of Jira). */
  issueType: number;
  /** Module name that starts the subject of every ticket, as the team's template asks. Default: the project id. */
  module?: string;
  /** Priority ids of this server, when they are not the stock ones of the tracker. */
  priorities?: Partial<Record<DraftPriority, number>>;
  /** Name of the secret with the credential (WP-ADR-043). Default: REDMINE_API_KEY, or JIRA_API_TOKEN. */
  secret?: string;
  /**
   * Jira only: the account the token belongs to. Jira Cloud signs with the account and its API token;
   * without it the token is sent on its own, as Data Center takes a personal access token.
   */
  user?: string;
  /** Jira only: which product answers. Default: cloud for an atlassian.net address, datacenter otherwise. */
  deployment?: 'cloud' | 'datacenter';
}

/** The secret a tracker signs with when its profile names none. */
export const DEFAULT_TRACKER_SECRET: Record<TrackerKind, string> = { redmine: 'REDMINE_API_KEY', jira: 'JIRA_API_TOKEN' };
export const JIRA_PROJECT_KEY = /^[A-Z][A-Z0-9_]+$/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** Everything wrong with the tracker block of a profile, in words a person can act on. Empty when it can be used. */
export function trackerProfileProblems(value: unknown): string[] {
  if (!isRecord(value) || !TRACKER_KINDS.includes(value.kind as TrackerKind) || !isText(value.url) || !isText(value.project) || !Number.isInteger(value.issueType)) {
    return [`tracker needs kind (${TRACKER_KINDS.join(' or ')}), url, project and issueType (a number)`];
  }
  const problems: string[] = [];
  if (value.priorities !== undefined && !(isRecord(value.priorities) && Object.entries(value.priorities).every(([name, id]) => DRAFT_PRIORITIES.includes(name as DraftPriority) && Number.isInteger(id)))) {
    problems.push(`tracker.priorities maps ${DRAFT_PRIORITIES.join(', ')} to the ids of the server`);
  }
  if (value.secret !== undefined && !(typeof value.secret === 'string' && /^[A-Z][A-Z0-9_]*$/.test(value.secret))) problems.push('tracker.secret is the name of a secret: capital letters, digits and underscores');
  if (value.kind === 'jira') {
    if (!JIRA_PROJECT_KEY.test(value.project)) problems.push('tracker.project is the key of the Jira project, in capital letters (as in KEY-123)');
    if (value.user !== undefined && !isText(value.user)) problems.push('tracker.user is the account the Jira token belongs to');
    if (value.deployment !== undefined && value.deployment !== 'cloud' && value.deployment !== 'datacenter') problems.push('tracker.deployment is cloud or datacenter');
  } else if (value.user !== undefined || value.deployment !== undefined) {
    problems.push('tracker.user and tracker.deployment apply to Jira only');
  }
  return problems;
}

/** The text a person approves and the tracker receives, nothing else. */
export interface TicketDraft {
  subject: string;
  priority: DraftPriority;
  description: string;
}

export interface TicketAttachment {
  filename: string;
  content: Buffer;
}

export interface TrackerIssue {
  id: string;
  url: string;
  subject: string;
  status: string;
  closed: boolean;
}

/** What the server says about the configuration, read without writing anything. */
export interface TrackerProbe {
  user: string;
  project: { id: string; name: string };
  /** Name of the configured issue type in that project; null when the project does not offer it. */
  issueType: string | null;
}

export interface TrackerAdapter {
  readonly kind: string;
  /** Issues of the project, open or closed, whose subject contains the text. */
  search(text: string): Promise<TrackerIssue[]>;
  create(draft: TicketDraft, attachments: TicketAttachment[]): Promise<TrackerIssue>;
  /** null when the tracker has no such issue. */
  status(id: string): Promise<TrackerIssue | null>;
  probe(): Promise<TrackerProbe>;
}

export class TrackerError extends Error {
  override name = 'TrackerError';
}

/** The part of a tracker profile an approval is bound to: where the ticket would go. */
export type TrackerTarget = Pick<TrackerProfile, 'kind' | 'url' | 'project' | 'issueType'>;

export const targetOf = (profile: TrackerProfile): TrackerTarget => ({ kind: profile.kind, url: profile.url.replace(/\/+$/, ''), project: profile.project, issueType: profile.issueType });

export const sameTarget = (a: TrackerTarget, b: TrackerTarget): boolean => a.kind === b.kind && a.url === b.url && a.project === b.project && a.issueType === b.issueType;
