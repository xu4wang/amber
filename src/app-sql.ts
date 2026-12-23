// The SQL an app really sends to the warehouse, kept so that Amber can tell which tables a report needs.
//   - Recorded on trial runs of a draft, where the call passes Amber (ExecutorHub.forward), so it is the final text,
//     with every name and condition the script filled in. Most apps build their SQL at run time; reading the code is not enough.
//   - Kept for good when the creator submits the draft for review. An app that goes live for its creator only
//     (self-use) needs nobody else's access, so its SQL is dropped, as is that of a dropped or replaced draft.
//   - It belongs to the command row that was tried out. A copy or a Store installation points to that row (sql_from).
//   - Only the query: never the rows it returned, nor the values in it (names, numbers, dates become ***). Values of the run's
//     secrets, and what looks like a credential, are masked everywhere else too.
//   - Of a query that failed, only that it did: in a broken query a value may stand where a name should be.
//   - What was read (app_sql_dep) is kept apart from the texts (app_sql): texts are capped, what they read is not.
//     When something could not be recorded there is a "gap" and the result is not `complete`: whoever compares it
//     with a person's access must not take "nothing found" for "nothing needed".
//   - `complete` speaks only of queries that were sent. A branch no trial reached is unknown to it.
//   - Done silently: nothing on the claim card. Every trial of a version adds to what is there.
//   - A trial run counts as recorded only once it says so itself ("done", written when it ends and every query of it was
//     recorded). Any trial run of the app without that — full disk, crash, still running — makes the result not `complete`.
// Recording must never get in the way of the query itself: any error here is logged, and that run is never "done".
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { NOT_KEPT, type AppSqlDep, type AppSqlRow, type Store } from './db.ts';
import { hideCredentials, hideValues, namesKey, sqlTables, withoutKeys } from './sql-tables.ts';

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

/** Tells queries apart by their real text, which is not what is kept: two queries that differ only in a secret look the
 *  same once masked. Keyed and never stored, so a fingerprint cannot be used to guess the secret; after a restart the
 *  same query counts as another one, which at worst keeps a gap open. */
const KEY = randomBytes(32);
const fingerprint = (...parts: unknown[]) => createHmac('sha256', KEY).update(JSON.stringify(parts)).digest('hex');

/** Trials under way with a query that could not be recorded. */
const failed = new Set<string>();
/** A query that worked, for the lookup in ClickHouse's own log (app-sql-log.ts). `gap`: stands for this one execution until it was found. `source`: the data source as sent. */
export interface Sent { gap: string; queryId: string | null; source: string | null; datasource: string | null; tables: string[] }
const sentBy = new Map<string, Sent[]>();
const MAX_LOOKUPS = 1000;
/** A name fit to be kept: without a secret of the run or a key in it. */
export const cleanName = (name: string, mask: (s: string) => string): boolean => mask(name) === name && !namesKey(name);

const isQuery = (service: string, method: string, path: string) => recordsSql(service) && method === 'POST' && path.split('?')[0] === '/amber/query';
// Submitted while a trial still runs: it counts. Rejected: replaced for now, and may come back (Flow drops it if not).
const trialOf = (store: Store, runId: string) => {
  const run = store.getRun(runId);
  const c = run?.channel.endsWith('.trial') ? store.getCommand(run.commandId) : undefined;
  return run && c && ['draft', 'pending', 'rejected'].includes(c.status) ? { run, c } : undefined;
};

/** A query of this trial went unrecorded for a reason only the caller knows. */
export const unrecorded = (runId: string): void => { failed.add(runId); };

/** What was recorded for this app may still be added to: it was not dropped, nor went live for its creator only. */
export const usable = (store: Store, commandId: string): boolean => {
  const c = store.getCommand(commandId);
  return !!c && !c.selfApproved && store.appSqlCount(commandId) > 0;
};

/** The trial ended. Returns its queries that still have to be looked up in ClickHouse's log. */
export function closeSql(store: Store, runId: string, commandId: string): Sent[] {
  const sent = sentBy.get(runId) ?? [];
  sentBy.delete(runId);
  try { if (!failed.delete(runId)) store.addAppSqlDep(commandId, { kind: 'done', datasource: null, name: runId }); } catch (e) { log('not closed', runId, (e as Error).message); }
  return sent;
}

