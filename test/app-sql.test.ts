// The SQL an app sends to the warehouse: recorded on trial runs, kept when the draft is submitted for review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { NOT_KEPT } from '../src/db.ts';
import { makeEnv, activate, script, urlButton, GROUP } from './env.ts';
import { FakeFeishu } from './fake-feishu.ts';
import { secretVault } from '../src/engine.ts';
import { LOG_WAITS, readLog, settled } from '../src/app-sql-log.ts';
import { SQL_LOG_WAIT } from '../src/flow.ts';
import { hideCredentials, hideValues, sqlTables } from '../src/sql-tables.ts';
import { MAX_KEPT, MAX_DEPS, closeSql, recordSql, draftSql, savedSql, reviewNote, tablesInCode, maskValues, unseenInCode } from '../src/app-sql.ts';

LOG_WAITS.list = [0.02, 0.02, 0.02];

const T = (sql: string) => sqlTables(sql).tables;
const U = (sql: string) => sqlTables(sql).unresolved;

test('tables: joins, comma lists, subqueries, unions, quotes, aliases, comments', () => {
  assert.deepEqual(T('SELECT a FROM dw.orders'), ['dw.orders']);
  assert.deepEqual(T('select * from dw.a x join `dw`.`b` as y on x.i=y.i LEFT ANY JOIN "dw"."c" FINAL USING (i)'), ['dw.a', 'dw.b', 'dw.c']);
  assert.deepEqual(T('SELECT 1 FROM dw.a AS x, dw.b y, (SELECT 1 FROM dw.c) z, dw.d WHERE 1'), ['dw.a', 'dw.b', 'dw.d', 'dw.c']);
  assert.deepEqual(T('SELECT 1 FROM dw.a FINAL UNION ALL SELECT 2 FROM dw.b PREWHERE x=1'), ['dw.a', 'dw.b']);
  assert.deepEqual(T("SELECT 'from dw.no' -- from dw.no2\n/* from dw.no3 /* join dw.no4 */ from dw.no5 */ FROM dw.yes"), ['dw.yes']);
  assert.deepEqual(T("SELECT 'it''s \\' from dw.no' FROM dw.yes"), ['dw.yes']);
  assert.deepEqual(T('SELECT 1 FROM dw.a WHERE id IN (SELECT id FROM dw.b) AND (SELECT max(d) FROM dw.c) > 1'), ['dw.a', 'dw.b', 'dw.c']);
  assert.deepEqual(T('SELECT 1 FROM ((SELECT 1 FROM dw.a) UNION ALL (SELECT 1 FROM dw.b))'), ['dw.a', 'dw.b']);
  assert.deepEqual(T('SELECT 1 FROM (dw.a AS x INNER JOIN dw.b AS y ON x.i = y.i)'), ['dw.a', 'dw.b']);
  assert.deepEqual(T('SELECT 1 FROM 数仓.交易表 t GLOBAL LEFT JOIN dw.2024_x ON 1'), ['数仓.交易表', 'dw.2024_x']);
  assert.deepEqual(T('FROM dw.a SELECT x'), ['dw.a']);
  assert.deepEqual(U('SELECT 1 FROM dw.a'), []);
});

test('tables: what looks like a table and is not', () => {
  for (const sql of [
    'SELECT extract(day FROM d), trim(BOTH \' \' FROM s), substring(s FROM 2) FROM dw.a',
    'WITH t AS (SELECT * FROM dw.a), u AS (SELECT * FROM t) SELECT * FROM u JOIN t ON 1',
    'WITH a AS (SELECT * FROM dw.a) SELECT * FROM a',
    'WITH (SELECT 1) AS n, 5 AS m SELECT n FROM dw.a',
    'SELECT x FROM dw.a ARRAY JOIN arr AS x LEFT ARRAY JOIN b.c AS y',
    'SELECT number FROM numbers(10) n, dw.a',
    'SELECT a.from, t.join FROM dw.a t',
  ]) assert.deepEqual(sqlTables(sql), { tables: ['dw.a'], unresolved: [] }, sql);
});

test('tables: what cannot be tied to a table is reported, not dropped', () => {
  assert.deepEqual(sqlTables('SELECT 1 FROM orders'), { tables: [], unresolved: ['orders'] });
  assert.deepEqual(U("SELECT 1 FROM remote('h', dw.a)"), ['remote(…)']);
  assert.deepEqual(U("SELECT dictGet('dw.d', 'n', id) FROM dw.a"), ["dictGet('dw.d')"]);
  assert.deepEqual(U('SELECT 1 FROM dw.a WHERE id IN dw.ids'), ['IN dw.ids']);
  assert.deepEqual(U('SELECT 1 FROM {t:Identifier}'), ['{']);
  // A CTE's name means the CTE only where the CTE can be seen.
  assert.deepEqual(U('SELECT 1 FROM (WITH t AS (SELECT 1 FROM dw.a) SELECT 1 FROM t) JOIN t ON 1'), ['t']);
});

test('tables: nothing after SAMPLE, JOIN, ON, USING or ARRAY JOIN is lost', () => {
  for (const [sql, want] of [
    ['SELECT * FROM demo.a SAMPLE 1/2, demo.b', 'demo.a demo.b'],
    ['SELECT * FROM demo.a t FINAL SAMPLE 1/2 OFFSET 1/4, demo.b', 'demo.a demo.b'],
    ['SELECT * FROM demo.a CROSS JOIN demo.b, demo.c', 'demo.a demo.b demo.c'],
    ['SELECT * FROM demo.a x JOIN demo.b y ON x.i = y.i AND has([1,2], x.j), demo.c z JOIN demo.d USING (i, j), demo.e WHERE 1', 'demo.a demo.b demo.c demo.d demo.e'],
    ['SELECT * FROM demo.a x JOIN demo.b y ON x.format = y.window AND format = 1 AND x.k IN [1, 2], demo.c', 'demo.a demo.b demo.c'],
    ['SELECT * FROM demo.a JOIN demo.b USING i, j LEFT JOIN demo.c USING i', 'demo.a demo.b demo.c'],
    ['SELECT * FROM demo.a ARRAY JOIN x, y.z AS q JOIN demo.b ON 1', 'demo.a demo.b'],
    ['SELECT * FROM ((demo.a CROSS JOIN demo.b), demo.c) JOIN demo.d ON 1, demo.e', 'demo.a demo.b demo.c demo.d demo.e'],
    ['SELECT * FROM demo.a, (SELECT 1 FROM demo.b SAMPLE 0.1, demo.c) s, demo.d', 'demo.a demo.b demo.c demo.d'],
    ['SELECT 1 FROM demo.a ORDER BY x, y LIMIT 1, 2 UNION ALL SELECT 1 FROM demo.b', 'demo.a demo.b'],
    ['SELECT 1 FROM demo.a GROUP BY x, demo.y SETTINGS a = 1, b = 2', 'demo.a'],
  ]) { const r = sqlTables(sql); assert.deepEqual([r.tables.sort().join(' '), r.unresolved], [want, []], sql); }
  assert.deepEqual(U('DESCRIBE TABLE dw.a'), ['DESCRIBE']);
  assert.deepEqual(sqlTables("SELECT $q$it's from dw.no$q$, $$'$$ FROM demo.a"), { tables: ['demo.a'], unresolved: [] });
  for (const f of ['in(id, demo.b)', 'NOT in(id, demo.b)', 'x = 1 AND notIn((a, b), demo.b)', 'globalIn(id, demo.b)']) assert.deepEqual(sqlTables(`SELECT * FROM demo.a WHERE ${f}`), { tables: ['demo.a'], unresolved: ['IN demo.b'] }, f);
  for (const f of ['id IN (a, b)', "t.id NOT IN ('x', 'y')", 'in(id, (1, 2))', '(a, b) IN (c, d)', 'in(id, [1])']) assert.deepEqual(U(`SELECT * FROM demo.a WHERE ${f}`), [], f);
});

