// The text of a ticket comes from a template of the project (WP-ADR-046), so its language, its
// sections and the markup of its tracker are the project's, not the harness's. The syntax is the
// logic-less core of Mustache, with nothing else:
//
//   {{name}}  {{first.test}}     a value; nothing when it is missing
//   {{#name}} ... {{/name}}      once per element of a list, or once when the value is true or non-empty
//   {{^name}} ... {{/name}}      only when the value is false, empty or missing
//
// A line that holds only a section tag disappears from the output. Values are inserted as they are:
// a ticket is plain text, not HTML.

export class TemplateError extends Error {
  override name = 'TemplateError';
}

type Node =
  | { kind: 'text'; text: string }
  | { kind: 'value'; name: string }
  | { kind: 'section'; name: string; inverted: boolean; children: Node[] };

const TAG = /\{\{\s*([#^/]?)\s*([A-Za-z_][\w.]*)\s*\}\}/g;
/** A section tag alone on its line: the whole line, with its line break, is not output. */
const STANDALONE = /(^|\n)[ \t]*(\{\{\s*[#^/]\s*[A-Za-z_][\w.]*\s*\}\})[ \t]*(?=\n|$)/g;

function parse(template: string): Node[] {
  // Mark standalone tags so that their line break goes away with them.
  const text = template.replace(/\r\n?/g, '\n').replace(STANDALONE, (_, start: string, tag: string) => `${start}${tag}\u0000`).replace(/\u0000\n/g, '').replace(/\u0000/g, '');
  const root: Node[] = [];
  const stack: Array<{ name: string; children: Node[] }> = [{ name: '', children: root }];
  let at = 0;
  for (const match of text.matchAll(TAG)) {
    const [whole, sigil, name] = match as unknown as [string, string, string];
    const top = stack.at(-1)!;
    if (match.index > at) top.children.push({ kind: 'text', text: text.slice(at, match.index) });
    at = match.index + whole.length;
    if (sigil === '') top.children.push({ kind: 'value', name });
    else if (sigil === '/') {
      if (stack.length === 1 || top.name !== name) throw new TemplateError(`{{/${name}}} closes a section that is not open${stack.length > 1 ? ` (the open one is {{#${top.name}}})` : ''}.`);
      stack.pop();
    } else {
      const section: Node = { kind: 'section', name, inverted: sigil === '^', children: [] };
      top.children.push(section);
      stack.push({ name, children: section.children });
    }
  }
  if (stack.length > 1) throw new TemplateError(`{{#${stack.at(-1)!.name}}} is never closed.`);
  if (at < text.length) root.push({ kind: 'text', text: text.slice(at) });
  return root;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === false || value === '' || value === 0 || (Array.isArray(value) && value.length === 0);

/** Looks a name up from the innermost context outwards; a dotted name walks into objects. */
function lookup(name: string, contexts: unknown[], unknown: Set<string> | null): unknown {
  const [head, ...rest] = name.split('.') as [string, ...string[]];
  for (let index = contexts.length - 1; index >= 0; index--) {
    const context = contexts[index];
    if (!isRecord(context) || !(head in context)) continue;
    let value: unknown = context[head];
    for (const part of rest) {
      if (!isRecord(value) || !(part in value)) {
        unknown?.add(name);
        return undefined;
      }
      value = value[part];
    }
    return value;
  }
  unknown?.add(name);
  return undefined;
}

function render(nodes: Node[], contexts: unknown[], unknown: Set<string> | null): string {
  let out = '';
  for (const node of nodes) {
    if (node.kind === 'text') out += node.text;
    else if (node.kind === 'value') {
      const value = lookup(node.name, contexts, unknown);
      out += value === undefined || value === null || value === false ? '' : String(value);
    } else {
      const value = lookup(node.name, contexts, unknown);
      if (node.inverted) {
        if (isEmpty(value)) out += render(node.children, contexts, unknown);
      } else if (Array.isArray(value)) {
        for (const element of value) out += render(node.children, [...contexts, element], unknown);
      } else if (!isEmpty(value)) {
        out += render(node.children, isRecord(value) ? [...contexts, value] : contexts, unknown);
      }
    }
  }
  return out;
}

export function renderTemplate(template: string, data: Record<string, unknown>): string {
  return render(parse(template), [data], null);
}

/** What is wrong with a template for data of this shape: broken sections and names the data does not have. */
export function templateProblems(template: string, sample: Record<string, unknown>): string[] {
  let nodes: Node[];
  try {
    nodes = parse(template);
  } catch (error) {
    return [(error as Error).message];
  }
  const unknown = new Set<string>();
  // Every branch is walked: a name inside a section that the sample leaves empty is checked too.
  const walk = (list: Node[], contexts: unknown[]): void => {
    for (const node of list) {
      if (node.kind === 'text') continue;
      const value = lookup(node.name, contexts, unknown);
      if (node.kind !== 'section') continue;
      const element = Array.isArray(value) ? value[0] : value;
      walk(node.children, isRecord(element) ? [...contexts, element] : contexts);
    }
  };
  walk(nodes, [sample]);
  return unknown.size > 0 ? [`it uses ${[...unknown].map((name) => `{{${name}}}`).join(', ')}, which the harness does not provide`] : [];
}