/** `mask`: hides the values of the run's secrets. */
export function recordSql(store: Store, runId: string | undefined, service: string, method: string, path: string, body: Buffer, answer: Answer, mask: (s: string) => string = s => s): void {
  if (!runId || !isQuery(service, method, path)) return;
  let id: string | undefined;
  try {
    const t = trialOf(store, runId);
    if (!t) return;
    const { run, c } = t;
    id = c.id;
    let q: { sql?: unknown; datasource?: unknown };
    try { q = JSON.parse(body.toString('utf8')); } catch { return; }   // the service refuses it too
    if (typeof q?.sql !== 'string' || !q.sql.trim()) return;
    const source = typeof q.datasource === 'string' ? q.datasource : null, datasource = source && (cleanName(source, mask) ? source.slice(0, 100) : '***');
    // The person is part of it: another account may have another default database, or see other columns.
    const sqlHash = fingerprint(c.id, run.callerUnionId, service, source, q.sql);
    const before = store.appSqlOk(c.id, sqlHash);
    const { ok, queryId } = answered(answer);
    if (before && !ok) return;   // this person's very same query already worked: what it reads is known
    const sql = ok ? hideCredentials(mask(hideValues(q.sql))) : NOT_KEPT;
    const gap = `log:${randomUUID()}`, refused = `refused:${sqlHash.slice(0, 16)}`;
    const found = sqlTables(q.sql);
    // A name with a secret in it is not kept as it is, and what is left of it names no table.
    const tables = found.tables.filter(t => cleanName(t, mask));
    const unresolved = [...new Set([...found.tables.filter(t => !cleanName(t, mask)), ...found.unresolved].map(u => hideCredentials(mask(u))))];
    const deps: AppSqlDep[] = ok
      ? [...tables.map(name => ({ kind: 'table' as const, datasource, name })), ...unresolved.map(name => ({ kind: 'unresolved' as const, datasource, name }))]
      : [{ kind: 'gap', datasource: null, name: refused }];
    store.atomically(() => {
      let added = 0;
      const room = MAX_DEPS - store.appSqlDepCount(c.id);
      if (deps.length > room) store.addAppSqlDep(c.id, { kind: 'gap', datasource: null, name: 'too_many' });
      for (const d of deps.slice(0, Math.max(0, room))) if (store.addAppSqlDep(c.id, d)) added++;
      if (ok) { store.dropAppSqlGap(c.id, refused); store.addAppSqlDep(c.id, { kind: 'gap', datasource, name: gap }); }
      const n = before === undefined ? store.appSqlCount(c.id) : 0;
      if (before) return;
      if (n < MAX_KEPT || (ok && added && n < MAX_KEPT_NEW)) {
        store.addAppSql({ commandId: c.id, specHash: c.specHash, sqlHash, service, datasource, sql: sql.length > MAX_TEXT ? `${sql.slice(0, MAX_TEXT)}\n-- （太长，只保存了前 ${MAX_TEXT} 个字符）` : sql, tables: ok ? tables : [], unresolved: ok ? unresolved : [], ok, ranBy: run.callerUnionId, savedAt: c.status === 'pending' ? Date.now() : null });
      }
    });
    // Every execution is looked up in ClickHouse's log, also of a query seen before.
    if (ok) {
      const list = sentBy.get(runId) ?? [];
      if (list.length < MAX_LOOKUPS) sentBy.set(runId, [...list, { gap, queryId, source, datasource, tables: found.tables }]);
      else store.addAppSqlDep(c.id, { kind: 'gap', datasource: null, name: 'log:too_many' });
    }
  } catch (e) {
    failed.add(runId);
    log('not recorded', runId, (e as Error).message);
  }
}

/** Hides secret values, also as they look once escaped inside an SQL string. */
export function maskValues(values: string[]): (s: string) => string {
  const all = new Set<string>();
  for (const v of values) if (v.length >= 4) for (const x of [v, v.replaceAll("'", "''"), v.replaceAll('\\', '\\\\').replaceAll("'", "\\'"), v.replaceAll('\\', '\\\\').replaceAll("'", "''"), encodeURIComponent(v), Buffer.from(v).toString('base64')]) all.add(x);
  const list = [...all].sort((a, b) => b.length - a.length);
  return s => list.reduce((t, v) => t.split(v).join('***'), s);
}