test('credentials in the SQL are hidden, the rest stays word for word', () => {
  assert.equal(hideCredentials("SELECT 1 FROM remote('h:9000', dw.a, 'u', concat('p', 'w')) WHERE x = '曼谷'"), "SELECT 1 FROM remote('***', dw.a, '***', concat('***', '***')) WHERE x = '曼谷'");
  assert.doesNotMatch(hideCredentials(`SELECT '${'eyJhbGciOiJI' + 'UzI1NiJ9.eyJzdWIi.abc'}', 'sk-${'a1'.repeat(12)}' -- ${'Ab3'.repeat(15)}`), /eyJ|sk-|Ab3/);
  const ghp = 'ghp_' + 'aB3'.repeat(12);
  for (const s of [`SELECT 'Bearer ${ghp}'`, `SELECT 1 -- Bearer ${ghp}`, `SELECT 1 /* ${ghp} */`, `SELECT $x$${ghp}$x$`, `SELECT "${ghp}"`]) assert.ok(!hideCredentials(s).includes('aB3'), s);
  assert.equal(hideCredentials('SELECT 1 FROM remote($q$h$q$, dw.a, $q$SYNTHETIC_PASS$q$)'), "SELECT 1 FROM remote('***', dw.a, '***')");
  const plain = "SELECT m FROM dw.a_rather_long_made_up_table_name_for_this_test_2024 WHERE ds = '2020-01-01' AND id IN ('id12345', '曼谷')";
  assert.equal(hideCredentials(plain), plain);
  const m = maskValues(["it's\\me", 'abc']);
  assert.equal(m("a = 'it''s\\\\me' or 'it\\'s\\\\me' or 'abc'"), "a = '***' or '***' or 'abc'", 'as escaped in SQL too; very short values are left');
});

test('tables: broken SQL does not hang or throw', () => {
  for (const sql of ['', '(', "'", 'FROM', 'SELECT 1 FROM', 'SELECT 1 FROM dw.', 'JOIN', '/*', 'FROM a,', '((((', ')))) FROM dw.a']) sqlTables(sql);
  const t0 = Date.now();
  sqlTables('SELECT ' + '('.repeat(20000) + ' FROM dw.a' + ', dw.b'.repeat(20000));
  assert.ok(Date.now() - t0 < 5000);
});

/** Stands in for data-mcp: refuses SQL with "bad", answers the rest. */
async function warehouse() {
  const srv = createServer((req, res) => {
    let b = '';
    req.on('data', c => b += c).on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(b.includes('bad') ? { status: 'validation_error' } : { status: 'success', rows: [{ secret: 'ROWDATA' }] }));
    });
  });
  const port = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)));
  return { services: { 'data-mcp': { audience: 'data-mcp', tcpPort: port } }, close: () => { srv.close(); srv.closeAllConnections?.(); } };
}

/** Queries the table named by the parameter `t`, built at run time. */
const code = `import json,sys,urllib.request
i=json.load(sys.stdin); s=i["services"]["data-mcp"]; toks=iter(s["tokens"])
op=urllib.request.build_opener(urllib.request.ProxyHandler({}))
def q(sql):
    op.open(urllib.request.Request("http://127.0.0.1:%d/amber/query" % s["tcpPort"], data=json.dumps({"sql":sql,"datasource":"tchouse-c"}).encode(), headers={"Authorization":"Amber "+next(toks),"Content-Type":"application/json"}), timeout=10).read()
q("SELECT 1 FROM dw." + i["params"]["t"])
q("SELECT 1 FROM dw.bad")
print("ok")`;
const draft = (name: string) => ({ chatId: GROUP, chatType: 'group', name, params: [{ name: 't', required: true }], script: script(code, { services: { 'data-mcp': {} } }) });

/** One trial run, waited for to its end (a trial clears trialBy when it starts and sets it when it succeeds). */
async function trial(env: any, u: any, r: any, t: string) {
  await env.click(u, r.claimMessageId, { a: 'claim_try', c: r.id }, { t });
  await env.waitFor(() => draftSql(env.amber.store, r.id).tables.includes(`dw.${t}`) && env.amber.store.getMeta(r.id).trialBy);
  return FakeFeishu.text(env.fake.cardOf(r.claimMessageId));
}

async function login(env: any, u: any): Promise<string> {
  await env.dm(u, '登录');
  const r = await fetch(urlButton(env.fake.sent.at(-1)!.card)!, { redirect: 'manual' });
  return r.headers.get('set-cookie')!.split(';')[0];
}

test('SQL of every trial is recorded without telling anyone, and kept on submission', async () => {
  const w = await warehouse();
  const env = await makeEnv({ services: w.services });
  try {
    const store = env.amber.store;
    const r = await env.submit(draft('查数'));
    await trial(env, env.bob, r, 'orders');
    const card = await trial(env, env.bob, r, 'refunds');
    assert.doesNotMatch(card, /记下|用到的表|dw\.orders/, 'nothing about it on the card');
    assert.deepEqual(draftSql(store, r.id).tables, ['dw.orders', 'dw.refunds'], 'a refused query is not counted');
    assert.ok(store.appSqlOf(r.id).every(q => q.savedAt === null), 'not kept before submission');
    assert.equal(savedSql(store, { id: r.id }), undefined);
    assert.equal(draftSql(store, r.id).complete, false, 'a refused query leaves the list incomplete');
    (env.amber.bot as any).nameCache.set(env.bob.unionId, '旧名');
    (env.amber.bot as any).askName = async (u: string) => u === env.bob.unionId ? '小波' : undefined;
    await env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    await env.approveLatest();
    const kept = store.appSqlOf(r.id);
    assert.deepEqual(kept.filter(q => q.ok).map(q => q.sql), ['SELECT 1 FROM dw.orders', 'SELECT 1 FROM dw.refunds']);
    assert.ok(kept.every(q => q.savedAt && q.datasource === 'tchouse-c' && q.ranBy === env.bob.unionId));
    const by = store.getSubmission(r.id)!;
    assert.deepEqual([by.unionId, by.name], [env.bob.unionId, '小波'], 'the name of now, not a remembered one');
    assert.doesNotMatch(JSON.stringify(kept), /ROWDATA|Amber ey/, 'no rows, no credentials');
    // A formal run records nothing.
    const run = await env.api('POST', '/v1/runs', { chatId: GROUP, chatType: 'group', label: 'TestBot', user: env.bob.email, command: '查数', args: { t: 'later' } });
    assert.equal(run.body.ok, true, JSON.stringify(run.body));
    assert.equal(store.appSqlOf(r.id).length, kept.length);
    // Website: only an admin sees it.
    const see = async (u: any, scope: string) => (await fetch(`http://127.0.0.1:${env.webPort}/web/api/commands/${r.id}/source?scope=${encodeURIComponent(scope)}`, { headers: { cookie: await login(env, u) } })).json() as any;
    const seen = await see(env.alice, `group:${GROUP}`), s = seen.sql;
    assert.deepEqual([seen.submission.unionId, seen.submission.name], [env.bob.unionId, '小波']);
    assert.deepEqual(s.tables, ['dw.orders', 'dw.refunds']);
    assert.deepEqual(s.queries.map((q: any) => q.sql), ['SELECT 1 FROM dw.orders', 'SELECT 1 FROM dw.refunds']);
    const own = await see(env.bob, `group:${GROUP}`);
    assert.equal(own.ok, true);
    assert.equal('sql' in own || 'submission' in own, false);
  } finally { await env.close(); w.close(); }
});

test('a new version keeps its own SQL; the old one stays', async () => {
  const w = await warehouse();
  const env = await makeEnv({ services: w.services });
  try {
    const store = env.amber.store;
    const v1 = await activate(env, draft('换表'), env.bob, { t: 'a' });
    const v2 = await activate(env, { ...draft('换表'), script: script(code + '\n#v2', { services: { 'data-mcp': {} } }) }, env.bob, { t: 'b' });
    assert.deepEqual(draftSql(store, v1).tables, ['dw.a']);
    assert.deepEqual(draftSql(store, v2).tables, ['dw.b']);
  } finally { await env.close(); w.close(); }
});

