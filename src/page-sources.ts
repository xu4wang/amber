// Where a page's data comes from, when Amber cannot tell from its apps. An app calling a service that asks for `requires`
// (config) says what it needs with its own version. A page that calls no app, or an app that calls no such service, may
// still show that service's data: written into the page, or read from a file made earlier. Such a page says so itself, in
// the amber.json of each version: "sources": ["库名.表名", …], or a sentence on why there is none.
// Amber keeps and shows this; it cannot prove it. What it can do is notice names it knows that the page does not mention.
import type { CommandRow } from './db.ts';
import { AmberError } from './engine.ts';
import { requiresOf } from './runner.ts';

export type PageSources = { items: string[] } | { none: string };
/** A service that asks apps to declare what they need. */
export interface AskingService { name: string; what: string; pattern?: string }
export const askingServices = (services: Record<string, { requires?: string; requiresPattern?: string }>): AskingService[] =>
  Object.entries(services).flatMap(([name, d]) => d.requires ? [{ name, what: d.requires, ...(d.requiresPattern ? { pattern: d.requiresPattern } : {}) }] : []);

const NONE_MIN = 6, NONE_MAX = 200;
/** amber.json "sources", checked. Absent = not said. */
export function readSources(v: unknown, asking: AskingService[] = []): PageSources | undefined {
  const bad = (why: string) => new AmberError('bad_page', `amber.json 的 sources ${why}`);
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') {
    const none = v.replace(/\s+/g, ' ').trim();
    if (none.length < NONE_MIN || none.length > NONE_MAX) throw bad(`写成文字时，要用 ${NONE_MIN}–${NONE_MAX} 个字说明数据从哪来、为什么不含数仓数据`);
    return { none };
  }
  if (!Array.isArray(v) || !v.length) throw bad('要写成表名数组 ["库名.表名", …]；不含数仓数据时写一句说明，不能写空数组');
  let items: string[];
  try { items = requiresOf('sources', v); } catch (e) { throw bad(`不对：${(e as Error).message}`); }
  if (asking.length && asking.every(a => a.pattern)) {
    const odd = items.filter(x => !asking.some(a => new RegExp(`^(?:${a.pattern})$`, 'u').test(x)));
    if (odd.length) throw bad(`里这些写法不对：${odd.slice(0, 5).join('、')}（要写成「库名.表名」）`);
  }
  return { items };
}

/** Whether a page has to say it itself: some of what it shows does not come from an app that declares. */
export const mustSay = (apps: Pick<CommandRow, 'script'>[], asking: AskingService[]): boolean =>
  asking.length > 0 && (!apps.length || apps.some(c => !asking.some(a => c.script.services?.[a.name])));

/** Names in the page or in the code of its apps that look like known items and are not declared. `known`: every item
 *  declared anywhere. Matched by the last part (a table's name without its database) when that is telling enough, and by
 *  the first part followed by a name. A hint for people, never a reason to refuse: it may stand in a comment. */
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
