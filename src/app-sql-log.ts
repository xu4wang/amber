// What a trial's queries really read, from ClickHouse's own query log: every finished query has a row there with the
// tables and columns it used. More exact than reading the SQL (SELECT *, views, columns of the same name), and the only
// source of columns here.
//   - After the trial, in the background, as the person who ran it: Amber signs one more token for the same run.
//     An ordinary account sees its own rows of the log, which is all that is needed.
//   - The row is written some seconds after the query, and each replica logs only what it ran itself: hence several tries.
//   - Each query has a gap "log:…" until its row was found. Never found: the gap stays and the columns are not complete.
//   - Along with it: which words in the code are names of tables. Those no trial read are pointed out to the reviewers.
import type { AppSqlDep, Store } from './db.ts';
import { logGap, usable, type Sent } from './app-sql.ts';

/** Sends one query to the service as the person who ran the trial; the answer's JSON. */
export type Ask = (sql: string, datasource: string | null) => Promise<{ status?: unknown; rows?: unknown }>;

/** Seconds before each try. */
export const LOG_WAITS = { list: [8, 4, 4, 6, 8, 15, 30, 45] };
const BATCH = 100, MAX_WORDS = 2000;
const SYSTEM = new Set(['system', 'information_schema', 'INFORMATION_SCHEMA', '_temporary_and_external_tables']);