test('dropped, replaced and self-use drafts leave no SQL behind', async () => {
  const w = await warehouse();
  const env = await makeEnv({ services: w.services, selfUse: { services: ['data-mcp'] } } as any);
  try {
    const store = env.amber.store;
    const a = await env.submit(draft('丢弃'));
    await trial(env, env.bob, a, 'x');
    await env.click(env.bob, a.claimMessageId, { a: 'claim_drop', c: a.id });
    assert.equal(store.appSqlOf(a.id).length, 0);
    const b = await env.submit(draft('自用'));
    await trial(env, env.bob, b, 'y');
    await env.click(env.bob, b.claimMessageId, { a: 'claim_self', c: b.id });
    assert.equal(store.getCommand(b.id)!.status, 'active');
    assert.equal(store.appSqlOf(b.id).length, 0);
  } finally { await env.close(); w.close(); }
});

test('a submission Feishu refuses goes back to a draft with its SQL not yet kept', async () => {
  const w = await warehouse();
  const env = await makeEnv({ services: w.services });
  try {
    const store = env.amber.store;
    const r = await env.submit(draft('退回'));
    await trial(env, env.bob, r, 'x');
    const flow = (env.amber.bot as any).flow ?? (env.amber as any).flow;
    const review = flow.review, start = review.startApproval;
    review.startApproval = async () => { throw new Error('down'); };
    await env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    assert.equal(store.getCommand(r.id)!.status, 'draft');
    assert.ok(store.appSqlOf(r.id).length && store.appSqlOf(r.id).every(q => q.savedAt === null));
    assert.equal(store.getSubmission(r.id), undefined, 'not submitted after all');
    review.startApproval = start;
    await env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    assert.ok(store.appSqlOf(r.id).every(q => q.savedAt));
  } finally { await env.close(); w.close(); }
});

test('hundreds of near-identical queries: capped, but a new table is still kept', async () => {
  const env = await makeEnv();
  try {
    const store = env.amber.store;
    const r = await env.submit({ chatId: GROUP, chatType: 'group', name: '很多', params: [], script: script('print(1)') });
    const c = store.getCommand(r.id)!;
    const run = store.startRun({ commandId: c.id, specHash: c.specHash, channel: 'bot.trial', callerUnionId: env.bob.unionId, chatId: GROUP, args: {} });
    const ok = { ok: true, status: 200, body: Buffer.from('{"status":"success"}').toString('base64') };
    const send = (sql: string) => recordSql(store, run, 'data-mcp', 'POST', '/amber/query', Buffer.from(JSON.stringify({ sql })), ok);
    for (let i = 0; i < MAX_KEPT + 50; i++) send(`SELECT ${i} FROM dw.a`);
    assert.equal(store.appSqlOf(c.id).length, MAX_KEPT);
    send('SELECT 1 FROM dw.z');
    assert.deepEqual(draftSql(store, c.id).tables, ['dw.a', 'dw.z']);
    // Not JSON, no SQL, another service: ignored, never an error.
    recordSql(store, run, 'data-mcp', 'POST', '/amber/query', Buffer.from('x'), ok);
    recordSql(store, run, 'llm', 'POST', '/amber/query', Buffer.from('{"sql":"SELECT 1"}'), ok);
    assert.equal(store.appSqlOf(c.id).length, MAX_KEPT + 1);
    closeSql(store, run, c.id);
    // Same table, another data source: a dependency of its own.
    const from = (sql: string, datasource?: string, a: any = ok) => recordSql(store, run, 'data-mcp', 'POST', '/amber/query', Buffer.from(JSON.stringify({ sql, datasource })), a);
    from('SELECT 2 FROM dw.a', 'other');
    assert.ok(draftSql(store, c.id).deps.some(d => d.name === 'dw.a' && d.datasource === 'other'));
    // Far past every cap on texts, what is read is still known.
    for (let i = 0; i < 1000; i++) send(`SELECT 1 FROM dw.t${i}`);
    send('SELECT 1 FROM demo.new_table, remote(\'h\')');
    let s = draftSql(store, c.id);
    assert.equal(s.queries.length, 1000);
    assert.ok(s.tables.includes('demo.new_table') && s.unresolved.includes('remote(…)') && s.complete);
    // Refused: incomplete, until the same query works.
    from('SELECT 1 FROM dw.late', undefined, { ok: true, status: 200, body: Buffer.from('{"status":"forbidden"}').toString('base64') });
    assert.deepEqual([draftSql(store, c.id).complete, draftSql(store, c.id).refused], [false, 1]);
    from('SELECT 1 FROM dw.late');
    assert.equal(draftSql(store, c.id).complete, true);
    // More than can be listed, or a failure to record: said so, never silent.
    send('SELECT 1 FROM ' + Array.from({ length: MAX_DEPS }, (_, i) => `dw.x${i}`).join(', '));
    assert.equal(draftSql(store, c.id).complete, false);
    store.dropAppSql(c.id);
    const add = store.addAppSql;
    send('SELECT 1 FROM dw.a');
    assert.equal(draftSql(store, c.id).complete, false, 'a trial under way');
    closeSql(store, run, c.id);
    assert.equal(draftSql(store, c.id).complete, true);
    const run2 = store.startRun({ commandId: c.id, specHash: c.specHash, channel: 'bot.trial', callerUnionId: env.bob.unionId, chatId: GROUP, args: {} });
    const dep = store.addAppSqlDep;
    store.addAppSql = store.addAppSqlDep = () => { throw new Error('disk'); };
    recordSql(store, run2, 'data-mcp', 'POST', '/amber/query', Buffer.from('{"sql":"SELECT 1 FROM dw.b"}'), ok);
    store.addAppSql = add;
    store.addAppSqlDep = dep;
    closeSql(store, run2, c.id);
    s = draftSql(store, c.id);
    assert.deepEqual([s.tables, s.complete], [['dw.a'], false], 'all of a query or nothing, and the gap stays');
    assert.ok(!store.appSqlDeps(c.id).some(d => d.kind === 'done' && d.name === run2), 'from the database alone, so a restart does not forget it');
    // Recording stays quick with large texts kept.
    store.dropAppSql(c.id);
    for (let i = 0; i < MAX_KEPT; i++) store.addAppSql({ commandId: c.id, specHash: c.specHash, sqlHash: `h${i}`, service: 'data-mcp', datasource: null, sql: 'x'.repeat(400_000), tables: [], unresolved: [], ok: true, ranBy: 'u', savedAt: null });
    const t0 = performance.now();
    send('SELECT 1 FROM dw.quick');
    assert.ok(performance.now() - t0 < 50, `${performance.now() - t0} ms`);
  } finally { await env.close(); }
});

