// The screen of the harness (WP-ADR-048). Everything it shows comes from the API of this machine, and
// every text that an agent or a test suite wrote is put on the page as text, never as markup.
import { STRINGS } from './strings.js';

const API = '/api/v1';
const OPEN_STATUSES = ['queued', 'leased', 'running', 'waiting_dependency', 'awaiting_approval', 'blocked', 'retry_scheduled'];
const VIEWS = ['desk', 'pool', 'environments', 'activity'];
const POLL_MS = 5000;

const store = {
  get(key) {
    try {
      return sessionStorage.getItem(key) ?? localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value, keep) {
    try {
      (keep ? localStorage : sessionStorage).setItem(key, value);
    } catch {
      // Storage is off: the value lives for this page only.
    }
  },
  drop(key) {
    try {
      sessionStorage.removeItem(key);
      localStorage.removeItem(key);
    } catch {
      // Nothing to forget.
    }
  },
};

const state = {
  token: null,
  lang: 'en',
  view: 'desk',
  poolFilter: 'open',
  lastEvent: -1,
  /** False when the server only shows: then the screen offers no action. */
  canAct: true,
  projects: [],
  /** The last event the floor was drawn for: it keeps moving while the person writes. */
  floorEvent: -1,
  /** Decisions taken in this visit: they stay on the desk until the person is done with them. */
  settled: [],
  /** The steps of the deployment requests claimed in this visit, by request. */
  steps: new Map(),
  /** The environments whose history is open. */
  openEnvironments: new Set(),
  timer: null,
};

// --- words -------------------------------------------------------------------------------------

function t(key, values = {}) {
  const text = STRINGS[state.lang]?.[key] ?? STRINGS.en[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (whole, name) => (name in values ? String(values[name]) : whole));
}

function applyWords() {
  document.documentElement.lang = state.lang;
  for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
  const dark = document.documentElement.dataset.theme === 'dark';
  document.getElementById('theme').textContent = t(dark ? 'tool.theme.light' : 'tool.theme.dark');
  document.getElementById('language').value = state.lang;
}

// --- page building -----------------------------------------------------------------------------

/** An element with properties and children. Strings become text nodes: nothing is parsed as HTML. */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (name === 'class') node.className = value;
    else if (name === 'dataset') Object.assign(node.dataset, value);
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (name in node && typeof value !== 'string') node[name] = value;
    else node.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** Replaces what a node holds. Like h(), it takes lists and skips what is absent. */
function fill(node, ...children) {
  const nodes = children.flat(Infinity).filter((child) => child !== undefined && child !== null && child !== false);
  node.replaceChildren(...nodes.map((child) => (child instanceof Node ? child : document.createTextNode(String(child)))));
  return node;
}

const short = (sha) => (typeof sha === 'string' ? sha.slice(0, 12) : '');
const code = (text) => h('code', {}, text);

function ago(iso) {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';
  const minutes = Math.floor((Date.now() - then) / 60000);
  if (minutes < 1) return t('time.now');
  if (minutes < 60) return t('time.minutes', { n: minutes });
  if (minutes < 60 * 24) return t('time.hours', { n: Math.floor(minutes / 60) });
  return t('time.days', { n: Math.floor(minutes / (60 * 24)) });
}

/** Seconds as a person reads them: 42 s, 3 min 05 s, 1 h 12 min. */
function span(seconds) {
  const whole = Math.round(seconds);
  if (whole < 60) return seconds > 0 && seconds < 10 && whole !== seconds ? `${seconds.toFixed(1)} s` : `${whole} s`;
  if (whole < 3600) return `${Math.floor(whole / 60)} min ${String(whole % 60).padStart(2, '0')} s`;
  return `${Math.floor(whole / 3600)} h ${String(Math.floor((whole % 3600) / 60)).padStart(2, '0')} min`;
}

/** The queue class of an item as it reads in a list: its name and priority, or the priority alone. */
const classWord = (item) => (item.queueClass ? `${item.queueClass} ${item.priority}` : item.priority);

const clock = (iso) => new Date(iso).toLocaleString(state.lang, { dateStyle: 'short', timeStyle: 'short' });

/** The tone of a status: it picks the mark next to the word, so colour is never the only signal. */
function toneOf(status, verdict) {
  if (verdict === 'PASSED' || verdict === 'PASSED_WITH_WARNINGS' || status === 'AVAILABLE' || status === 'alive') return 'go';
  if (verdict === 'FAILED' || status === 'failed' || status === 'dead_letter') return 'stop';
  if (['blocked', 'retry_scheduled', 'QUARANTINED', 'silent', 'stopping'].includes(status) || ['BLOCKED', 'INFRA_FAILURE', 'NEEDS_REVIEW'].includes(verdict)) return 'hold';
  if (['running', 'leased', 'DEPLOYING', 'TESTING', 'VERIFYING', 'RESTORING', 'RESERVED', 'READY', 'COLLECTING', 'RELEASING'].includes(status)) return 'run';
  return 'idle';
}

function statusWord(item) {
  const waitsForPerson = item.pool === 'human' && item.status === 'queued';
  const word = waitsForPerson ? t('status.awaiting_approval') : t(`status.${item.status}`);
  // The verdict is added only when it says more than the status already does.
  const verdict = item.verdict && item.verdict.toLowerCase() !== item.status ? item.verdict : null;
  return h('span', { class: 'status', dataset: { tone: waitsForPerson ? 'you' : toneOf(item.status, item.verdict) } }, verdict ? `${word}, ${verdict}` : word);
}

const plainStatus = (word, status) => h('span', { class: 'status', dataset: { tone: toneOf(status) } }, word);

function announce(text) {
  document.getElementById('announce').textContent = text;
}

// --- the API -----------------------------------------------------------------------------------

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(path, body) {
  let response;
  try {
    response = await fetch(`${API}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${state.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(0, t('signin.unreachable'));
  }
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    // The token stopped being good, whatever the person was doing: back to asking for it.
    forgetToken();
    showSignin(t('signin.wrong'));
    throw new ApiError(401, t('signin.wrong'));
  }
  if (!response.ok) throw new ApiError(response.status, data.error ?? `HTTP ${response.status}`);
  return data;
}

// --- signing in --------------------------------------------------------------------------------

function showSignin(problem) {
  document.getElementById('layout').hidden = true;
  document.getElementById('signout').hidden = true;
  document.getElementById('signin').hidden = false;
  const note = document.getElementById('signin-problem');
  note.hidden = !problem;
  note.textContent = problem ?? '';
  document.getElementById('token').focus();
}

function forgetToken() {
  state.token = null;
  store.drop('workpool.token');
  clearInterval(state.timer);
}

async function open(token, keep) {
  state.token = token.trim();
  try {
    await api('/summary');
  } catch (error) {
    const wrong = error.status === 401;
    state.token = wrong ? null : state.token;
    return showSignin(error.message);
  }
  store.set('workpool.token', state.token, keep);
  document.getElementById('signin').hidden = true;
  document.getElementById('layout').hidden = false;
  document.getElementById('signout').hidden = false;
  document.getElementById('token').value = '';
  await refresh(true);
  clearInterval(state.timer);
  state.timer = setInterval(() => refresh(false), POLL_MS);
}

// --- decisions ---------------------------------------------------------------------------------

/** True while the person is in the middle of something a redraw would wipe out. */
function busy() {
  const active = document.activeElement;
  if (document.querySelector('main .confirm')) return true;
  if (active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) && active.closest('main')) return true;
  return [...document.querySelectorAll('main textarea, main input[type="text"]')].some((field) => field.value.trim() !== '');
}

function closeConfirm(ticket) {
  ticket.querySelector('.confirm')?.remove();
  for (const button of ticket.querySelectorAll('.actions button')) button.disabled = false;
}

/**
 * The second step of a decision: what it does, in words, then a button that names it. Nothing is
 * sent before that button. `fields` are the inputs it needs; `mustTick` is a box that has to be
 * ticked first, for what cannot be undone.
 */
function confirmBox(ticket, options) {
  closeConfirm(ticket);
  for (const button of ticket.querySelectorAll('.actions button:not(.quiet)')) button.disabled = true;
  const problem = h('p', { class: 'problem', role: 'alert', hidden: true });
  const submit = h('button', { type: 'submit', class: options.decision === 'reject' ? 'stop' : 'go' }, options.submitLabel);
  const tick = options.mustTick ? h('input', { type: 'checkbox', required: true }) : null;
  const sync = () => {
    submit.disabled = Boolean(tick && !tick.checked);
  };
  tick?.addEventListener('change', sync);
  const form = h('form', { class: 'confirm', dataset: { decision: options.decision } },
    h('p', {}, options.says),
    options.fields ?? [],
    tick ? h('label', { class: 'check' }, tick, h('span', {}, options.mustTick)) : null,
    h('div', { class: 'actions' }, submit, h('button', { type: 'button', class: 'plain', onclick: () => closeConfirm(ticket) }, t('action.cancel'))),
    problem,
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    problem.hidden = true;
    try {
      await options.send(form);
    } catch (error) {
      problem.textContent = t('error.generic', { message: error.message });
      problem.hidden = false;
      sync();
    }
  });
  sync();
  ticket.append(form);
  (form.querySelector('textarea, input[type="text"]') ?? tick ?? submit).focus();
}

function noteField(label, required) {
  const id = `note-${Math.random().toString(36).slice(2)}`;
  return h('div', { class: 'field' }, h('label', { for: id }, label), h('textarea', { id, name: 'note', required }));
}

/** Where an entry of the knowledge base goes, in one line: the folder or the server, and the tool when there is one. */
const baseWords = (target) => (target.tool ? `${target.where} (${target.tool})` : target.where);

function approveSays(approval) {
  const subject = approval.subject ?? {};
  switch (approval.kind) {
    case 'ticket':
      return t('confirm.approve.ticket', { tracker: `${approval.ticket.tracker.kind} (${approval.ticket.tracker.url})`, project: approval.ticket.tracker.project });
    case 'knowledge':
      return t('confirm.approve.knowledge', { where: baseWords(approval.knowledge.target) });
    case 'delivery':
      return t('confirm.approve.delivery', { branch: approval.delivery?.branch ?? subject.branch ?? '' });
    case 'spec':
      return t('confirm.approve.spec');
    case 'suite':
      return t('confirm.approve.suite');
    default:
      return t('confirm.approve.change', { commit: short(subject.commit), branch: subject.branch ?? '' });
  }
}

function askApprove(ticket, approval) {
  confirmBox(ticket, {
    decision: 'approve',
    says: approveSays(approval),
    fields: noteField(t('confirm.note.optional'), false),
    mustTick: approval.kind === 'ticket' || approval.kind === 'knowledge' ? t('confirm.read.ticket') : approval.kind === 'delivery' ? t('confirm.read.delivery') : null,
    submitLabel: approval.kind === 'ticket' ? t('confirm.submit.ticket') : approval.kind === 'knowledge' ? t('confirm.submit.knowledge') : t('confirm.submit.approve'),
    send: async (form) => settle(approval, await api(`/approvals/${encodeURIComponent(approval.id)}/approve`, { note: form.elements.note.value })),
  });
}

function askReject(ticket, approval) {
  const revise = approval.kind === 'spec' ? h('input', { type: 'checkbox', name: 'revise' }) : null;
  confirmBox(ticket, {
    decision: 'reject',
    says: t('confirm.reject'),
    fields: [noteField(t('confirm.note.required'), true), revise ? h('label', { class: 'check' }, revise, h('span', {}, t('confirm.revise'))) : null],
    submitLabel: t('confirm.submit.reject'),
    send: async (form) => settle(approval, await api(`/approvals/${encodeURIComponent(approval.id)}/reject`, { note: form.elements.note.value, revise: Boolean(revise?.checked) })),
  });
}

async function settle(approval, result) {
  state.settled.unshift({ approval, result });
  announce(t(result.decision === 'approved' ? 'result.approved' : 'result.rejected'));
  await refresh(true);
}

function copyButton(text) {
  const button = h('button', { type: 'button', class: 'plain' }, t('action.copy'));
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = t('action.copied');
    } catch {
      button.textContent = t('action.copy');
    }
  });
  return button;
}

const command = (line) => h('div', { class: 'command' }, code(line), copyButton(line));

/** An address becomes a link only when it is a web address; anything else is shown as text. */
const webLink = (url) => (/^https?:\/\//i.test(String(url)) ? h('a', { href: url, rel: 'noreferrer noopener', target: '_blank' }, url) : code(String(url)));

function settledTicket({ approval, result }, index) {
  const approved = result.decision === 'approved';
  return h('article', { class: 'ticket', dataset: { settled: true } },
    h('p', { class: 'ticket-kind' }, `${t(`kind.${approval.kind}`)}, ${approval.projectId}`),
    h('h3', {}, approval.ticket?.subject ?? approval.knowledge?.title ?? approval.goal),
    h('div', { class: 'outcome' },
      h('p', { class: 'outcome-word', dataset: { decision: result.decision } }, t(approved ? 'result.approved' : 'result.rejected')),
      result.mergeCommand ? [h('p', {}, t('result.merge')), command(result.mergeCommand)] : null,
      result.push ? [h('p', {}, t('result.push')), command(result.push)] : null,
      result.issue ? h('p', {}, t(result.issue.created ? 'result.issue.created' : 'result.issue.linked', { id: result.issue.id }), ' ', webLink(result.issue.url)) : null,
      result.entry ? h('p', {}, t(result.entry.created ? 'result.entry.created' : 'result.entry.found'), ' ', code(result.entry.ref)) : null,
      (result.queued ?? []).length > 0 ? [h('p', {}, t('result.queued')), h('ul', {}, result.queued.map((next) => h('li', {}, itemLink(next.id), ` ${next.description}`)))] : null,
      (result.notices ?? []).map((notice) => h('p', { class: 'notice' }, notice)),
    ),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'plain', onclick: () => { state.settled.splice(index, 1); refresh(true); } }, t('drawer.close'))),
  );
}

function approvalTicket(approval) {
  const subject = approval.subject;
  const ticket = h('article', { class: 'ticket' });
  const facts = [
    [t('ticket.project'), approval.projectId],
    approval.kind === 'ticket' ? [t('ticket.goal'), approval.goal] : null,
    approval.ticket ? [t('ticket.tracker'), `${approval.ticket.tracker.kind}, ${approval.ticket.tracker.url}, ${approval.ticket.tracker.project}`] : null,
    approval.knowledge ? [t('ticket.tracker'), baseWords(approval.knowledge.target)] : null,
    approval.ticket ? [t('ticket.priority'), approval.ticket.priority] : null,
    approval.ticket?.attachments.length ? [t('ticket.attachments'), approval.ticket.attachments.join(', ')] : null,
    subject ? [t('ticket.branch'), subject.branch] : null,
    subject ? [t('ticket.commit'), code(short(subject.commit))] : null,
    approval.note ? [t('ticket.checked'), approval.note] : null,
    approval.queueClass ? [t('col.class'), classWord(approval)] : null,
    [t('ticket.since'), ago(approval.createdAt)],
  ].filter(Boolean);
  ticket.append(
    h('p', { class: 'ticket-kind' }, t(`kind.${approval.kind}`)),
    h('h3', {}, approval.ticket?.subject ?? approval.knowledge?.title ?? approval.goal),
    h('dl', { class: 'facts' }, facts.map(([name, value]) => [h('dt', {}, name), h('dd', {}, value)])),
    h('div', { class: 'actions' },
      state.canAct ? h('button', { type: 'button', class: 'go', onclick: () => askApprove(ticket, approval) }, t('action.approve')) : null,
      state.canAct ? h('button', { type: 'button', class: 'stop', onclick: () => askReject(ticket, approval) }, t('action.reject')) : null,
      h('span', { class: 'reading' },
        approval.ticket || approval.knowledge ? h('button', { type: 'button', class: 'quiet', onclick: (event) => openDraft(approval, event.currentTarget) }, t('action.draft')) : null,
        subject ? h('button', { type: 'button', class: 'quiet', onclick: (event) => openDiff(approval, event.currentTarget) }, t('action.diff')) : null,
        h('button', { type: 'button', class: 'quiet', onclick: (event) => openItem(approval.id, event.currentTarget) }, t('action.chain')),
      ),
    ),
  );
  return ticket;
}

function deploymentTicket(request) {
  const ticket = h('article', { class: 'ticket' });
  const title = t(request.purpose === 'candidate' ? 'deploy.candidate' : 'deploy.restore', { commit: short(request.commit), environment: request.resourceId });
  // The steps of a claimed request stay on the ticket through every redraw of this visit.
  const known = state.steps.get(request.id);
  const steps = h('div', { hidden: !known }, known ? [h('h3', {}, t('deploy.steps')), h('pre', { class: 'wrap' }, known)] : null);
  const report = (verb, submitKey, needsCommit) => () => confirmBox(ticket, {
    decision: verb === 'done' ? 'approve' : 'reject',
    says: t(`deploy.says.${verb}`, { environment: request.resourceId }),
    fields: [
      needsCommit ? h('div', { class: 'field' }, h('label', { for: `commit-${request.id}` }, t('deploy.commit')), h('input', { type: 'text', id: `commit-${request.id}`, name: 'commit', required: true, value: request.commit, spellcheck: 'false' })) : null,
      noteField(t('deploy.note'), verb !== 'done'),
    ],
    submitLabel: t(submitKey),
    send: async (form) => {
      const result = await api(`/deployments/${encodeURIComponent(request.id)}/${verb}`, { note: form.elements.note.value, ...(needsCommit ? { commit: form.elements.commit.value } : {}) });
      state.steps.delete(request.id);
      announce(result.next ?? title);
      await refresh(true);
    },
  });
  ticket.append(
    h('p', { class: 'ticket-kind' }, request.projectId),
    h('h3', {}, title),
    h('dl', { class: 'facts' },
      h('dt', {}, t('deploy.for', { item: '' }).trim()), h('dd', {}, itemLink(request.qaItem)),
      h('dt', {}, t('env.url')), h('dd', {}, request.url),
      h('dt', {}, t('col.status')), h('dd', {}, request.claimedBy ? `${t('deploy.claimed', { who: request.claimedBy, until: clock(request.until) })}${request.overdue ? `, ${t('deploy.overdue')}` : ''}` : t('deploy.waiting')),
    ),
    steps,
    !state.canAct ? null : h('div', { class: 'actions' },
      request.claimedBy ? null : h('button', {
        type: 'button', class: 'primary', onclick: async (event) => {
          const button = event.currentTarget;
          button.disabled = true;
          try {
            const claim = await api(`/deployments/${encodeURIComponent(request.id)}/claim`, {});
            if (claim.claimed) {
              state.steps.set(request.id, claim.steps);
              await refresh(true);
              return;
            }
            fill(steps, h('p', { class: 'problem', role: 'alert' }, claim.reason));
            steps.hidden = false;
            button.disabled = false;
          } catch (error) {
            fill(steps, h('p', { class: 'problem', role: 'alert' }, t('error.generic', { message: error.message })));
            steps.hidden = false;
            button.disabled = false;
          }
        },
      }, t('deploy.claim')),
      h('button', { type: 'button', class: 'plain', onclick: report('done', 'deploy.submit.done', true) }, t('deploy.done')),
      h('button', { type: 'button', class: 'plain', onclick: report('failed', 'deploy.submit.failed', false) }, t('deploy.failed')),
      request.purpose === 'candidate' && !request.claimedBy ? h('button', { type: 'button', class: 'stop', onclick: report('cancel', 'deploy.submit.cancel', false) }, t('deploy.cancel')) : null,
    ),
  );
  return ticket;
}

// --- views -------------------------------------------------------------------------------------

async function renderDesk(main) {
  const inbox = await api('/inbox');
  const waiting = inbox.approvals.length + inbox.deployments.length;
  fill(main,
    h('h2', {}, t('desk.title')),
    state.settled.map(settledTicket),
    inbox.approvals.map(approvalTicket),
    waiting === 0 && state.settled.length === 0 ? h('p', { class: 'empty' }, t('desk.empty')) : null,
    inbox.deployments.length > 0 ? [h('h2', {}, t('desk.deployments')), inbox.deployments.map(deploymentTicket)] : null,
  );
}

function itemLink(id) {
  return h('button', { type: 'button', class: 'linkish code', onclick: (event) => openItem(id, event.currentTarget) }, id);
}

function queueForm() {
  const problem = h('p', { class: 'problem', role: 'alert', hidden: true });
  const done = h('p', { class: 'notice', role: 'status', hidden: true });
  // QA of a merge request is offered only when some project names where its merge requests live.
  const hosted = state.projects.some((entry) => entry.qa && entry.codeHost);
  const type = h('select', { id: 'queue-type', name: 'type' }, h('option', { value: 'dev' }, t('pool.type.dev')), h('option', { value: 'qa' }, t('pool.type.qa')), hosted ? h('option', { value: 'mr' }, t('pool.type.mr')) : null);
  const project = h('select', { id: 'queue-project', name: 'project', required: true });
  const branch = h('input', { type: 'text', id: 'queue-branch', name: 'branch', spellcheck: 'false' });
  const branchField = h('div', { class: 'field', hidden: true }, h('label', { for: 'queue-branch' }, t('pool.branch')), branch);
  const mergeRequest = h('input', { type: 'number', id: 'queue-mr', name: 'mr', min: '1', step: '1', inputmode: 'numeric' });
  const mergeRequestField = h('div', { class: 'field', hidden: true }, h('label', { for: 'queue-mr' }, t('pool.mr')), mergeRequest);
  const goal = h('textarea', { id: 'queue-goal', name: 'goal', required: true });
  const risk = h('select', { id: 'queue-risk', name: 'risk' }, h('option', { value: '' }, t('pool.risk.default')), ['R0', 'R1', 'R2', 'R3'].map((level) => h('option', { value: level }, level)));
  const riskField = h('div', { class: 'field' }, h('label', { for: 'queue-risk' }, t('pool.risk')), risk);
  const queueClass = h('select', { id: 'queue-class', name: 'class' });
  const classesOf = () => {
    const chosen = state.projects.find((entry) => entry.id === project.value);
    const classes = chosen?.queue?.classes ?? [];
    fill(queueClass, classes.map((entry) => h('option', { value: entry.name }, `${entry.name} (${entry.priority})`)));
    if (chosen?.queue?.defaultClass) queueClass.value = chosen.queue.defaultClass;
  };
  project.addEventListener('change', classesOf);
  const goalLabel = h('label', { for: 'queue-goal' }, t('pool.goal.dev'));
  const submit = h('button', { type: 'submit', class: 'primary' }, t('pool.submit.dev'));
  const sync = () => {
    const kind = type.value;
    const qa = kind !== 'dev';
    const usable = state.projects.filter((entry) => !qa || (entry.qa && (kind !== 'mr' || entry.codeHost)));
    fill(project, ...usable.map((entry) => h('option', { value: entry.id }, entry.id)));
    branchField.hidden = kind !== 'qa';
    branch.required = kind === 'qa';
    mergeRequestField.hidden = kind !== 'mr';
    mergeRequest.required = kind === 'mr';
    riskField.hidden = qa;
    // A merge request brings its own title: the goal is only needed to say it another way.
    goal.required = kind !== 'mr';
    goalLabel.textContent = t(kind === 'mr' ? 'pool.goal.mr' : qa ? 'pool.goal.qa' : 'pool.goal.dev');
    submit.textContent = t(qa ? 'pool.submit.qa' : 'pool.submit.dev');
    submit.disabled = usable.length === 0;
    classesOf();
  };
  type.addEventListener('change', sync);
  const form = h('form', { class: 'panel queue-form' },
    h('h3', {}, t('pool.queue')),
    h('div', { class: 'pair' },
      h('div', { class: 'field' }, h('label', { for: 'queue-type' }, t('pool.type')), type),
      h('div', { class: 'field' }, h('label', { for: 'queue-project' }, t('pool.project')), project),
      branchField,
      mergeRequestField,
      riskField,
      h('div', { class: 'field' }, h('label', { for: 'queue-class' }, t('pool.class')), queueClass),
    ),
    h('div', { class: 'field' }, goalLabel, goal),
    h('div', { class: 'actions' }, submit),
    done,
    problem,
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    problem.hidden = true;
    done.hidden = true;
    try {
      const kind = type.value;
      const how = kind === 'qa' ? { branch: branch.value } : kind === 'mr' ? { mr: mergeRequest.value } : risk.value ? { risk: risk.value } : {};
      const queued = await api('/work-items', { type: kind === 'dev' ? 'dev' : 'qa', project: project.value, goal: goal.value, ...(queueClass.value ? { class: queueClass.value } : {}), ...how });
      goal.value = '';
      branch.value = '';
      mergeRequest.value = '';
      done.textContent = t(queued.created === false ? 'pool.already' : 'pool.queued', { id: queued.id });
      done.hidden = false;
      announce(done.textContent);
      await renderPoolTable();
    } catch (error) {
      problem.textContent = t('error.generic', { message: error.message });
      problem.hidden = false;
    }
    submit.disabled = false;
  });
  sync();
  return form;
}

function itemsTable(items) {
  return h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, ['col.item', 'col.what', 'col.project', 'col.class', 'col.status', 'col.updated'].map((key) => h('th', { scope: 'col' }, t(key))))),
    h('tbody', {}, items.map((item) => h('tr', {},
      h('td', { class: 'nowrap' }, itemLink(item.id)),
      h('td', {}, h('strong', {}, item.type === 'approval' ? t(`kind.${item.kind}`) : item.type), ` ${item.goal ?? ''}`),
      h('td', { class: 'nowrap' }, item.projectId),
      h('td', { class: 'nowrap' }, classWord(item)),
      h('td', {}, statusWord(item)),
      h('td', { class: 'nowrap' }, ago(item.updatedAt)),
    ))),
  ));
}

async function renderPoolTable() {
  const holder = document.getElementById('pool-table');
  if (!holder) return;
  const query = state.poolFilter === 'open' ? `?status=${OPEN_STATUSES.join(',')}&limit=200` : '?limit=200';
  const items = await api(`/work-items${query}`);
  fill(holder, items.length > 0 ? itemsTable(items) : h('p', { class: 'empty' }, t('pool.empty')));
}

async function renderPool(main, summary) {
  state.projects = await api('/projects');
  const filter = h('select', { id: 'pool-filter' }, h('option', { value: 'open' }, t('pool.filter.open')), h('option', { value: 'all' }, t('pool.filter.all')));
  filter.value = state.poolFilter;
  filter.addEventListener('change', () => {
    state.poolFilter = filter.value;
    renderPoolTable();
  });
  fill(main,
    h('h2', {}, t('pool.title')),
    state.canAct ? queueForm() : null,
    (summary.uncovered ?? []).map((entry) => h('p', { class: 'warning' }, t('pool.noworker', { count: entry.items, lacking: entry.lacking.join(', ') }))),
    h('div', { class: 'toolbar' }, h('label', { for: 'pool-filter' }, t('pool.filter')), filter),
    h('div', { id: 'pool-table' }),
  );
  await renderPoolTable();
}

async function renderEnvironments(main) {
  const environments = await api('/environments');
  fill(main,
    h('h2', {}, t('env.title')),
    environments.length === 0 ? h('p', { class: 'empty' }, t('env.empty')) : environments.map((env) => {
      const history = h('div', {});
      const showHistory = async () => {
        try {
          fill(history, environmentHistory(await api(`/environments/${encodeURIComponent(env.id)}`)));
        } catch (error) {
          fill(history, h('p', { class: 'problem', role: 'alert' }, t('error.generic', { message: error.message })));
        }
      };
      if (state.openEnvironments.has(env.id)) showHistory();
      return h('section', { class: 'panel' },
        h('h3', {}, env.id),
        h('dl', { class: 'facts' },
          h('dt', {}, t('col.status')), h('dd', {}, plainStatus(env.status, env.status)),
          h('dt', {}, t('col.project')), h('dd', {}, env.projectId),
          h('dt', {}, t('env.url')), h('dd', {}, env.url),
          h('dt', {}, t('env.baseline')), h('dd', {}, env.baselineSha ? code(short(env.baselineSha)) : t('detail.none')),
          h('dt', {}, t('env.deployed')), h('dd', {}, env.deployedSha ? code(short(env.deployedSha)) : t('detail.none')),
          h('dt', {}, t('col.holder')), h('dd', {}, env.lease ? t('env.held', { who: env.lease.holder.id }) : t('env.free')),
        ),
        env.note ? h('p', { class: 'warning' }, env.note, env.noteAt ? ` (${ago(env.noteAt)})` : '') : null,
        // Not when the note above already names that data space: the same thing would be said twice.
        (env.testData ?? []).filter((space) => !(env.note ?? '').includes(space.namespace)).map((space) => h('p', { class: 'warning' }, t('env.data', { namespace: space.namespace, item: space.workItemId, status: t(`data.status.${space.status}`) }))),
        env.status === 'QUARANTINED' ? h('p', {}, t('env.recover', { id: env.id })) : null,
        h('div', { class: 'actions' }, h('button', {
          type: 'button', class: 'plain', onclick: () => {
            if (state.openEnvironments.delete(env.id)) return fill(history);
            state.openEnvironments.add(env.id);
            return showHistory();
          },
        }, t('env.open'))),
        history,
      );
    }),
  );
}

/** What was deployed on an environment and who held it, the latest first. */
function environmentHistory(detail) {
  const head = (keys) => h('thead', {}, h('tr', {}, keys.map((key) => h('th', { scope: 'col' }, t(key)))));
  return [
    h('div', { class: 'table-wrap' }, h('table', {}, h('caption', {}, t('env.history')),
      head(['col.when', 'col.purpose', 'col.commit', 'col.level', 'col.item']),
      h('tbody', {}, detail.deployments.map((deployment) => h('tr', {},
        h('td', { class: 'nowrap' }, clock(deployment.finishedAt)),
        h('td', {}, deployment.purpose),
        h('td', {}, code(short(deployment.commit))),
        h('td', {}, plainStatus(deployment.level, deployment.ok ? 'AVAILABLE' : 'failed')),
        h('td', {}, itemLink(deployment.workItemId)),
      ))),
    )),
    h('div', { class: 'table-wrap' }, h('table', {}, h('caption', {}, t('env.leases')),
      head(['col.when', 'col.holder', 'col.status', 'col.item']),
      h('tbody', {}, detail.leases.map((lease) => h('tr', {},
        h('td', { class: 'nowrap' }, clock(lease.acquiredAt)),
        h('td', {}, lease.holder.id),
        h('td', {}, lease.endReason ?? lease.status),
        h('td', {}, lease.ownerItemId ? itemLink(lease.ownerItemId) : ''),
      ))),
    )),
  ];
}

function eventsTable(events) {
  return h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, ['col.when', 'col.event', 'col.item', 'col.who'].map((key) => h('th', { scope: 'col' }, t(key))))),
    h('tbody', {}, [...events].reverse().map((event) => h('tr', {},
      h('td', { class: 'nowrap' }, clock(event.at)),
      h('td', {}, event.type),
      h('td', { class: 'nowrap' }, event.workItemId ? itemLink(event.workItemId) : (event.resourceId ?? '')),
      h('td', {}, event.actor.id),
    ))),
  ));
}

/** One table per project and kind of item: how many times each stage ran, and how long it takes. */
function timesTables(stages) {
  const groups = new Map();
  for (const row of stages) {
    const key = t('times.of', { project: row.projectId, type: row.itemType });
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups].map(([title, rows]) => h('div', { class: 'table-wrap' }, h('table', { class: 'times' }, h('caption', {}, title),
    h('thead', {}, h('tr', {}, ['col.stage', 'col.times', 'col.median', 'col.p95', 'col.longest', 'col.total'].map((key, index) => h('th', { scope: 'col', class: index > 0 ? 'number' : null }, t(key))))),
    h('tbody', {}, rows.map((row) => h('tr', {},
      h('td', {}, t(`stage.${row.stage}`)),
      h('td', { class: 'number' }, row.runs),
      h('td', { class: 'number' }, span(row.median)),
      h('td', { class: 'number' }, span(row.p95)),
      h('td', { class: 'number' }, span(row.max)),
      h('td', { class: 'number' }, span(row.total)),
    ))),
  )));
}

/** 0.024 as "2.4 %"; nothing to divide by as a dash. */
const share = (value) => (value === null || value === undefined ? '–' : `${(value * 100).toFixed(value > 0 && value < 0.1 ? 1 : 0)} %`);

/**
 * Per project: how often tests fail, how often one is unstable, and how many reworks QA sends back.
 * The tests behind those numbers go under the table, by name: as columns they would not fit.
 */
function qualityTable(projects) {
  const table = h('div', { class: 'table-wrap' }, h('table', { class: 'quality' },
    h('thead', {}, h('tr', {}, ['col.project', 'quality.runs', 'quality.tests', 'quality.failure', 'quality.flaky', 'quality.excused', 'quality.rework'].map((key, index) => h('th', { scope: 'col', class: index > 0 ? 'number' : null }, t(key))))),
    h('tbody', {}, projects.map((row) => h('tr', {},
      h('td', {}, row.projectId),
      h('td', { class: 'number' }, row.runs),
      h('td', { class: 'number' }, row.tests),
      h('td', { class: 'number' }, share(row.testFailureRate)),
      h('td', { class: 'number' }, share(row.flakyTestRate)),
      h('td', { class: 'number' }, row.expectedFailures),
      h('td', { class: 'number' }, row.reworkRate === null ? '–' : row.reworkRate.toFixed(2)),
    ))),
  ));
  const named = projects.filter((row) => row.flaky.length + row.expected.length > 0).map((row) => h('dl', { class: 'facts' },
    row.flaky.length > 0 ? [h('dt', {}, t('quality.unstable', { project: row.projectId })), h('dd', {}, row.flaky.map((entry) => h('div', {}, t('quality.times', { test: entry.test, n: entry.runs }))))] : null,
    row.expected.length > 0 ? [h('dt', {}, t('quality.expected', { project: row.projectId })), h('dd', {}, row.expected.map((entry) => h('div', {}, t('quality.ticket', { test: entry.test, n: entry.runs, issue: entry.issue }))))] : null,
  ));
  return [table, ...named];
}

async function renderActivity(main) {
  const [events, times, quality] = await Promise.all([api('/events?limit=150'), api('/timings?days=30'), api('/qa-stats?days=30')]);
  fill(main,
    h('h2', {}, t('activity.title')),
    events.length > 0 ? eventsTable(events) : h('p', { class: 'empty' }, t('activity.empty')),
    h('h2', { class: 'second' }, t('quality.title', { days: quality.days })),
    quality.projects.length > 0 ? qualityTable(quality.projects) : h('p', { class: 'empty' }, t('quality.empty')),
    h('h2', { class: 'second' }, t('times.title', { days: times.days })),
    times.stages.length > 0 ? timesTables(times.stages) : h('p', { class: 'empty' }, t('times.empty')),
  );
}

async function renderFloor() {
  const [crew, environments, latest] = await Promise.all([api('/workers'), api('/environments'), api('/events?limit=8')]);
  const running = crew.workers.filter((worker) => worker.state === 'alive' || worker.state === 'stopping');
  const stop = async (id) => {
    try {
      const result = await api('/workers/stop', id ? { id } : {});
      announce(t('floor.worker.asked', { ids: result.asked.join(', ') }));
      await renderFloor();
    } catch (error) {
      announce(t('error.generic', { message: error.message }));
    }
  };
  fill(document.getElementById('floor-workers'),
    h('h3', { id: 'floor-workers-title' }, t('floor.workers')),
    running.length === 0 ? h('p', { class: 'sub' }, t('floor.workers.none')) : h('ul', { class: 'rows' }, running.map((worker) => h('li', {},
      h('div', { class: 'row-head' }, h('span', {}, worker.workerId), plainStatus(t(`state.${worker.state}`), worker.state)),
      h('span', { class: 'sub' }, worker.currentItem ? t('floor.worker.on', { item: worker.currentItem }) : t('floor.worker.idle'), `, ${worker.capabilities.join(', ')}`),
      worker.state === 'alive' && state.canAct ? h('div', {}, h('button', { type: 'button', class: 'linkish', onclick: () => stop(worker.workerId) }, t('floor.worker.stop'))) : null,
    ))),
    state.canAct && running.filter((worker) => worker.state === 'alive').length > 1 ? h('p', {}, h('button', { type: 'button', class: 'linkish', onclick: () => stop() }, t('floor.worker.stopall'))) : null,
  );
  fill(document.getElementById('floor-environments'),
    h('h3', { id: 'floor-environments-title' }, t('floor.environments')),
    h('ul', { class: 'rows' }, environments.map((env) => h('li', {}, h('div', { class: 'row-head' }, h('span', {}, env.id), plainStatus(env.status, env.status)), env.note && env.status === 'QUARANTINED' ? h('span', { class: 'sub' }, env.note) : null))),
  );
  fill(document.getElementById('floor-latest'),
    h('h3', { id: 'floor-latest-title' }, t('floor.latest')),
    h('ul', { class: 'rows' }, [...latest].reverse().map((event) => h('li', {}, h('div', { class: 'row-head' }, h('span', {}, event.type), h('span', { class: 'sub' }, ago(event.at))), event.workItemId ? h('span', { class: 'sub' }, event.workItemId) : null))),
  );
}

// --- the drawer --------------------------------------------------------------------------------

let returnFocusTo = null;

function openDrawer(title, body, opener) {
  returnFocusTo = opener ?? document.activeElement;
  document.getElementById('drawer-title').textContent = title;
  fill(document.getElementById('drawer-body'), ...[body].flat(Infinity).filter(Boolean));
  document.getElementById('drawer').hidden = false;
  document.getElementById('drawer-close').focus();
}

function closeDrawer() {
  document.getElementById('drawer').hidden = true;
  returnFocusTo?.focus?.();
}

async function openItem(id, opener) {
  try {
    const item = await api(`/work-items/${encodeURIComponent(id)}`);
    openDrawer(`${item.type === 'approval' ? t(`kind.${item.kind}`) : item.type} ${item.id}`, [
      h('h3', {}, t('detail.goal')), h('p', {}, item.goal),
      item.mergeRequest ? [h('h3', {}, t('detail.mr')), h('p', {}, `!${item.mergeRequest.iid} ${item.mergeRequest.title}, `, code(short(item.mergeRequest.headSha)), ' ', webLink(item.mergeRequest.url))] : null,
      h('h3', {}, t('detail.outcome')), h('p', {}, statusWord(item)),
      item.note ? h('p', {}, item.note) : null,
      item.completion?.reasons.length ? [h('h3', {}, t('detail.reasons')), h('ul', {}, item.completion.reasons.map((reason) => h('li', {}, h('pre', { class: 'wrap' }, reason))))] : null,
      h('h3', {}, t('detail.chain')),
      h('ol', { class: 'chain' }, item.chain.map((step) => h('li', { dataset: step.id === item.id ? { current: true } : {} }, h('span', { class: 'step-type' }, step.type === 'approval' ? t(`kind.${step.kind}`) : step.type), step.id === item.id ? code(step.id) : itemLink(step.id), statusWord(step)))),
      h('h3', {}, t('detail.runs')),
      item.runs.length === 0 ? h('p', {}, t('detail.none')) : h('ul', {}, item.runs.map((run) => h('li', {}, t('detail.run', { role: run.role ?? item.type, status: run.status, seconds: Math.round((run.durationMs ?? 0) / 1000), cost: Number(run.costUsd ?? 0).toFixed(2) })))),
      h('h3', {}, t('detail.evidence')),
      item.evidence.length === 0 ? h('p', {}, t('detail.none')) : h('ul', {}, item.evidence.map((entry) => h('li', {}, code(entry.path), ` ${entry.kind}`, entry.removedAt ? `, ${t('detail.removed', { when: ago(entry.removedAt) })}` : ''))),
      (item.testData ?? []).length > 0 ? [h('h3', {}, t('detail.data')), h('ul', {}, item.testData.map((space) => h('li', {}, code(space.namespace), ` ${t(`data.status.${space.status}`)}`, space.reason && space.status === 'dirty' ? `: ${space.reason}` : '')))] : null,
      h('h3', {}, t('detail.times')),
      (item.timings ?? []).length === 0 ? h('p', {}, t('detail.none')) : h('dl', { class: 'facts' }, item.timings.map((timing) => [
        h('dt', {}, t(`stage.${timing.stage}`), timing.attempt > 1 ? `, ${t('detail.attempt', { n: timing.attempt })}` : ''),
        h('dd', {}, span(timing.seconds)),
      ])),
      h('h3', {}, t('detail.class')),
      h('p', {}, item.queueClass ? `${item.queueClass} (${item.priority})` : t('detail.class.none', { priority: item.priority })),
      state.canAct && OPEN_STATUSES.includes(item.status) ? classChanger(item, opener) : null,
    ], opener);
  } catch (error) {
    openDrawer(id, h('p', { class: 'problem', role: 'alert' }, t('error.generic', { message: error.message })), opener);
  }
}

/** Moves an open item, and what came from it, to another queue class. It says what that does before the button. */
function classChanger(item, opener) {
  const select = h('select', { id: 'class-change', name: 'class' });
  const problem = h('p', { class: 'problem', role: 'alert', hidden: true });
  const submit = h('button', { type: 'submit', class: 'plain', disabled: true }, t('detail.class.change'));
  const form = h('form', { class: 'panel' },
    h('p', {}, t('detail.class.says')),
    h('div', { class: 'field' }, h('label', { for: 'class-change' }, t('pool.class')), select),
    h('div', { class: 'actions' }, submit),
    problem,
  );
  const failed = (error) => {
    problem.textContent = t('error.generic', { message: error.message });
    problem.hidden = false;
  };
  api(`/projects/${encodeURIComponent(item.projectId)}`).then((project) => {
    fill(select, project.queue.classes.map((entry) => h('option', { value: entry.name }, `${entry.name} (${entry.priority})`)));
    select.value = item.queueClass ?? project.queue.defaultClass;
    submit.disabled = false;
  }).catch(failed);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    problem.hidden = true;
    try {
      const moved = await api(`/work-items/${encodeURIComponent(item.id)}/prioritize`, { class: select.value });
      announce(t('detail.class.changed', { name: moved.queueClass.name, priority: moved.queueClass.priority, count: moved.changed.length }));
      await openItem(item.id, opener);
      refresh(true);
    } catch (error) {
      failed(error);
      submit.disabled = false;
    }
  });
  return form;
}

function diffLines(diff) {
  return diff.split('\n').map((line) => {
    const kind = line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('@@') ? 'diff-meta' : line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-del' : null;
    return h('span', kind ? { class: kind } : {}, `${line}\n`);
  });
}

async function openDiff(approval, opener) {
  try {
    const material = await api(`/approvals/${encodeURIComponent(approval.id)}/diff`);
    openDrawer(`${material.branch}, ${short(material.commit)}`, [
      material.stale ? h('p', { class: 'warning' }, t('stale', { reason: material.stale })) : null,
      material.diff === null ? h('p', { class: 'problem' }, t('detail.nodiff')) : h('pre', {}, diffLines(material.diff)),
      material.truncated ? h('p', { class: 'warning' }, t('detail.truncated')) : null,
    ], opener);
  } catch (error) {
    openDrawer(approval.id, h('p', { class: 'problem', role: 'alert' }, t('error.generic', { message: error.message })), opener);
  }
}

async function openDraft(approval, opener) {
  try {
    const draft = await api(`/approvals/${encodeURIComponent(approval.id)}/draft`);
    openDrawer(draft.subject, [
      draft.stale ? h('p', { class: 'warning' }, t('stale', { reason: draft.stale })) : null,
      draft.kind === 'knowledge'
        ? h('dl', { class: 'facts' }, h('dt', {}, t('ticket.tracker')), h('dd', {}, baseWords(draft.target)))
        : h('dl', { class: 'facts' },
          h('dt', {}, t('ticket.priority')), h('dd', {}, draft.priority),
          h('dt', {}, t('ticket.attachments')), h('dd', {}, draft.attachments.length > 0 ? draft.attachments.map((file) => file.name).join(', ') : t('detail.none')),
        ),
      draft.description === null ? null : h('pre', { class: 'wrap' }, draft.description),
      h('p', { class: 'sub' }, code(draft.file)),
    ], opener);
  } catch (error) {
    openDrawer(approval.id, h('p', { class: 'problem', role: 'alert' }, t('error.generic', { message: error.message })), opener);
  }
}

// --- keeping up to date ------------------------------------------------------------------------

const RENDER = { desk: renderDesk, pool: renderPool, environments: renderEnvironments, activity: renderActivity };

function showView() {
  for (const button of document.querySelectorAll('.view')) {
    if (button.dataset.view === state.view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

/** Reads the summary; redraws when something happened, unless that would wipe what the person is doing. */
async function refresh(force) {
  if (!state.token) return;
  const pulse = document.getElementById('pulse');
  let summary;
  try {
    summary = await api('/summary');
  } catch (error) {
    if (error.status === 401) return showSignin(error.message);
    pulse.dataset.state = 'lost';
    pulse.textContent = t('pulse.lost');
    return;
  }
  pulse.dataset.state = 'live';
  pulse.textContent = t('pulse.live');
  state.canAct = summary.canAct !== false;
  const waiting = summary.inbox.approvals + summary.inbox.deployments;
  const count = document.getElementById('count-desk');
  count.hidden = waiting === 0;
  count.textContent = String(waiting);
  document.title = waiting > 0 ? `(${waiting}) Work Pool` : 'Work Pool';
  showView();
  const floorMoved = force || summary.lastEvent !== state.floorEvent;
  const deskMoved = force || (summary.lastEvent !== state.lastEvent && !busy());
  try {
    // The floor is redrawn on its own: it never holds what the person is writing.
    if (floorMoved) {
      state.floorEvent = summary.lastEvent;
      await renderFloor();
    }
    if (deskMoved) {
      state.lastEvent = summary.lastEvent;
      await RENDER[state.view](document.getElementById('main'), summary);
    }
  } catch (error) {
    if (error.status === 401) return showSignin(error.message);
    fill(document.getElementById('main'), h('p', { class: 'problem', role: 'alert' }, t('error.generic', { message: error.message })));
  }
}

function start() {
  const stored = store.get('workpool.lang');
  state.lang = stored && STRINGS[stored] ? stored : (navigator.language ?? 'en').toLowerCase().startsWith('es') ? 'es' : 'en';
  const theme = store.get('workpool.theme') ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = theme;
  const view = location.hash.replace(/^#/, '');
  if (VIEWS.includes(view)) state.view = view;
  applyWords();

  for (const button of document.querySelectorAll('.view')) {
    button.addEventListener('click', () => {
      state.view = button.dataset.view;
      history.replaceState(null, '', `#${state.view}`);
      refresh(true);
      document.getElementById('main').focus();
    });
  }
  document.getElementById('language').addEventListener('change', (event) => {
    state.lang = event.target.value;
    store.set('workpool.lang', state.lang, true);
    applyWords();
    refresh(true);
  });
  document.getElementById('theme').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    store.set('workpool.theme', next, true);
    applyWords();
  });
  document.getElementById('signout').addEventListener('click', () => {
    forgetToken();
    showSignin();
  });
  document.getElementById('signin-form').addEventListener('submit', (event) => {
    event.preventDefault();
    open(document.getElementById('token').value, document.getElementById('remember').checked);
  });
  document.getElementById('drawer-close').addEventListener('click', closeDrawer);
  document.getElementById('drawer').addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeDrawer();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !document.getElementById('drawer').hidden) closeDrawer();
  });

  // A token handed over in the address (#token=...) is taken and removed from it at once.
  const handed = /(?:^|[#&])token=([^&]+)/.exec(location.hash);
  if (handed) history.replaceState(null, '', location.pathname);
  const token = handed ? decodeURIComponent(handed[1]) : store.get('workpool.token');
  if (token) open(token, false);
  else showSignin();
}

start();
