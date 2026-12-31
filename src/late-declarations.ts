// What apps from before a service asked for `requires` need from it, filled in later by an operator (`amber cli declare`).
// Kept beside the app and never in it: the reviewed version and its hash stay as they are, and calls carry nothing new,
// so what a service lets the app do does not change. Only requests to open pages (page-requests.ts) go by it. It belongs
// to one version: the next one has to declare for itself.
import { createHash } from 'node:crypto';
import type { CommandRow, Store } from './db.ts';
import { requiresOf } from './runner.ts';

export interface LateDeclaration { commandId: string; service: string; specHash: string; requires: string[]; confirmedBy: string; batch: string }
export interface DeclarationPlan { rows: (LateDeclaration & { name: string; was?: string[] })[]; errors: string[] }
/** Services that ask for declarations, with the form of one item (config `requires`, `requiresPattern`). */
export type Asking = Record<string, { requires?: string; requiresPattern?: string }>;

/** What a version declared for a service: itself, or filled in later for exactly this version. */
export function declaredFor(store: Store, c: CommandRow, service: string): string[] | undefined {
  const said = c.script.declares?.[service], extra = Array.isArray(said) ? said : [];
  const own = c.script.services?.[service]?.requires;
  if (own) return [...new Set([...own, ...extra])];
  const late = store.getLateDeclaration(c.id, service);
  if (late && late.specHash === c.specHash) return [...new Set([...late.requires, ...extra])];
  // Calling it without saying what for is not made up for by what else it declares.
  return said && !c.script.services?.[service] ? extra : undefined;
}

/** Checks a file { batch, confirmedBy (union_id), ref (where they confirmed), service, apps: { <command id>: { specHash, requires } } }.
 *  Any error = import nothing. */
export function planDeclarations(store: Store, text: string, services: Asking): DeclarationPlan {
  const errors: string[] = [], rows: DeclarationPlan['rows'] = [];
  let file: any;
  try { file = JSON.parse(text); } catch { return { rows, errors: ['not JSON'] }; }
  const need = (k: string) => { const v = typeof file?.[k] === 'string' ? file[k].trim() : ''; if (!v) errors.push(`${k} is missing`); return v; };
  const batch = need('batch'), confirmedBy = need('confirmedBy'), service = need('service');
  need('ref');
  if (confirmedBy && !/^on_[A-Za-z0-9_]+$/.test(confirmedBy)) errors.push('confirmedBy must be a union_id (on_…)');
  const def = Object.hasOwn(services, service) ? services[service] : undefined;
  if (service && !def?.requires) errors.push(`service ${service} does not ask for declarations`);
  else if (service && !def?.requiresPattern) errors.push(`config.json: set services.${service}.requiresPattern first, so that items can be checked`);
  const form = def?.requiresPattern ? new RegExp(`^(?:${def.requiresPattern})$`, 'u') : undefined;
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
    const odd = form && requires.filter(x => !form.test(x));
    if (odd?.length) { say(`not in the form ${service} takes: ${odd.join(', ')}`); continue; }
    const old = store.getLateDeclaration(id, service);
    rows.push({ commandId: id, name: c.name, service, specHash: c.specHash, requires, confirmedBy, batch, ...(old && old.specHash === c.specHash ? { was: old.requires } : {}) });
  }
  return { rows, errors };
}

/** Checked again as it is written: an app may have been replaced since. `by`: who runs the import. */
export function importDeclarations(store: Store, text: string, services: Asking, by: string): DeclarationPlan {
  return store.atomically(() => {
    const plan = planDeclarations(store, text, services);
    if (plan.errors.length) return plan;
    const { ref } = JSON.parse(text), file = createHash('sha256').update(text).digest('hex');
    for (const r of plan.rows) {
      store.setLateDeclaration(r);
      store.audit(null, 'operator.declare', { id: r.commandId, service: r.service, specHash: r.specHash, requires: r.requires, was: r.was ?? null, confirmedBy: r.confirmedBy, ref, by, batch: r.batch, file });
    }
    return plan;
  });
}