test('scenes where the code alone does not show the table: Chinese inputs, names in variables, SQL in pieces', async () => {
  const w = await warehouse();
  const env = await makeEnv({ services: w.services });
  try {
    const store = env.amber.store;
    // 粒度 / 指标 are Chinese words a person types; the script turns them into a table and a column. No full SQL text anywhere in it.
    const py = `import json,sys,urllib.request
i=json.load(sys.stdin); p=i["params"]; s=i["services"]["data-mcp"]; toks=iter(s["tokens"])
op=urllib.request.build_opener(urllib.request.ProxyHandler({}))
def q(sql):
    op.open(urllib.request.Request("http://127.0.0.1:%d/amber/query" % s["tcpPort"], data=json.dumps({"sql":sql}).encode(), headers={"Authorization":"Amber "+next(toks),"Content-Type":"application/json"}), timeout=10).read()
表={"按天":"dw.日汇总表","按月":"dw.monthly"}[p["period"]]
列={"交易额":"amt","毛利":"profit"}[p["metric"]]
头="WITH base AS (SELECT " + 列 + ", mch FROM " + 表 + ")"
尾=" WHERE m.name LIKE '%" + p["who"] + "%'"
q(头 + " SELECT * FROM base b JOIN dw.merchant m ON b.mch = m.id" + 尾)
q("SELECT * FROM dw." + "ord" + "ers")
if p.get("refund") == "是": q("SELECT 1 FROM dw.refund")
print("完成 " + p["who"])`;
    const r = await env.submit({ chatId: GROUP, chatType: 'group', name: '中文入参', script: script(py, { services: { 'data-mcp': {} } }), params: ['period', 'metric', 'who', 'refund'].map(name => ({ name, required: name !== 'refund' })) });
    const go = async (form: Record<string, string>, n: number) => {
      await env.click(env.bob, r.claimMessageId, { a: 'claim_try', c: r.id }, form);
      await env.waitFor(() => draftSql(store, r.id).queries.length === n && store.getMeta(r.id).trialBy);
    };
    await go({ period: '按天', metric: '毛利', who: '曼谷 from dw.假表 商户' }, 2);
    const first = draftSql(store, r.id);
    assert.deepEqual(first.tables, ['dw.merchant', 'dw.orders', 'dw.日汇总表'], 'text typed by a person is not read as a table');
    assert.deepEqual(first.unresolved, []);
    assert.equal(first.queries[0].sql, "WITH base AS (SELECT profit, mch FROM dw.日汇总表) SELECT * FROM base b JOIN dw.merchant m ON b.mch = m.id WHERE m.name LIKE '***'", 'the final SQL, without what the person typed');
    // Another choice, and the branch the first run did not take: both add to what is there.
    await go({ period: '按月', metric: '交易额', who: '清迈', refund: '是' }, 4);
    assert.deepEqual(draftSql(store, r.id).tables, ['dw.merchant', 'dw.monthly', 'dw.orders', 'dw.refund', 'dw.日汇总表']);
    await env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    assert.equal(store.appSqlOf(r.id).filter(q => q.savedAt).length, 4);
  } finally { await env.close(); w.close(); }
});

test('same app in two chats: each keeps its own SQL; a rejected one changes nothing for the other', async () => {
  const w = await warehouse();
  const env = await makeEnv({ services: w.services });
  try {
    const store = env.amber.store;
    const a = await activate(env, draft('同名'), env.bob, { t: 'a' });
    const ca = store.getCommand(a)!;
    const b = store.insertCommand({ ...ca, chatId: 'oc_other', ownerUnionId: env.carol.unionId, status: 'draft' });
    assert.equal(b.specHash, ca.specHash);
    const run = store.startRun({ commandId: b.id, specHash: b.specHash, channel: 'bot.trial', callerUnionId: env.carol.unionId, chatId: 'oc_other', args: {} });
    recordSql(store, run, 'data-mcp', 'POST', '/amber/query', Buffer.from('{"sql":"SELECT 1 FROM dw.b"}'), { ok: true, status: 200, body: Buffer.from('{"status":"success"}').toString('base64') });
    store.setStatus(b.id, 'pending');
    store.saveAppSql(b.id, true);
    assert.deepEqual([savedSql(store, ca)!.tables, savedSql(store, b)!.tables], [['dw.a'], ['dw.b']]);
    // A copy under another name (another spec hash) leads to the version it was copied from.
    const copy = store.insertCommand({ ...ca, name: '改名', line: '改名#1', status: 'active' });
    assert.equal(savedSql(store, copy), undefined);
    store.setMeta(copy.id, { sqlFrom: a });
    assert.deepEqual(savedSql(store, copy)!.tables, ['dw.a']);
  } finally { await env.close(); w.close(); }
});

test('a replacement that cannot be delivered gives the old draft back with its SQL, whatever else was dropped meanwhile', async () => {
  const w = await warehouse();
  const env = await makeEnv({ services: w.services });
  try {
    const store = env.amber.store;
    const dm = 'oc_dmbobagent';
    env.fake.chats.set(dm, { mode: 'p2p', name: '', members: new Set(['BOT', env.bob.unionId]) });
    const mine = { ...draft('被替换'), chatId: dm, chatType: 'p2p', claimer: env.bob.email };
    const a = await env.submit(mine);
    assert.ok(a.id, JSON.stringify(a));
    await trial(env, env.bob, a, 'x');
    const other = await env.submit(draft('无关'));
    const flow = (env.amber.bot as any).flow ?? (env.amber as any).flow;
    const send = flow.send;
    let failed = 0;
    flow.send = async () => {
      failed++;
      assert.equal(store.getCommand(a.id)!.status, 'rejected');
      await env.click(env.bob, other.claimMessageId, { a: 'claim_drop', c: other.id });
      throw new Error('down');
    };
    const again = { ...mine, script: script(code + '\n#2', { services: { 'data-mcp': {} } }) };
    await env.submit(again).catch(() => {});
    flow.send = send;
    assert.equal(failed, 1);
    assert.equal(store.getCommand(other.id)!.status, 'rejected');
    assert.equal(store.getCommand(a.id)!.status, 'draft');
    assert.deepEqual(draftSql(store, a.id).tables, ['dw.x']);
    await env.submit(again);
    assert.equal(store.getCommand(a.id)!.status, 'rejected');
    assert.equal(store.appSqlOf(a.id).length + store.appSqlDepCount(a.id), 0);
  } finally { await env.close(); w.close(); }
});

test('reviewers that cannot be resolved: the draft stays a draft and can be submitted later', async () => {
  const w = await warehouse();
  const env = await makeEnv({ services: w.services });
  try {
    const store = env.amber.store;
    const r = await env.submit(draft('审核人'));
    await trial(env, env.bob, r, 'x');
    const flow = (env.amber.bot as any).flow ?? (env.amber as any).flow;
    const ids = flow.reviewerOpenIds;
    flow.reviewerOpenIds = [];
    await env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    assert.equal(store.getCommand(r.id)!.status, 'draft');
    assert.ok(store.appSqlOf(r.id).every(q => q.savedAt === null));
    flow.reviewerOpenIds = ids;
    await env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    assert.equal(store.getCommand(r.id)!.status, 'pending');
  } finally { await env.close(); w.close(); }
});

test('a secret the script puts into its SQL is not kept', async () => {
  const w = await warehouse();
  const env = await makeEnv({ services: w.services });
  try {
    const store = env.amber.store;
    const r = await env.submit(draft('密钥'));
    const c = store.getCommand(r.id)!;
    const run = store.startRun({ commandId: c.id, specHash: c.specHash, channel: 'bot.trial', callerUnionId: env.bob.unionId, chatId: GROUP, args: {} });
    for (const status of ['success', 'forbidden']) recordSql(store, run, 'data-mcp', 'POST', '/amber/query', Buffer.from(JSON.stringify({ sql: `SELECT '${status}', 1 FROM dw.a, remote('h', dw.b, 'u', 'pw-in-remote') WHERE 'SYNTHETIC_TOKEN' != ''` })), { ok: true, status: 200, body: Buffer.from(JSON.stringify({ status })).toString('base64') }, maskValues(['SYNTHETIC_TOKEN']));
    const s = draftSql(store, r.id);
    assert.equal(s.queries.length, 2);
    assert.doesNotMatch(JSON.stringify(s), /SYNTHETIC_TOKEN|pw-in-remote/);
    assert.deepEqual([s.tables, s.unresolved], [['dw.a'], ['remote(…)']]);
  } finally { await env.close(); w.close(); }
});

test('the run itself says which values are secret: one read from the vault is masked in what is kept', async () => {
  const w = await warehouse();
  const env = await makeEnv({ services: w.services });
  try {
    const store = env.amber.store;
    secretVault()!.set({ chatId: GROUP, name: '用密钥' }, 'API_TOKEN', 'vault-token-AAAA', env.bob.unionId);
    const leaky = code.replace('q("SELECT 1 FROM dw.bad")', 'q("SELECT 1 FROM dw.s WHERE k = \'" + i["secrets"]["API_TOKEN"] + "\'")');
    const r = await env.submit({ ...draft('用密钥'), script: script(leaky, { services: { 'data-mcp': {} }, secrets: ['API_TOKEN'] }) });
    await trial(env, env.bob, r, 'a');
    assert.deepEqual(store.appSqlOf(r.id).map(q => q.sql), ['SELECT 1 FROM dw.a', "SELECT 1 FROM dw.s WHERE k = '***'"]);
  } finally { await env.close(); w.close(); }
});

