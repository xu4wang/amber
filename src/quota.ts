// How many data-service calls one run may make (12-14, 康志平): set by Amber itself, never by the person or an admin.
// A run starts with 200 calls, or what the app declared if that is more. After a run, the app's allowance
// grows on its own: a run that used every call gets twice as many next time; a successful run that came close gets
// twice what it used. QUOTA_CEILING stops a runaway script (a paging loop that never ends) from pulling more than
// that in one run, whatever happened before. Trial runs teach nothing. Services billed per call (llm) keep the
// declared number: these rules are for the data services only.
import type { Store } from './db.ts';

export const QUOTA_CEILING = 1000;
let FLOOR = 200, CEILING = QUOTA_CEILING;
const AUTO = new Set(['data-mcp']);
/** Tests only: smaller numbers, so a run does not have to make hundreds of calls. */
export function setQuotaBounds(floor: number, ceiling: number): void { FLOOR = floor; CEILING = ceiling; }

export function autoQuota(service: string): boolean { return AUTO.has(service); }

const key = (chatId: string, line: string, service: string) => `callQuota:${chatId}:${line}:${service}`;

/** The calls this run of the app gets for the service. */
export function quotaFor(store: Store, app: { chatId: string; line: string }, service: string, declared: number): number {
  if (!AUTO.has(service)) return declared;
  const learnt = Number(store.getSetting(key(app.chatId, app.line, service))) || 0;
  return Math.min(CEILING, Math.max(FLOOR, declared, learnt));
}

/** After a (non-trial) run: raise the app's allowance if it ran out or came close. Returns the new allowance when it changed. */
export function learnQuota(store: Store, app: { chatId: string; line: string }, service: string, quota: number, used: number, ok: boolean): number | undefined {
  if (!AUTO.has(service)) return undefined;
  const next = Math.min(CEILING, used >= quota ? quota * 2 : ok ? Math.max(quota, used * 2) : quota);
  if (next <= quota) return undefined;
  store.setSetting(key(app.chatId, app.line, service), String(next));
  return next;
}
