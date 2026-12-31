// Where the data of an app or a page comes from, when no service can tell. An app calling a service that asks for
// `requires` (config) is held to what it declares there. An app that calls none, or a page that calls no app, may still
// show that service's data: read from a file made earlier, or written into the page. Each says so itself, written by the
// agent that submits it, with every version ("sources", runner.ts), when a service asks for it (config `sources`, in its own words). An app does in `script`, a page in its amber.json: a
// page has to when it calls no app, or an app from before this was asked.
// Amber keeps and shows this; it cannot prove it. What it can do is notice names it knows that are not declared, and
// have the agent declare them or say they are not used ("sourcesNotUsed").
import type { CommandRow } from './db.ts';
import { AmberError } from './engine.ts';
import { askingNames, sourcesFrom, sourcesHow } from './runner.ts';

export type PageSources = ReturnType<typeof sourcesFrom>;
/** From amber.json. */
export function readSources(manifest: { sources?: unknown; sourcesNotUsed?: unknown }): PageSources {
  try { return sourcesFrom(manifest ?? {}); } catch (e) { throw new AmberError('bad_page', `amber.json 的 ${(e as Error).message}`); }
}
export const listed = (s: PageSources): string[] => Array.isArray(s.sources) ? s.sources : [];
export const sourcesText = (s: PageSources): string => Array.isArray(s.sources) ? s.sources.join('、') : s.sources ?? '';

/** Whether an app says nothing of where its data comes from. */
export const silent = (c: Pick<CommandRow, 'script'>): boolean => !c.script.sources && !askingNames().some(n => c.script.services?.[n]);
/** Whether a page has to say it itself. */
export const mustSay = (apps: Pick<CommandRow, 'script'>[]): boolean => askingNames().length > 0 && (!apps.length || apps.some(silent));

export const namedText = (where: string, names: string[], file: 'script' | 'amber.json'): string =>
  `不能提交：${where}里出现了这些内容，但没有声明：${names.slice(0, 30).join('、')}${names.length > 30 ? ` 等 ${names.length} 项` : ''}。请查清后在 ${file} 里写明：用到了（包括数据是从它来的）就加进 "sources"；确实没用到就写进 "sourcesNotUsed": ["…"]，写法相同。${sourcesHow()}`;

/** Names in the page or in the code of its apps that look like known items and are not declared. `known`: every item
 *  declared anywhere. Matched by the last part (a table's name without its database) when that is telling enough, and by
 *  the first part followed by a name. It may stand in a comment: then the
 *  agent says so. */
export function mentioned(texts: string[], known: Iterable<string>, declared: string[]): string[] {
  const last = (s: string) => s.slice(s.lastIndexOf('.') + 1), telling = (s: string) => s.length >= 8 && /^\w+$/.test(s) && s.includes('_');
  const byLast = new Map<string, string>(), firsts = new Set<string>();
  for (const k of known) {
    if (telling(last(k)) && !byLast.has(last(k))) byLast.set(last(k), k);
    const first = k.includes('.') ? k.slice(0, k.indexOf('.')) : '';
    if (telling(first)) firsts.add(first);
  }
  const have = new Set(declared.map(last)), out = new Set<string>();
  for (const t of texts) {
    for (const [w] of t.matchAll(/\w+/g)) if (byLast.has(w) && !have.has(w)) out.add(byLast.get(w)!);
    for (const [, first, name] of t.matchAll(/\b(\w+)\.(\w+)\b/g)) if (firsts.has(first) && !have.has(name) && !byLast.has(name)) out.add(`${first}.${name}`);
  }
  return [...out].sort();
}