test('masking hides a secret without mixing up queries or tables', async () => {
  const env = await makeEnv();
  try {
    const store = env.amber.store;
    const r = await env.submit({ chatId: GROUP, chatType: 'group', name: '指纹', params: [], script: script('print(1)') });
    const c = store.getCommand(r.id)!;
    const run = store.startRun({ commandId: c.id, specHash: c.specHash, channel: 'bot.trial', callerUnionId: env.bob.unionId, chatId: GROUP, args: {} });
    const send = (sql: string, status: string) => recordSql(store, run, 'data-mcp', 'POST', '/amber/query', Buffer.from(JSON.stringify({ sql })), { ok: true, status: 200, body: Buffer.from(JSON.stringify({ status })).toString('base64') }, maskValues(['secret-one', 'secret-two', 'synthetic']));
    send("SELECT 1 FROM demo.a WHERE k = 'secret-one'", 'forbidden');
    send("SELECT 1 FROM demo.a WHERE k = 'secret-two'", 'success');
    let s = draftSql(store, c.id);
    assert.deepEqual([s.complete, s.refused, s.queries.length], [false, 1, 2]);
    assert.deepEqual(s.queries.map(q => q.sql), [NOT_KEPT, "SELECT 1 FROM demo.a WHERE k = '***'"]);
    send('SELECT 1 FROM demo.synthetic_table', 'success');
    s = draftSql(store, c.id);
    assert.deepEqual([s.tables, s.unresolved], [['demo.a'], ['demo.***_table']]);
  } finally { await env.close(); }
});

test('a draft whose SQL cannot be kept stays a draft', async () => {
  const w = await warehouse();
  const env = await makeEnv({ services: w.services });
  try {
    const store = env.amber.store;
    const r = await env.submit(draft('存不下'));
    await trial(env, env.bob, r, 'x');
    const save = store.saveAppSql;
    store.saveAppSql = () => { throw new Error('disk'); };
    await env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    store.saveAppSql = save;
    assert.equal(store.getCommand(r.id)!.status, 'draft');
    assert.ok(draftSql(store, r.id).queries.length > 0);
  } finally { await env.close(); w.close(); }
});

