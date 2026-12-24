// What apps from before a service asked for `requires` need from it, filled in later by an operator (`amber cli declare`).
// Kept beside the app and never in it: the reviewed version and its hash stay as they are, and calls carry nothing new,
// so what a service lets the app do does not change. Only requests to open pages (page-requests.ts) go by it. It belongs
// to one version: the next one has to declare for itself.
import type { CommandRow, Store } from './db.ts';
import { requiresOf } from './runner.ts';

export interface LateDeclaration { commandId: string; service: string; specHash: string; requires: string[]; confirmedBy: string; batch: string }
export interface DeclarationPlan { rows: (LateDeclaration & { name: string; was?: string[] })[]; errors: string[] }

/** What a version declared for a service: itself, or filled in later for exactly this version. */
export function declaredFor(store: Store, c: CommandRow, service: string): string[] | undefined {
  const own = c.script.services?.[service]?.requires;
  if (own) return own;
  const late = store.getLateDeclaration(c.id, service);
  return late && late.specHash === c.specHash ? late.requires : undefined;
}

/** Checks a file { batch, confirmedBy, service, apps: { <command id>: { specHash, requires } } }. Any error = import nothing. */
export function planDeclarations(store: Store, file: any, asking: string[]): DeclarationPlan {
  const errors: string[] = [], rows: DeclarationPlan['rows'] = [];
  const text = (k: string) => { const v = typeof file?.[k] === 'string' ? file[k].trim() : ''; if (!v) errors.push(`${k} is missing`); return v; };
  const batch = text('batch'), confirmedBy = text('confirmedBy'), service = text('service');
  if (service && !asking.includes(service)) errors.push(`service ${service} does not ask for declarations`);
  const apps = file?.apps && typeof file.apps === 'object' && !Array.isArray(file.apps) ? Object.entries(file.apps as Record<string, any>) : [];
  if (!apps.length) errors.push('apps is empty');
  for (const [id, a] of apps) {
    const c = store.getCommand(id);
    const say = (m: string) => errors.push(`${id}${c ? ` ${c.name}` : ''}: ${m}`);
    if (!c) { say('no such app'); continue; }
    if (c.status !== 'active') { say(`is ${c.status}, not active`); continue; }
    if (a?.specHash !== c.specHash) { say('specHash is not that of this version'); continue; }
    const use = c.script.services?.[service];
    if (!use) { say(`does not call ${service}`); continue; }
    if (use.requires) { say('declares for itself already'); continue; }
    let requires: string[];
    try { requires = requiresOf(service, a.requires); } catch (e) { say((e as Error).message); continue; }
    const old = store.getLateDeclaration(id, service);
    rows.push({ commandId: id, name: c.name, service, specHash: c.specHash, requires, confirmedBy, batch, ...(old && old.specHash === c.specHash ? { was: old.requires } : {}) });
  }
  return { rows, errors };
}

export function applyDeclarations(store: Store, plan: DeclarationPlan): void {
  if (plan.errors.length) throw new Error('the file has errors, nothing imported');
  store.setLateDeclarations(plan.rows);
}
