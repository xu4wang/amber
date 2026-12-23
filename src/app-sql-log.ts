// What a trial's queries really read, from ClickHouse's own query log: every finished query has a row there with the
// tables and columns it used. More exact than reading the SQL (SELECT *, views, columns of the same name), and the only
// source of columns here.
//   - After the trial, in the background, as the person who ran it: Amber signs one more token for the same run.
//     An ordinary account sees its own rows of the log, which is all that is needed.
//   - The row is written some seconds after the query, and each replica logs only what it ran itself: hence several tries.
//   - Each query has a gap "log:…" until its row was found. Never found: the gap stays and the columns are not complete.
//   - Along with it: which words in the code are names of tables. Those no trial read are pointed out to the reviewers.
import type { AppSqlDep, Store } from './db.ts';
import { cleanName, usable, type Sent } from './app-sql.ts';

/** Sends one query to the service as the person who ran the trial; the answer's JSON. */
export type Ask = (sql: string, datasource: string | null) => Promise<{ status?: unknown; rows?: unknown; truncated?: unknown }>;

/** Seconds before each try. */
export const LOG_WAITS = { list: [8, 4, 4, 6, 8, 15, 30, 45] };
const BATCH = 100, MAX_WORDS = 2000, MAX_NAMES = 400;   // a trial's answer has 500 rows at most
const SYSTEM = new Set(['system', 'information_schema', 'INFORMATION_SCHEMA', '_temporary_and_external_tables']);

