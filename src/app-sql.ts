// The SQL an app really sends to the warehouse, kept so that Amber can tell which tables a report needs.
//   - Recorded on trial runs of a draft, where the call passes Amber (ExecutorHub.forward), so it is the final text,
//     with every name and condition the script filled in. Most apps build their SQL at run time; reading the code is not enough.
//   - Kept for good when the creator submits the draft for review. An app that goes live for its creator only
//     (self-use) needs nobody else's access, so its SQL is dropped, as is that of a dropped or replaced draft.
//   - It belongs to the command row that was tried out. A copy or a Store installation points to that row (sql_from).
//   - Only the query: never the rows it returned. Values of the run's secrets, and what looks like a credential, are masked first.
//   - What was read (app_sql_dep) is kept apart from the texts (app_sql): texts are capped, what they read is not.
//     When something could not be recorded there is a "gap" and the result is not `complete`: whoever compares it
//     with a person's access must not take "nothing found" for "nothing needed".
//   - `complete` speaks only of queries that were sent. A branch no trial reached is unknown to it.
//   - Done silently: nothing on the claim card. Every trial of a version adds to what is there.
// Recording must never get in the way of the query itself: any error here is logged and leaves a gap.
import { createHash } from 'node:crypto';
import type { AppSqlDep, AppSqlRow, Store } from './db.ts';
import { hideCredentials, sqlTables } from './sql-tables.ts';

/** Services whose request is `POST /amber/query {"sql": …, "datasource"?: …}`. */
const SQL_SERVICES = new Set(['data-mcp']);
export const recordsSql = (service: string): boolean => SQL_SERVICES.has(service);

/** A script that queries day by day sends hundreds of near-identical queries: past this many, only texts that read something new are kept. */
export const MAX_KEPT = 200;
const MAX_KEPT_NEW = 1000;
export const MAX_DEPS = 5000;
const MAX_TEXT = 200_000;

const log = (...a: unknown[]) => console.log(new Date().toISOString(), '[app-sql]', ...a);

/** The answer to one relayed call. `body`: base64, as relayed. */
export interface Answer { ok: boolean; status?: number; body?: string; error?: string }

/** `mask`: hides the values of the run's secrets. */
export function recordSql(store: Store, runId: string | undefined, service: string, method: string, path: string, body: Buffer, answer: Answer, mask: (s: string) => string = s => s): void {
  if (!runId || !recordsSql(service) || method !== 'POST' || path.split('?')[0] !== '/amber/query') return;
  let id: string | undefined;
  try {
    const run = store.getRun(runId);
    if (!run || !run.channel.endsWith('.trial')) return;
    const c = store.getCommand(run.commandId);
    // Submitted while a trial still runs: it counts. Rejected: replaced for now, and may come back (Flow drops it if not).
    if (!c || !['draft', 'pending', 'rejected'].includes(c.status)) return;
    let q: { sql?: unknown; datasource?: unknown };
    try { q = JSON.parse(body.toString('utf8')); } catch { return; }   // the service refuses it too
    if (typeof q?.sql !== 'string' || !q.sql.trim()) return;
    id = c.id;
    const datasource = typeof q.datasource === 'string' ? mask(q.datasource).slice(0, 100) : null;
    const sql = hideCredentials(mask(q.sql));
    const sqlHash = createHash('sha256').update(JSON.stringify([service, datasource, sql])).digest('hex');
    const before = store.appSqlOk(id, sqlHash);
    if (before) return;   // nothing new in a query that already worked
    const ok = answered(answer), refused = `refused:${sqlHash.slice(0, 16)}`;
    const found = sqlTables(q.sql);
    const tables = found.tables.map(mask), unresolved = found.unresolved.map(u => hideCredentials(mask(u)));
    const deps: AppSqlDep[] = ok
      ? [...tables.map(name => ({ kind: 'table' as const, datasource, name })), ...unresolved.map(name => ({ kind: 'unresolved' as const, datasource, name }))]
      : [{ kind: 'gap', datasource: null, name: refused }];
    let added = 0;
    const room = MAX_DEPS - store.appSqlDepCount(id);
    if (deps.length > room) store.addAppSqlDep(id, { kind: 'gap', datasource: null, name: 'too_many' });
    for (const d of deps.slice(0, Math.max(0, room))) if (store.addAppSqlDep(id, d)) added++;
    if (ok) store.dropAppSqlGap(id, refused);
    const n = before === undefined ? store.appSqlCount(id) : 0;
    if (n < MAX_KEPT || (ok && added && n < MAX_KEPT_NEW)) {
      store.addAppSql({ commandId: id, specHash: c.specHash, sqlHash, service, datasource, sql: sql.length > MAX_TEXT ? `${sql.slice(0, MAX_TEXT)}\n-- （太长，只保存了前 ${MAX_TEXT} 个字符）` : sql, tables, unresolved, ok, ranBy: run.callerUnionId, savedAt: c.status === 'pending' ? Date.now() : null });
    }
  } catch (e) {
    log('not recorded', runId, (e as Error).message);
    try { if (id) store.addAppSqlDep(id, { kind: 'gap', datasource: null, name: 'not_recorded' }); } catch { /* the database is what failed */ }
  }
}

/** Hides secret values, also as they look once escaped inside an SQL string. */
export function maskValues(values: string[]): (s: string) => string {
  const all = new Set<string>();
  for (const v of values) if (v.length >= 4) for (const x of [v, v.replaceAll("'", "''"), v.replaceAll('\\', '\\\\').replaceAll("'", "\\'"), v.replaceAll('\\', '\\\\').replaceAll("'", "''"), encodeURIComponent(v), Buffer.from(v).toString('base64')]) all.add(x);
  const list = [...all].sort((a, b) => b.length - a.length);
  return s => list.reduce((t, v) => t.split(v).join('***'), s);
}

/** data-mcp answers 200 for refused queries too; only `status: success` means it ran. Too big to relay: it ran. */
function answered(a: Answer): boolean {
  if (!a.ok) return a.error === 'too_large';
  if (a.status !== 200) return false;
  try { return (JSON.parse(Buffer.from(a.body ?? '', 'base64').toString('utf8')) as { status?: unknown }).status === 'success'; } catch { return false; }
}

export interface AppSql {
  queries: AppSqlRow[]; tables: string[]; unresolved: string[];
  /** The same with the data source each was read from. */
  deps: AppSqlDep[];
  /** Every query sent was recorded and worked. False: something may be missing from `tables`. */
  complete: boolean;
  /** Queries the service refused or that failed. */
  refused: number;
}

/** What this version sent on its trial runs so far. */
export function draftSql(store: Store, commandId: string): AppSql {
  const all = store.appSqlDeps(commandId);
  const names = (kind: AppSqlDep['kind']) => [...new Set(all.filter(d => d.kind === kind).map(d => d.name))].sort();
  const gaps = names('gap');
  return { queries: store.appSqlOf(commandId), tables: names('table'), unresolved: names('unresolved'), deps: all.filter(d => d.kind !== 'gap'), complete: !gaps.length, refused: gaps.filter(g => g.startsWith('refused:')).length };
}

/** What was kept for this version, or undefined when nothing was: approved before Amber kept SQL, or no trial sent
 *  any. Undefined means unknown, not "reads no table". */
export function savedSql(store: Store, c: { id: string }): AppSql | undefined {
  const id = store.getMeta(c.id).sqlFrom ?? c.id;
  if (['draft', undefined].includes(store.getCommand(id)?.status)) return undefined;
  const s = draftSql(store, id);
  return s.queries.length || s.deps.length || !s.complete ? s : undefined;
}