/** data-mcp answers 200 for refused queries too; only `status: success` means it ran. Too big to relay: nobody saw that it did. */
function answered(a: Answer): { ok: boolean; queryId: string | null } {
  const no = { ok: false, queryId: null };
  if (!a.ok || a.status !== 200) return no;
  try {
    const r = JSON.parse(Buffer.from(a.body ?? '', 'base64').toString('utf8')) as { status?: unknown; query_id?: unknown };
    return r.status === 'success' ? { ok: true, queryId: typeof r.query_id === 'string' && /^[\w-]{1,100}$/.test(r.query_id) ? r.query_id : null } : no;
  } catch { return no; }
}

export interface AppSql {
  queries: AppSqlRow[]; tables: string[]; unresolved: string[];
  /** `db.table.column`, from ClickHouse's log. */
  columns: string[];
  /** Every query was found in that log. False: `columns` may lack some. */
  columnsComplete: boolean;
  /** Tables the code names that no trial read: perhaps a branch nobody tried. */
  maybe: string[];
  /** Words of the code that look like a table and were not found: perhaps no access, perhaps no table at all. */
  unseen: string[];
  /** The words of the code were compared with the tables there are. */
  codeChecked: boolean;
  /** The same with the data source each was read from. */
  deps: AppSqlDep[];
  /** Every query sent was recorded and worked. False: something may be missing from `tables`. */
  complete: boolean;
  /** Queries the service refused or that failed. */
  refused: number;
}

/** Tables written out in the code: after FROM or JOIN, or in a database the app reads from. */
export function tablesInCode(code: string, tables: string[]): string[] {
  const dbs = new Set(tables.map(t => t.split('.')[0]).filter(d => d !== 'system'));
  const out = new Set<string>();
  const N = '[`"]?([\\p{L}_][\\p{L}\\p{N}_]*)[`"]?';
  for (const m of code.matchAll(new RegExp(`\\b(?:from|join)\\s+${N}\\.${N}(?![\\p{L}\\p{N}_.])(?!\\s+import\\b)`, 'giu'))) if (m[1].toLowerCase() !== 'system') out.add(`${m[1]}.${m[2]}`);
  for (const m of code.matchAll(new RegExp(`(?<![\\p{L}\\p{N}_.])([\\p{L}_][\\p{L}\\p{N}_]*)\\.([\\p{L}_][\\p{L}\\p{N}_]*)(?![\\p{L}\\p{N}_({])`, 'gu'))) if (dbs.has(m[1])) out.add(`${m[1]}.${m[2]}`);
  return [...out].filter(t => !namesKey(t));
}

/** Words that look like a warehouse table: a layer's prefix and at least two more parts, dwd_x_y. By their looks only. */
const LOOKS_LIKE_TABLE = /(?<![\p{L}\p{N}_])(?:ods|dwd|dwm|dws|ads|dim|s)(?:_[\p{L}\p{N}]+){2,}(?![\p{L}\p{N}_])/gu;

/** `known`: tables and columns already accounted for. */
export function unseenInCode(code: string, known: string[]): string[] {
  code = withoutKeys(code);
  const last = new Set(known.map(k => k.split('.').at(-1)!));
  return [...new Set(code.match(LOOKS_LIKE_TABLE) ?? [])].filter(w => !last.has(w) && !last.has(w.replace(/_local$/, '')) && !namesKey(w)).sort();
}

