// What apps and pages declare to a service, whether they call it or not. An app that calls a service asking for `requires`
// (config) declares there, and the service holds it to that. Some services want to know of every other app and page too
// (config `declares`): those may show what came from it another way, from a file made earlier or written into the page.
// The agent that submits writes it with every version, an app in `script`, a page in its amber.json: a page has to when it
// calls no app, or an app from before this was asked. What the words mean is the service's business: its config says what
// to write, in what form, and how to say there is nothing.
// Amber keeps and shows this; it cannot prove it. With `names` it also compares words: one that others declared to the
// service and this one mentions has to be declared, or listed under `notUsed`.
import type { CommandRow } from './db.ts';
import { AmberError } from './engine.ts';
import { askingAll, declaresFrom, declaresHow, serviceDef, silentTo, type Declared, type Script } from './runner.ts';

/** From amber.json. */
export function readDeclares(manifest: { declares?: unknown; notUsed?: unknown }): Declared {
  try { return declaresFrom(manifest ?? {}); } catch (e) { throw new AmberError('bad_page', `amber.json 的 ${(e as Error).message}`); }
}
export const listed = (d: Declared, service: string): string[] => { const v = d.declares?.[service]; return Array.isArray(v) ? v : []; };
export const declaresText = (d: Declared): string => Object.entries(d.declares ?? {}).map(([n, v]) => `${n}：${Array.isArray(v) ? v.join('、') : v}`).join('；');

/** The services a page has to declare to itself. */
export const mustDeclare = (apps: Pick<CommandRow, 'script'>[]): string[] => apps.length ? askingAll().filter(n => apps.some(c => silentTo(c.script).includes(n))) : askingAll();
/** Whether words are compared for this service in an app's code: one that calls it is held to its `requires` there. */
export const comparing = (): string[] => askingAll().filter(n => serviceDef(n)!.declares!.names);
export const readsCode = (s: Pick<Script, 'services'>, service: string): boolean => !s.services?.[service];

/** Per service, names that are mentioned and not declared. */
export type Named = Record<string, string[]>;
export const namedList = (n: Named): string[] => Object.values(n).flat();
export const namedText = (where: string, named: Named, file: 'script' | 'amber.json'): string => {
  const names = namedList(named), services = Object.keys(named);
  return `不能提交：${where}里出现了这些内容，但没有向 ${services.join('、')} 声明：${names.slice(0, 30).join('、')}${names.length > 30 ? ` 等 ${names.length} 项` : ''}。请查清后在 ${file} 里写明：用到了（包括数据是从它来的）就加进 "declares"；确实没用到就写进 "notUsed": {"${services[0]}": ["…"]}。${declaresHow(services)}`;
};

/** Names in the page or in the code of its apps that look like known items and are not declared. `known`: every item
 *  declared anywhere. Matched by the last part when that is telling enough, and by
 *  the first part followed by a name. It may stand in a comment: then the agent says so. */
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