const log = (...a: unknown[]) => console.log(new Date().toISOString(), '[app-sql-log]', ...a);
const str = (s: string) => `'${s.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
const names = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

const running = new Map<string, Set<Promise<void>>>();

/** Looks up what these queries read. Never throws; `settled` waits for it. */
export function readLog(store: Store, commandId: string, sent: Sent[], ask: Ask, mask: (s: string) => string): void {
  const p: Promise<void> = lookUp(store, commandId, sent, ask, mask).catch(e => log('failed', commandId, (e as Error).message)).finally(() => {
    const s = running.get(commandId);
    s?.delete(p);
    if (!s?.size) running.delete(commandId);
  });
  running.set(commandId, (running.get(commandId) ?? new Set()).add(p));
}

/** Waits until the lookups under way for this app are done, at most `ms`. */
export async function settled(commandId: string, ms: number): Promise<void> {
  const s = running.get(commandId);
  if (s?.size) await Promise.race([Promise.all(s), new Promise(r => setTimeout(r, ms).unref())]);
}

async function rows(ask: Ask, sql: string, datasource: string | null): Promise<Record<string, unknown>[]> {
  const r = await ask(sql, datasource);
  if (r.status !== 'success' || !Array.isArray(r.rows)) throw new Error(`log query: ${String(r.status)}`);
  return r.rows as Record<string, unknown>[];
}

async function lookUp(store: Store, commandId: string, sent: Sent[], ask: Ask, mask: (s: string) => string): Promise<void> {
  await codeTables(store, commandId, sent[0]?.source ?? null, ask, mask).catch(e => log('code not checked', commandId, (e as Error).message));
  let left = sent.filter(q => q.queryId);
  let errors = 0;
  for (const wait of LOG_WAITS.list) {
    if (!left.length || errors >= 3) break;
    await new Promise(r => setTimeout(r, wait * 1000));
    if (!usable(store, commandId)) return;
    const found = new Map<string, { tables: string[]; columns: string[] }>();
    for (const source of new Set(left.map(q => q.source))) {
      const ids = left.filter(q => q.source === source).map(q => q.queryId!);
      for (let i = 0; i < ids.length; i += BATCH) {
        const some = ids.slice(i, i + BATCH);
        try {
          for (const r of await rows(ask, `SELECT query_id, tables, columns FROM system.query_log WHERE event_date >= today() - 1 AND type = 'QueryFinish' AND query_id IN (${some.map(str).join(', ')}) LIMIT ${BATCH * 4}`, source)) {
            const f = found.get(String(r.query_id)) ?? { tables: [], columns: [] };
            f.tables.push(...names(r.tables));
            f.columns.push(...names(r.columns));
            found.set(String(r.query_id), f);
          }
        } catch (e) { errors++; log('try failed', commandId, (e as Error).message); }
      }
    }
    if (!usable(store, commandId)) return;
    for (const q of left) { const f = found.get(q.queryId!); if (f) keep(store, commandId, q, f, mask); }
    left = left.filter(q => !found.has(q.queryId!));
  }
  if (left.length) log('not found', commandId, left.length);
}

/** db.t_local is where db.t keeps its rows: one table to whoever asks for access. */
const base = (t: string, all: Set<string>) => t.endsWith('_local') && all.has(t.slice(0, -6)) ? t.slice(0, -6) : t;

function keep(store: Store, commandId: string, q: Sent, f: { tables: string[]; columns: string[] }, mask: (s: string) => string): void {
  const all = new Set(f.tables);
  const real = [...new Set(f.tables.map(t => base(t, all)))].filter(t => !SYSTEM.has(t.split('.')[0]) && mask(t) === t);
  const deps: AppSqlDep[] = real.filter(t => !t.startsWith('_table_function.')).map(name => ({ kind: 'table', datasource: q.datasource, name }));
  for (const t of real) if (t.startsWith('_table_function.')) deps.push({ kind: 'unresolved', datasource: q.datasource, name: `${t.slice(16)}(…)` });
  for (const c of f.columns) {
    const t = f.tables.filter(x => c.startsWith(`${x}.`)).sort((a, b) => b.length - a.length)[0];
    if (t && !SYSTEM.has(t.split('.')[0]) && !t.startsWith('_table_function.') && mask(c) === c) deps.push({ kind: 'column', datasource: q.datasource, name: `${base(t, all)}${c.slice(t.length)}` });
  }
  // A table read from the SQL that the log does not have: one of the two is wrong about it.
  const missing = q.tables.filter(t => !all.has(t) && !SYSTEM.has(t.split('.')[0]));
  store.atomically(() => {
    store.addAppSqlDeps(commandId, deps);
    for (const t of missing) store.addAppSqlDep(commandId, { kind: 'gap', datasource: null, name: `differs:${t}` });
    store.dropAppSqlGap(commandId, logGap(q.sqlHash));
  });
}

/** Words of the code that are names of tables this person can see. */
async function codeTables(store: Store, commandId: string, source: string | null, ask: Ask, mask: (s: string) => string): Promise<void> {
  const c = store.getCommand(commandId);
  if (!c) return;
  const words = [...new Set(c.script.code.match(/[\p{L}_][\p{L}\p{N}_]{2,}/gu) ?? [])].filter(w => w.length <= 200 && mask(w) === w).slice(0, MAX_WORDS);
  if (!words.length) return;
  const got = await rows(ask, `SELECT database, name FROM system.tables WHERE database NOT IN ('system', 'information_schema', 'INFORMATION_SCHEMA') AND name IN (${words.map(str).join(', ')}) LIMIT 1000`, source);
  if (!usable(store, commandId)) return;
  const known = new Set(store.appSqlDeps(commandId).filter(d => d.kind === 'table').map(d => d.name.split('.')[0]));
  const byName = new Map<string, string[]>();
  for (const r of got) byName.set(String(r.name), [...byName.get(String(r.name)) ?? [], String(r.database)]);
  const deps: AppSqlDep[] = [];
  for (const [name, dbs] of byName) {
    // The same name in several databases (copies, backups): the one this app already reads from, when there is one.
    const near = dbs.filter(d => known.has(d) || words.includes(d));
    for (const d of near.length ? near : dbs) deps.push({ kind: 'in_code', datasource: null, name: `${d}.${name}` });
  }
  store.atomically(() => store.addAppSqlDeps(commandId, deps));
}