/** For the reviewers: what the app reads and what the trials may have missed. Undefined: it does not query the warehouse. */
export function reviewNote(store: Store, c: { id: string; script: { code: string; services?: Record<string, unknown> } }, title = '查 CK 用到的表和字段', pending = false): { section: string; warning?: string } | undefined {
  if (!Object.keys(c.script.services ?? {}).some(recordsSql)) return undefined;
  const s = draftSql(store, c.id);
  const list = (l: string[], max: number) => l.slice(0, max).map(t => t.replace(/[`\s|]/g, ' ')).join('、') + (l.length > max ? ` 等 ${l.length} 个` : '');
  const code = (l: string[]) => l.map(t => `- \`${t.replace(/[`\n]/g, ' ')}\``).join('\n');
  const names = [
    s.maybe.length ? `代码里写到、但试运行没有查到的表：${list(s.maybe, 10)}` : '',
    s.unseen.length ? `代码里的疑似表名，尚未核对：${list(s.unseen, 10)}` : '',
    s.unresolved.length ? `认不出是哪张表：${list(s.unresolved, 10)}` : '',
  ].filter(Boolean);
  const general = [
    s.refused ? `有 ${s.refused} 条查询没有成功` : '',
    s.queries.length && !s.columnsComplete ? (pending ? '有的查询还在和 CK 日志核对，核对完会把结果写到审核文档末尾；末尾没有结果，就是还没核对完' : '有的查询在 CK 日志里没有找到') : '',
    s.queries.length && !s.codeChecked ? '代码里的表名没有核对完' : '',
    !s.queries.length ? '试运行没有查过数据' : !s.complete && !s.refused ? '有的查询没有记全，或和 CK 日志对不上' : '',
  ].filter(Boolean);
  const why = [...names, ...general];
  const cols = new Map<string, string[]>();
  for (const x of s.columns) { const t = s.tables.filter(t => x.startsWith(`${t}.`)).sort((a, b) => b.length - a.length)[0]; if (t) cols.set(t, [...cols.get(t) ?? [], x.slice(t.length + 1)]); }
  // db.t_local is where db.t keeps its rows: not worth a line of its own unless it reads more.
  const shown = s.tables.filter(t => !(t.endsWith('_local') && s.tables.includes(t.slice(0, -6)) && (cols.get(t) ?? []).every(x => cols.get(t.slice(0, -6))?.includes(x))));
  const section = [
    `## ${title}`,
    '试运行时实际查到的。没试到的条件不在里面；代码里的表名用试运行的人的权限核对，并且只比对名字，不同库的同名表分不出来。',
    shown.length ? shown.map(t => `- \`${t.replace(/[`\n]/g, ' ')}\`${cols.has(t) ? `：${cols.get(t)!.map(x => `\`${x.replace(/[`\n]/g, ' ')}\``).join('、')}` : ''}`).join('\n') : '（无）',
    s.maybe.length ? `**⚠️ 可能漏了的表**：代码里写到，但试运行没有查到。请让创建人换个条件再试运行一次，或确认用不到。\n\n${code(s.maybe)}` : '',
    s.unseen.length ? `**⚠️ 疑似表名，尚未核对**：代码里有这些像表名的词，用试运行的人的账号没有查到。可能是他没有权限，也可能不是表。请确认会不会用到。\n\n${code(s.unseen)}` : '',
    s.unresolved.length ? `**⚠️ 认不出是哪张表**\n\n${code(s.unresolved)}` : '',
    general.length ? `**⚠️ 可能不全**：${general.join('；')}。` : '',
  ].filter(Boolean).join('\n\n');
  return { section, ...(why.length ? { warning: `⚠️ 查 CK 的表可能不全。${why.join('；')}。请让创建人补试，或确认用不到。` } : {}) };
}

/** What this version sent on its trial runs so far. */
export function draftSql(store: Store, commandId: string): AppSql {
  const all = store.appSqlDeps(commandId);
  const names = (kind: AppSqlDep['kind']) => [...new Set(all.filter(d => d.kind === kind).map(d => d.name))].sort();
  const gaps = names('gap').filter(g => !g.startsWith('log:') && g !== 'code'), tables = names('table');
  const code = withoutKeys(store.getCommand(commandId)?.script.code ?? '');
  const done = new Set(names('done')), recorded = store.trialRunIds(commandId).every(id => done.has(id));
  const maybe = [...new Set([...names('in_code'), ...tablesInCode(code, tables)])].filter(t => !tables.includes(t) && !(t.endsWith('_local') && tables.includes(t.slice(0, -6)))).sort();
  return { queries: store.appSqlOf(commandId), tables, unresolved: names('unresolved'), columns: names('column'), columnsComplete: !all.some(d => d.kind === 'gap' && d.name.startsWith('log:')) && recorded,
    maybe, unseen: unseenInCode(code, [...tables, ...maybe, ...names('in_code'), ...names('column')]),
    deps: all.filter(d => d.kind === 'table' || d.kind === 'unresolved' || d.kind === 'column'), complete: !gaps.length && recorded, codeChecked: !all.some(d => d.kind === 'gap' && d.name === 'code'), refused: gaps.filter(g => g.startsWith('refused:')).length };
}

/** What was kept for this version, or undefined when nothing was: approved before Amber kept SQL, or no trial sent
 *  any. Undefined means unknown, not "reads no table". */
export function savedSql(store: Store, c: { id: string }): AppSql | undefined {
  const id = store.getMeta(c.id).sqlFrom ?? c.id;
  if (['draft', undefined].includes(store.getCommand(id)?.status)) return undefined;
  const s = draftSql(store, id);
  return s.queries.length || s.deps.length || !s.complete ? s : undefined;
}