/** data-mcp with ClickHouse's log behind it. `late`: how many lookups find nothing at first. */
async function warehouseWithLog(opts: { late?: number; refuseLog?: boolean; log: (sql: string) => { tables: string[]; columns: string[] }; exists?: string[] }) {
  const ran = new Map<string, string>(), seen: { sql: string; sub: string; channel: string }[] = [];
  let n = 0, late = opts.late ?? 0;
  const srv = createServer((req, res) => {
    let b = '';
    req.on('data', c => b += c).on('end', () => {
      const { sql } = JSON.parse(b), claims = JSON.parse(Buffer.from(String(req.headers.authorization).split('.')[1], 'base64url').toString());
      seen.push({ sql, sub: claims.sub, channel: claims.channel });
      const ids = [...sql.matchAll(/'(q_\d+)'/g)].map((m: any) => m[1]);
      const out = sql.includes('system.tables') ? { status: 'success', rows: (opts.exists ?? []).filter(x => sql.includes(`'${x.split('.')[1]}'`)).map(x => ({ database: x.split('.')[0], name: x.split('.')[1] })) }
        : sql.includes('system.query_log') ? (opts.refuseLog ? { status: 'forbidden' } : { status: 'success', rows: late-- > 0 ? [] : ids.map(id => ({ query_id: id, ...opts.log(ran.get(id)!) })) })
        : (ran.set(`q_${++n}`, sql), { status: 'success', query_id: `q_${n}`, rows: [] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  const port = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)));
  return { seen, again: (n: number) => { late = n; }, services: { 'data-mcp': { audience: 'data-mcp', tcpPort: port } }, close: () => { srv.close(); srv.closeAllConnections?.(); } };
}
/** Chinese names in, real table and column out; the refund table only when asked for. */
const bill = `import json,sys,urllib.request
i=json.load(sys.stdin); p=i["params"]; s=i["services"]["data-mcp"]; toks=iter(s["tokens"])
op=urllib.request.build_opener(urllib.request.ProxyHandler({}))
def q(sql):
    op.open(urllib.request.Request("http://127.0.0.1:%d/amber/query" % s["tcpPort"], data=json.dumps({"sql":sql}).encode(), headers={"Authorization":"Amber "+next(toks),"Content-Type":"application/json"}), timeout=10).read()
t={"上账明细":"bill_detail","退款":"refund_detail"}; c={"上账成功金额":"amount_ok"}
q("SELECT sum(" + c[p["metric"]] + ") FROM dw." + t[p["table"]])
print("ok")`;
const billDraft = (name: string) => ({ chatId: GROUP, chatType: 'group', name, params: [{ name: 'table', required: true }, { name: 'metric', required: true }], script: script(bill, { services: { 'data-mcp': {} } }) });
const BILL = { table: '上账明细', metric: '上账成功金额' };
const billLog = (sql: string) => { const t = /dw\.\w+/.exec(sql)![0]; return { tables: [t, `${t}_local`], columns: [`${t}.amount_ok`, `${t}.ds`, `${t}_local.amount_ok`, `${t}_local.ds`] }; };

test('columns come from ClickHouse\'s log, as the person who tried it; tables only the code names are shown to the reviewers', async () => {
  const w = await warehouseWithLog({ late: 1, log: billLog, exists: ['dw.bill_detail', 'dw.refund_detail', 'dw_backup.refund_detail', 'dw.bill_detail_local'] });
  const env = await makeEnv({ services: w.services });
  try {
    const store = env.amber.store;
    const r = await env.submit(billDraft('上账'));
    await env.click(env.bob, r.claimMessageId, { a: 'claim_try', c: r.id }, BILL);
    await env.waitFor(() => store.getMeta(r.id).trialBy);
    // Submitted at once: the submission waits for the log.
    await env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    await env.waitFor(() => env.fake.approvals.size > 0);
    const s = savedSql(store, { id: r.id })!;
    assert.deepEqual([s.tables, s.columns, s.maybe, s.complete, s.columnsComplete], [['dw.bill_detail', 'dw.bill_detail_local'], ['dw.bill_detail.amount_ok', 'dw.bill_detail.ds', 'dw.bill_detail_local.amount_ok', 'dw.bill_detail_local.ds'], ['dw.refund_detail'], true, true]);
    assert.ok(w.seen.length >= 4 && w.seen.every(x => x.sub === env.bob.unionId && x.channel.endsWith('.trial')), 'nobody else\'s identity');
    assert.ok(s.queries.every(q => !q.sql.includes('query_log')), 'Amber\'s own lookups are not the app\'s');
    const form = [...env.fake.approvals.values()].pop()!.form!;
    assert.match(form, /可能不全.*dw\.refund_detail/);
    assert.doesNotMatch(form, /SELECT/);
    const note = reviewNote(store, store.getCommand(r.id)!)!;
    assert.match(note.section, /`dw\.bill_detail`：`amount_ok`、`ds`/);
    assert.doesNotMatch(note.section, /_local/, 'nothing new for a reader');
    assert.match(note.section, /可能漏了的表[^]*dw\.refund_detail/);
    assert.doesNotMatch(FakeFeishu.text(env.fake.cardOf(r.claimMessageId)), /可能漏|表可能不全|用到的表/, 'the creator is not told');
  } finally { await env.close(); w.close(); }
});

test('everything tried: no warning. Log out of reach: columns not complete, and a later trial does not hide that', async () => {
  const opts = { log: billLog, exists: ['dw.bill_detail', 'dw.refund_detail'], refuseLog: true };
  const w = await warehouseWithLog(opts);
  const env = await makeEnv({ services: w.services });
  try {
    const store = env.amber.store;
    const r = await env.submit(billDraft('全试'));
    const go = async (form: Record<string, string>) => {
      store.setMeta(r.id, { trialBy: null });
      await env.click(env.bob, r.claimMessageId, { a: 'claim_try', c: r.id }, form);
      await env.waitFor(() => store.getMeta(r.id).trialBy);
      await settled(r.id, 5000);
    };
    await go(BILL);
    let s = draftSql(store, r.id);
    assert.deepEqual([s.tables, s.columns, s.complete, s.columnsComplete, s.maybe], [['dw.bill_detail'], [], true, false, ['dw.refund_detail']]);
    opts.refuseLog = false;
    await go(BILL);
    await go({ ...BILL, table: '退款' });
    s = draftSql(store, r.id);
    assert.deepEqual([s.tables, s.columns.length, s.columnsComplete, s.maybe], [['dw.bill_detail', 'dw.bill_detail_local', 'dw.refund_detail', 'dw.refund_detail_local'], 8, false, []]);
    assert.match(reviewNote(store, store.getCommand(r.id)!)!.warning!, /有的查询在 CK 日志里没有找到/);
    const r2 = await env.submit(billDraft('全试二'));
    for (const table of ['上账', '退款']) {
      store.setMeta(r2.id, { trialBy: null });
      await env.click(env.bob, r2.claimMessageId, { a: 'claim_try', c: r2.id }, { ...BILL, table: table === '退款' ? table : BILL.table });
      await env.waitFor(() => store.getMeta(r2.id).trialBy);
      await settled(r2.id, 5000);
    }
    assert.equal(draftSql(store, r2.id).columnsComplete, true);
    assert.equal(reviewNote(store, store.getCommand(r2.id)!)!.warning, undefined);
    await env.click(env.bob, r.claimMessageId, { a: 'claim_drop', c: r.id });
    assert.equal(store.appSqlDeps(r.id).length, 0);
  } finally { await env.close(); w.close(); }
});

test('the log and the SQL disagree: not complete', async () => {
  const w = await warehouseWithLog({ log: () => ({ tables: ['dw.other'], columns: ['dw.other.x'] }) });
  const env = await makeEnv({ services: w.services });
  try {
    const store = env.amber.store;
    const r = await env.submit(billDraft('不一致'));
    await env.click(env.bob, r.claimMessageId, { a: 'claim_try', c: r.id }, BILL);
    await env.waitFor(() => store.getMeta(r.id).trialBy);
    await settled(r.id, 5000);
    const s = draftSql(store, r.id);
    assert.deepEqual([s.tables, s.complete], [['dw.bill_detail', 'dw.other'], false]);
    assert.match(reviewNote(store, store.getCommand(r.id)!)!.warning!, /对不上/);
  } finally { await env.close(); w.close(); }
});

test('tables written out in the code', () => {
  assert.deepEqual(tablesInCode('from os.path import join\nfrom a.b import c\nq("SELECT x FROM dw.a JOIN `dw`.`b` ON 1")\nT = "dw.c_d"\nz = dw.get(1)\nfoo.bar', ['dw.a']).sort(), ['dw.a', 'dw.b', 'dw.c_d']);
});

/** One draft, recorded into directly: `trial` sends queries as `who` and returns after the lookup in a log made up by the test. */
async function direct(env: any, name: string) {
  const store = env.amber.store;
  const r = await env.submit({ chatId: GROUP, chatType: 'group', name, params: [], script: script('print(1)') });
  const c = store.getCommand(r.id)!;
  let n = 0;
  return { store, c, trial: async (who: any, sqls: string[], log: (sql: string) => any, mask = (s: string) => s, meta: any = { rows: [] }) => {
    const run = store.startRun({ commandId: c.id, specHash: c.specHash, channel: 'bot.trial', callerUnionId: who.unionId, chatId: GROUP, args: {} });
    const by = new Map<string, string>();
    for (const sql of sqls) {
      by.set(`q_${++n}`, sql);
      recordSql(store, run, 'data-mcp', 'POST', '/amber/query', Buffer.from(JSON.stringify({ sql })), { ok: true, status: 200, body: Buffer.from(JSON.stringify({ status: 'success', query_id: `q_${n}` })).toString('base64') }, mask);
    }
    readLog(store, c.id, closeSql(store, run, c.id), async sql => sql.includes('system.tables') ? { status: 'success', ...meta } : ({ status: 'success', rows: [...by].filter(([id]) => sql.includes(`'${id}'`)).map(([id, q]) => log(q) && ({ query_id: id, ...log(q) })).filter(Boolean) }), mask);
    await settled(c.id, 5000);
    return draftSql(store, c.id);
  } };
}

test('a key in the name of a table or column reaches neither the database nor the review doc', async () => {
  const env = await makeEnv();
  try {
    const key = 'ghp_' + 'aB3'.repeat(12);
    const d = await direct(env, '名称');
    const s = await d.trial(env.bob, [`SELECT x FROM demo.${key}`, 'SELECT * FROM demo.a'], q => q.includes(key) ? { tables: [`demo.${key}`], columns: [`demo.${key}.x`] } : { tables: ['demo.a'], columns: ['demo.a.ok', `demo.a.${key}`] });
    assert.doesNotMatch(JSON.stringify([s, d.store.appSqlDeps(d.c.id), reviewNote(d.store, { ...d.c, script: { ...d.c.script, services: { 'data-mcp': {} } } })]), /aB3/);
    assert.ok(s.unresolved.length && !s.columnsComplete);
    assert.deepEqual([s.tables, s.columns], [['demo.a'], ['demo.a.ok']]);
  } finally { await env.close(); }
});

test('the same SQL by two people is looked up for each', async () => {
  const env = await makeEnv();
  try {
    const d = await direct(env, '两人');
    await d.trial(env.bob, ['SELECT * FROM t'], () => ({ tables: ['demo_a.t'], columns: ['demo_a.t.x'] }));
    const s = await d.trial(env.alice, ['SELECT * FROM t'], () => ({ tables: ['demo_b.t'], columns: ['demo_b.t.y'] }));
    assert.deepEqual([s.tables, s.columns, s.columnsComplete], [['demo_a.t', 'demo_b.t'], ['demo_a.t.x', 'demo_b.t.y'], true]);
    // And again by the same person, after the table got a column.
    assert.ok((await d.trial(env.alice, ['SELECT * FROM t'], () => ({ tables: ['demo_b.t'], columns: ['demo_b.t.new'] }))).columns.includes('demo_b.t.new'));
  } finally { await env.close(); }
});

test('columns that could not all be kept are not complete', async () => {
  const env = await makeEnv();
  try {
    for (const [name, columns, mask] of [
      ['空', null, undefined],
      ['密', ['demo.a.my-secret'], maskValues(['my-secret'])],
      ['多', Array.from({ length: MAX_DEPS }, (_, i) => `demo.a.c${i}`), undefined],
    ] as const) assert.equal((await (await direct(env, name)).trial(env.bob, ['SELECT * FROM demo.a'], () => ({ tables: ['demo.a'], columns }), mask)).columnsComplete, false, name);
    const s = await (await direct(env, '本地')).trial(env.bob, ['SELECT * FROM demo.a'], () => ({ tables: ['demo.a', 'demo.a_local'], columns: ['demo.a.x', 'demo.a_local.other'] }));
    assert.deepEqual(s.columns, ['demo.a.x', 'demo.a_local.other']);
  } finally { await env.close(); }
});

test('the log is late: the reviewers are told, and the final list is added to the doc', async () => {
  const w = await warehouseWithLog({ late: 1, log: billLog });
  const env = await makeEnv({ services: w.services });
  const waits = LOG_WAITS.list, ms = SQL_LOG_WAIT.ms;
  LOG_WAITS.list = [0.02, 1];
  SQL_LOG_WAIT.ms = 50;
  try {
    const store = env.amber.store;
    const r = await env.submit(billDraft('晚到'));
    const flow = (env.amber.bot as any).flow ?? (env.amber as any).flow, added: string[] = [];
    const append = flow.review.appendMarkdown.bind(flow.review);
    flow.review.appendMarkdown = async (id: string, md: string) => { added.push(md); return append(id, md); };
    await env.click(env.bob, r.claimMessageId, { a: 'claim_try', c: r.id }, BILL);
    await env.waitFor(() => store.getMeta(r.id).trialBy);
    await env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    await env.waitFor(() => env.fake.approvals.size > 0);
    assert.match([...env.fake.approvals.values()].pop()!.form!, /还在和 CK 日志核对/);
    await env.waitFor(() => added.some(m => m.includes('核对结果（以这里为准）')));
    assert.match(added.at(-1)!, /`dw\.bill_detail`：`amount_ok`、`ds`/);
    assert.doesNotMatch(added.at(-1)!, /字段可能不全/);
    // It ends after the first text was written, before the approval exists: the final list is added all the same.
    LOG_WAITS.list = [0.02, 0.4];
    const w2 = added.length, start = flow.review.startApproval.bind(flow.review);
    flow.review.startApproval = async (...x: any[]) => { await settled(r2.id, 5000); return start(...x); };
    const r2 = await env.submit(billDraft('刚好'));
    w.again(1);
    await env.click(env.bob, r2.claimMessageId, { a: 'claim_try', c: r2.id }, BILL);
    await env.waitFor(() => store.getMeta(r2.id).trialBy);
    await env.click(env.bob, r2.claimMessageId, { a: 'claim_submit', c: r2.id });
    await env.waitFor(() => added.slice(w2).some(m => m.includes('核对结果（以这里为准）')));
  } finally { LOG_WAITS.list = waits; SQL_LOG_WAIT.ms = ms; await env.close(); w.close(); }
});

test('keys do not come back through the names found in the code', async () => {
  const env = await makeEnv();
  try {
    const key = 'ghp_' + 'aB3'.repeat(12);
    assert.deepEqual(tablesInCode(`q("SELECT 1 FROM demo.${key} JOIN demo.b")`, ['demo.a']), ['demo.b']);
    const d = await direct(env, '库名');
    const s = await d.trial(env.bob, ['SELECT 1 FROM demo.a'], () => ({ tables: ['demo.a'], columns: [] }), undefined, { rows: [{ database: key, name: 'print' }] });
    assert.doesNotMatch(JSON.stringify([s, d.store.appSqlDeps(d.c.id)]), /aB3/);
    assert.equal(s.codeChecked, true);
    const cut = await (await direct(env, '截断')).trial(env.bob, ['SELECT 1 FROM demo.a'], () => ({ tables: ['demo.a'], columns: [] }), undefined, { rows: [], truncated: true });
    assert.equal(cut.codeChecked, false);
  } finally { await env.close(); }
});

test('each execution is settled by itself: neither a later trial nor another data source settles it', async () => {
  const env = await makeEnv();
  try {
    const d = await direct(env, '逐次');
    const old = 'SYNTHETIC_OLD_VALUE';
    let late = false;
    // The first query's row appears only after its trial gave up, when its secret is no longer known.
    const log = (sql: string) => sql.includes(old) ? (late ? { tables: [`demo.${old}`], columns: [`demo.${old}.x`] } : null) : { tables: ['demo.b'], columns: ['demo.b.x'] };
    await d.trial(env.bob, [`SELECT * FROM demo.${old}`], log, maskValues([old]));
    late = true;
    const s = await d.trial(env.bob, ['SELECT * FROM demo.b'], log, maskValues(['SYNTHETIC_NEW_VALUE']));
    assert.equal(s.columnsComplete, false);
    assert.deepEqual(s.columns, ['demo.b.x']);
    assert.doesNotMatch(JSON.stringify([s, d.store.appSqlDeps(d.c.id)]), /SYNTHETIC_OLD/);

    // The same id from two data sources, found in one of them.
    const e = await direct(env, '两源');
    await e.trial(env.bob, ['SELECT * FROM demo.a'], () => ({ tables: ['demo.a'], columns: [] }));
    for (const datasource of ['A', 'B']) e.store.addAppSqlDep(e.c.id, { kind: 'gap', datasource, name: `log:${datasource}` });
    readLog(e.store, e.c.id, ['A', 'B'].map(x => ({ gap: `log:${x}`, queryId: 'same', source: x, datasource: x, tables: [] })), async (sql, source) => ({ status: 'success', rows: source === 'A' && sql.includes("'same'") ? [{ query_id: 'same', tables: ['demo.a'], columns: ['demo.a.x'] }] : [] }), x => x);
    await settled(e.c.id, 5000);
    assert.deepEqual(e.store.appSqlDeps(e.c.id).filter(x => x.kind === 'column' || x.name.startsWith('log:')).map(x => [x.kind, x.datasource, x.name]), [['column', 'A', 'demo.a.x'], ['gap', 'B', 'log:B']]);
  } finally { await env.close(); }
});

test('the script ends with a query still out: the run is not done before that query is dealt with', async () => {
  let hang = 0;
  const srv = createServer((req, res) => { req.resume().on('end', () => { hang++; res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"status":'); }); });
  const port = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)));
  const env = await makeEnv({ services: { 'data-mcp': { audience: 'data-mcp', tcpPort: port } } });
  try {
    const store = env.amber.store;
    const py = `import json,sys,socket,time
i=json.load(sys.stdin); s=i["services"]["data-mcp"]
b=json.dumps({"sql":"SELECT 1 FROM dw.a"}).encode()
c=socket.create_connection(("127.0.0.1",s["tcpPort"]))
c.sendall(b"POST /amber/query HTTP/1.1\\r\\nHost: x\\r\\nAuthorization: Amber "+s["tokens"][0].encode()+b"\\r\\nContent-Type: application/json\\r\\nContent-Length: "+str(len(b)).encode()+b"\\r\\n\\r\\n"+b)
time.sleep(1)
print("ok")`;
    const r = await env.submit({ chatId: GROUP, chatType: 'group', name: '没等', params: [], script: script(py, { services: { 'data-mcp': {} } }) });
    const add = store.addAppSql;
    store.addAppSql = () => { throw new Error('disk'); };
    await env.click(env.bob, r.claimMessageId, { a: 'claim_try', c: r.id });
    await env.waitFor(() => store.getMeta(r.id).trialBy);
    store.addAppSql = add;
    assert.equal(hang, 1);
    const s = draftSql(store, r.id);
    assert.deepEqual([s.complete, s.columnsComplete], [false, false]);
  } finally { await env.close(); srv.close(); srv.closeAllConnections?.(); }
});

test('values are not kept: texts, longer numbers and comments; names and the shape of the query are', () => {
  assert.equal(hideValues("SELECT round(a, 2) AS `金额` FROM dw.商户 WHERE name = '曼谷''s 店' AND mch_id IN (12345, 7) AND ds >= '20261201' LIMIT 100"),
    "SELECT round(a, 2) AS `金额` FROM dw.商户 WHERE name = '***' AND mch_id IN (***, 7) AND ds >= '***' LIMIT 100");
  assert.equal(hideValues('SELECT 1 FROM dw.a -- 曼谷店\nWHERE x = $q$曼谷店$q$ /* 曼谷店 */ AND y > 12.5'), "SELECT 1 FROM dw.a /* *** */\nWHERE x = '***' /* *** */\nAND y > ***");
  for (const s of ["SELECT 1 FROM dw.a WHERE x = '曼谷店", 'SELECT 1 FROM dw.a -- 曼谷店', 'SELECT 1 FROM dw.a /* 曼谷店', "SELECT 1 FROM dw.a WHERE x = 'a\\'曼谷店'"]) assert.doesNotMatch(hideValues(s), /曼谷/, s);
  assert.match(hideValues('SELECT 1 AS "店" FROM dw.a'), /"店"/);
  for (const v of ['.123456', '1.23e12345', '1.5E-12345', '0x1F2E3D', '12345.', '1_234_567', '9'.repeat(301), '‘曼谷店’', '‘曼谷店', '１２３４５']) {
    const h = hideValues(`SELECT 1 FROM dw.a WHERE r = ${v} AND x = 1`);
    assert.doesNotMatch(h, /\d{2}|曼谷|[１-５]/, v);
    if (v !== '‘曼谷店') assert.match(h, /AND x = 1$/, v);
  }
  assert.doesNotMatch(hideValues('SELECT 1 FROM dw.a // 曼谷店\nWHERE x = 1'), /曼谷/);
  assert.equal(hideValues('SELECT t.1, f(x).2, a[1].3 FROM dw.1号表'), 'SELECT t.1, f(x).2, a[1].3 FROM dw.1号表');
  const tag = '$' + 'a'.repeat(300) + '$';
  assert.equal(hideValues(`SELECT 1 FROM dw.a WHERE x = ${tag}曼谷店${tag}`), "SELECT 1 FROM dw.a WHERE x = '***'");
  assert.doesNotMatch(hideValues('SELECT 1 FROM dw.a WHERE x = .123456 AND y IN (.123456, -.123456)'), /1234/);
  for (const [sql, table] of [['demo .2024_x', 'demo.2024_x'], ['demo.2024_', 'demo.2024_'], ['demo.1e2', 'demo.1e2'], ['and.2024_x', 'and.2024_x'], ['demo.20240101', 'demo.20240101']]) {
    assert.deepEqual(sqlTables(`SELECT 1 FROM ${sql}`).tables, [table]);
    assert.equal(hideValues(`SELECT 1 FROM ${sql}`), `SELECT 1 FROM ${sql}`);
  }
  assert.deepEqual(sqlTables('SELECT .5 FROM dw.1号表, “dw”.“b”').tables, ['dw.1号表', 'dw.b']);
  // What it reads is the same with and without the values.
  const q = "WITH b AS (SELECT * FROM dw.a WHERE x = 'from dw.z') SELECT * FROM b JOIN dw.c USING (k) WHERE d IN dw.e";
  assert.deepEqual(sqlTables(hideValues(q)), sqlTables(q));
});

test('a failed query leaves no text of its own; once it works it is kept', async () => {
  const env = await makeEnv();
  try {
    const store = env.amber.store;
    const r = await env.submit({ chatId: GROUP, chatType: 'group', name: '失败', params: [], script: script('print(1)') });
    const c = store.getCommand(r.id)!;
    const run = store.startRun({ commandId: c.id, specHash: c.specHash, channel: 'bot.trial', callerUnionId: env.bob.unionId, chatId: GROUP, args: {} });
    const send = (status: string) => recordSql(store, run, 'data-mcp', 'POST', '/amber/query', Buffer.from(JSON.stringify({ sql: `SELECT dictGet('SYNTHETIC_TEXT', 'x', 1), a FROM dw.a WHERE x = SYNTHETIC_NAME` })), { ok: true, status: 200, body: Buffer.from(JSON.stringify({ status })).toString('base64') });
    send('refused');
    assert.doesNotMatch(JSON.stringify([store.appSqlOf(c.id), store.appSqlDeps(c.id)]), /SYNTHETIC/);
    send('success');
    const [q] = store.appSqlOf(c.id);
    assert.deepEqual([q.ok, q.tables], [true, ['dw.a']]);
    assert.match(q.sql, /^SELECT dictGet\('\*\*\*'/);
  } finally { await env.close(); }
});

test('a trial cannot slip in while the submission is being made', async () => {
  const env = await makeEnv();
  try {
    const store = env.amber.store, bot = env.amber.bot as any;
    const r = await env.submit({ chatId: GROUP, chatType: 'group', name: '抢', params: [], script: script('print("ok")') });
    await env.click(env.bob, r.claimMessageId, { a: 'claim_try', c: r.id });
    await env.waitFor(() => store.getMeta(r.id).trialBy);
    let go = () => {};
    bot.askName = () => new Promise(x => { go = () => x('小波'); });
    const submitted = env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    await env.waitFor(() => store.getSubmission(r.id));
    assert.equal(store.getCommand(r.id)!.status, 'pending', 'the name is asked for after the status changed');
    go();
    await submitted;
    await env.waitFor(() => store.getSubmission(r.id)!.name === '小波');
  } finally { await env.close(); }
});

test('who submitted is kept also for an app that sent no query', async () => {
  const env = await makeEnv();
  try {
    const r = await env.submit({ chatId: GROUP, chatType: 'group', name: '没查', params: [], script: script('print("ok")') });
    await env.click(env.bob, r.claimMessageId, { a: 'claim_try', c: r.id });
    await env.waitFor(() => env.amber.store.getMeta(r.id).trialBy);
    await env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    const s = env.amber.store.getSubmission(r.id)!;
    assert.equal(s.unionId, env.bob.unionId);
    assert.ok(s.at > 0);
  } finally { await env.close(); }
});

test('a table the person cannot see is pointed out by its name alone', async () => {
  assert.deepEqual(unseenInCode('t = "demo." + "s_refund_order"; s_total = 1; dim_new = 2; x = "dwd_pay_detail_di"; y = "dwd_pay_detail_di_local"; z = "ads_a_b_"; w = "dws_seen_one"', ['demo.dws_seen_one', 'demo.dwd_pay_detail_di']), ['s_refund_order']);
  assert.deepEqual(unseenInCode('a = "Bearer s_SYNTHETIC_NOT_A_SECRET"; t = "s_refund_order"', []), ['s_refund_order'], 'a key is known by what stands before it');
  const env = await makeEnv({ services: { 'data-mcp': { audience: 'data-mcp', tcpPort: 1 } } });
  try {
    const store = env.amber.store;
    const r = await env.submit({ chatId: GROUP, chatType: 'group', name: '看不到', params: [], script: script('t = "demo." + "s_refund_order"\nprint(1)', { services: { 'data-mcp': {} } }) });
    const c = store.getCommand(r.id)!;
    const run = store.startRun({ commandId: c.id, specHash: c.specHash, channel: 'bot.trial', callerUnionId: env.bob.unionId, chatId: GROUP, args: {} });
    recordSql(store, run, 'data-mcp', 'POST', '/amber/query', Buffer.from('{"sql":"SELECT 1 FROM demo.a"}'), { ok: true, status: 200, body: Buffer.from('{"status":"success","query_id":"q"}').toString('base64') });
    const look = (visible: any[]) => { readLog(store, c.id, [{ gap: 'log:x', queryId: null, source: null, datasource: null, tables: [] }], async () => ({ status: 'success', rows: visible }), s => s); return settled(c.id, 5000); };
    closeSql(store, run, c.id);
    await look([]);
    assert.deepEqual([draftSql(store, c.id).maybe, draftSql(store, c.id).unseen], [[], ['s_refund_order']]);
    const note = reviewNote(store, c)!;
    assert.match(note.warning!, /疑似表名，尚未核对：s_refund_order/);
    assert.match(note.section, /疑似表名，尚未核对[^]*`s_refund_order`/);
    // A failed query is still told in the doc.
    recordSql(store, run, 'data-mcp', 'POST', '/amber/query', Buffer.from('{"sql":"SELECT x"}'), { ok: true, status: 200, body: Buffer.from('{"status":"refused"}').toString('base64') });
    for (const text of [reviewNote(store, c)!.section, reviewNote(store, c)!.warning!]) { assert.match(text, /有 1 条查询没有成功/); assert.match(text, /s_refund_order/); }
    // Seen by somebody who may: the ordinary warning, not both.
    await look([{ database: 'demo', name: 's_refund_order' }]);
    assert.deepEqual([draftSql(store, c.id).maybe, draftSql(store, c.id).unseen], [['demo.s_refund_order'], []]);
  } finally { await env.close(); }
});
