// Issue trackers (WP-ADR-031): where the team of a project registers product bugs. The harness is the
// primary record of a finding; a tracker receives a ticket only after a person approved its exact
// text. Trackers sit behind one interface (search, create, read the status): Redmine first, because
// Murano V3 uses it. The harness never edits nor closes a ticket.

export const DRAFT_PRIORITIES = ['low', 'normal', 'high', 'urgent', 'immediate'] as const;
export type DraftPriority = (typeof DRAFT_PRIORITIES)[number];

/** What a project profile declares about its tracker. It carries no credential. */
export interface TrackerProfile {
  kind: 'redmine';
  /** Base URL of the server. Plain http is accepted only for a loopback address. */
  url: string;
  /** Project of the tracker: its identifier or its numeric id. */
  project: string;
  /** Id of the issue type for a product bug (the "tracker" of Redmine, such as Errores). */
  issueType: number;
  /** Module name that starts the subject of every ticket, as the team's template asks. Default: the project id. */
  module?: string;
  /** Priority ids of this server, when they are not the stock ones of the tracker. */
  priorities?: Partial<Record<DraftPriority, number>>;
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