const log = (...a: unknown[]) => console.log(new Date().toISOString(), '[app-sql-log]', ...a);
const str = (s: string) => `'${s.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
const names = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/** `whole`: the log's row could be read. */
interface Row { tables: string[]; columns: string[]; whole: boolean }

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

export const lookingUp = (commandId: string): boolean => !!running.get(commandId)?.size;

/** Waits until the lookups under way for this app are done, at most `ms`. */
export async function settled(commandId: string, ms: number): Promise<void> {
  const s = running.get(commandId);
  if (s?.size) await Promise.race([Promise.all(s), new Promise(r => setTimeout(r, ms).unref())]);
}

async function rows(ask: Ask, sql: string, datasource: string | null): Promise<{ rows: Record<string, unknown>[]; whole: boolean }> {
  const r = await ask(sql, datasource);
  if (r.status !== 'success' || !Array.isArray(r.rows)) throw new Error(`log query: ${String(r.status)}`);
  return { rows: r.rows as Record<string, unknown>[], whole: !r.truncated };
}

async function lookUp(store: Store, commandId: string, sent: Sent[], ask: Ask, mask: (s: string) => string): Promise<void> {
  const gap = { kind: 'gap' as const, datasource: null, name: 'code' };
  try { if (await codeTables(store, commandId, sent[0]?.source ?? null, ask, mask)) store.dropAppSqlGap(commandId, 'code'); else if (usable(store, commandId)) store.addAppSqlDep(commandId, gap); }
  catch (e) { log('code not checked', commandId, (e as Error).message); if (usable(store, commandId)) store.addAppSqlDep(commandId, gap); }
  // Queries this person's earlier trials did not find are tried again.
  const prefix = `log:${sent[0]?.person}:`;
  const earlier: Sent[] = store.appSqlDeps(commandId).filter(d => d.kind === 'gap' && d.name.startsWith(prefix) && /^[\w-]+$/.test(d.name.slice(prefix.length)) && !d.name.startsWith(`${prefix}-`) && d.datasource !== '***' && !sent.some(q => q.gap === d.name))
    .slice(0, 500).map(d => ({ gap: d.name, person: sent[0].person, queryId: d.name.slice(prefix.length), source: d.datasource, datasource: d.datasource, tables: [] }));
  let left = [...sent.filter(q => q.queryId), ...earlier];
  let errors = 0;
  for (const wait of LOG_WAITS.list) {
    if (!left.length || errors >= 3) break;
    await new Promise(r => setTimeout(r, wait * 1000));
    if (!usable(store, commandId)) return;
    const found = new Map<string, Row>();
    for (const source of new Set(left.map(q => q.source))) {
      const ids = left.filter(q => q.source === source).map(q => q.queryId!);
      for (let i = 0; i < ids.length; i += BATCH) {
        const some = ids.slice(i, i + BATCH);
        try {
          for (const r of (await rows(ask, `SELECT query_id, tables, columns FROM system.query_log WHERE event_date >= today() - 7 AND type = 'QueryFinish' AND query_id IN (${some.map(str).join(', ')}) LIMIT ${BATCH * 4}`, source)).rows) {
            const f = found.get(String(r.query_id)) ?? { tables: [], columns: [], whole: true };
            if (!Array.isArray(r.tables) || !Array.isArray(r.columns)) f.whole = false;
            f.tables.push(...names(r.tables));
            f.columns.push(...names(r.columns));
            found.set(String(r.query_id), f);
          }
        } catch (e) { errors++; log('try failed', commandId, (e as Error).message); }
      }
    }
    if (!usable(store, commandId)) return;
    for (const q of left) {
      const f = found.get(q.queryId!);
      if (!f || !keep(store, commandId, q, f, mask)) continue;
      store.dropAppSqlGap(commandId, q.gap);
    }
    left = left.filter(q => !found.has(q.queryId!));
  }
  if (left.length) log('not found', commandId, left.length);
}

/** True when everything the log says was kept. Names stay as the log has them, db.t_local next to db.t: both need access. */
function keep(store: Store, commandId: string, q: Sent, f: Row, mask: (s: string) => string): boolean {
  const own = (t: string) => !SYSTEM.has(t.split('.')[0]);
  let whole = f.whole;
  const deps: AppSqlDep[] = [];
  for (const t of new Set(f.tables.filter(own))) {
    if (!cleanName(t, mask)) { whole = false; deps.push({ kind: 'unresolved', datasource: q.datasource, name: '***' }); }
    else if (t.startsWith('_table_function.')) deps.push({ kind: 'unresolved', datasource: q.datasource, name: `${t.slice(16)}(…)` });
    else deps.push({ kind: 'table', datasource: q.datasource, name: t });
  }
  for (const c of new Set(f.columns.filter(own))) {
    if (c.startsWith('_table_function.')) continue;
    if (cleanName(c, mask)) deps.push({ kind: 'column', datasource: q.datasource, name: c }); else whole = false;
  }
  // A table read from the SQL that the log does not have: one of the two is wrong about it.
  const missing = q.tables.filter(t => own(t) && !f.tables.includes(t));
  store.atomically(() => {
    if (!store.addAppSqlDeps(commandId, deps)) whole = false;
    for (const t of missing) store.addAppSqlDep(commandId, { kind: 'gap', datasource: null, name: `differs:${cleanName(t, mask) ? t : '***'}` });
  });
  return whole;
}

/** Words of the code that are names of tables this person can see. True: all words were compared. */
async function codeTables(store: Store, commandId: string, source: string | null, ask: Ask, mask: (s: string) => string): Promise<boolean> {
  const c = store.getCommand(commandId);
  if (!c) return false;
  const all = [...new Set(c.script.code.match(/[\p{L}_][\p{L}\p{N}_]{2,}/gu) ?? [])].filter(w => w.length <= 200 && cleanName(w, mask)), words = all.slice(0, MAX_WORDS);
  if (!words.length) return true;
  const { rows: got, whole } = await rows(ask, `SELECT database, name FROM system.tables WHERE database NOT IN ('system', 'information_schema', 'INFORMATION_SCHEMA') AND name IN (${words.map(str).join(', ')}) LIMIT ${MAX_NAMES}`, source);
  if (!usable(store, commandId)) return false;
  const known = new Set(store.appSqlDeps(commandId).filter(d => d.kind === 'table').map(d => d.name.split('.')[0]));
  const byName = new Map<string, string[]>();
  for (const r of got) byName.set(String(r.name), [...byName.get(String(r.name)) ?? [], String(r.database)]);
  const deps: AppSqlDep[] = [];
  for (const [name, dbs] of byName) {
    // The same name in several databases (copies, backups): the one this app already reads from, when there is one.
    const near = dbs.filter(d => known.has(d) || words.includes(d));
    for (const d of near.length ? near : dbs) if (cleanName(`${d}.${name}`, mask)) deps.push({ kind: 'in_code', datasource: null, name: `${d}.${name}` });
  }
  return store.atomically(() => store.addAppSqlDeps(commandId, deps)) && all.length === words.length && whole && got.length < MAX_NAMES;
}
