// Where the data of apps and pages comes from is declared by the agent with every submission, also when no service can tell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activate, script, GROUP } from './env.ts';
import { setup } from './page-env.ts';
import { mustDeclare, mentioned } from '../src/declares.ts';
import { ready } from '../src/page-requests.ts';
import { setServices, declaresFrom, declaresWrong, validateScript, missingRequires } from '../src/runner.ts';
import { FakeFeishu } from './fake-feishu.ts';

const SERVICES = { stock: { audience: 'stock', tcpPort: 1, requires: '用到的表', requiresPattern: '\\w+\\.\\w+', declares: { none: '不涉及', names: true, how: '写成 ["区.名"]，没有就写「不涉及」' } } };
const NONE = '不涉及';
const to = (v: string[] | string) => ({ declares: { stock: v } });
const QUIET = { stock: { audience: 'stock', tcpPort: 1 } };
const CFG = { services: SERVICES, pageRequests: { code: 'PAGES', pagesField: 'w-pages', peopleField: 'w-people', commentAs: 'ou_alice' } } as any;
const app = (name: string, extra: object = {}, code = 'print(1)') => ({ chatId: GROUP, chatType: 'group', name, params: [], script: script(code, extra as any) }) as any;
const T = 'dw_core_db.dws_trade_day', LIVE = { services: { stock: { calls: 1, requires: [T] } } };

test('declares: a list, or a sentence that there is nothing, by service', () => {
  setServices(SERVICES as any);
  assert.deepEqual(declaresFrom({}), {});
  assert.deepEqual(declaresFrom({ declares: { stock: ['a.b', 'a.b', 'a.c'] }, notUsed: { stock: ['a.d'] } }), { declares: { stock: ['a.b', 'a.c'] }, notUsed: { stock: ['a.d'] } });
  assert.deepEqual(declaresFrom(to(` ${NONE}，\n读飞书表格 `)), to(`${NONE}， 读飞书表格`));
  for (const bad of [[], '', 'x'.repeat(201), {}, true, [1], ['a b'], ['`a`']]) assert.throws(() => declaresFrom({ declares: { stock: bad } }), /stock/, JSON.stringify(bad));
  for (const bad of [['a.b'], 'x', { 'a b': ['a.b'] }]) assert.throws(() => declaresFrom({ declares: bad }), /declares/);
  assert.throws(() => declaresFrom({ notUsed: { stock: 'a.b' } }), /notUsed/);
  for (const bad of [to('没有'), to(['订单表']), { ...to(NONE), notUsed: { stock: ['订单表'] } }]) assert.match(declaresWrong(bad)!, /区\.名/, 'told in the words of the service');
  assert.match(declaresWrong({ declares: { elsewhere: ['a.b'] } })!, /elsewhere 不需要声明/);
  assert.equal(declaresWrong({ ...to(['a.b']), notUsed: { stock: ['a.c'] } }), undefined);
  assert.equal('declares' in validateScript(script('print(1)')), false, 'versions from before keep their hash');
});

test('declares: every app and page has to, to each service that asks it of all', () => {
  const c = (s: object) => ({ script: s }) as any, two = { ...SERVICES, crm: { audience: 'crm', tcpPort: 2, requires: '客户', declares: { none: '没有', how: '写客户' } } };
  setServices(SERVICES as any);
  assert.match(missingRequires({})!, /没有就写「不涉及」/);
  assert.equal(missingRequires(to(NONE)), undefined);
  assert.equal(missingRequires(LIVE), undefined);
  assert.deepEqual([[], [c(LIVE)], [c(to([T]))], [c(LIVE), c({})]].map(mustDeclare), [['stock'], [], [], ['stock']]);
  setServices(two as any);
  assert.match(missingRequires(LIVE)!, /crm[^]*写客户/, 'each on its own');
  assert.equal(missingRequires({ ...LIVE, declares: { crm: ['甲'] } }), undefined);
  assert.deepEqual(mustDeclare([c(LIVE)]), ['crm']);
  setServices({ stock: { ...SERVICES.stock, declares: undefined } } as any);
  assert.equal(missingRequires({}), undefined, 'only where a service asks it of all, not wherever one asks for requires');
  assert.deepEqual(mustDeclare([]), []);
});

test('declares: names it knows are noticed, other words are not', () => {
  const known = [T, 'dw_core_db.users'];
  assert.deepEqual(mentioned(['x = dws_trade_day.amount; dims.map(users)'], known, []), [T]);
  assert.deepEqual(mentioned(['from dw_core_db.ods_new_one'], known, []), ['dw_core_db.ods_new_one']);
  assert.deepEqual(mentioned(['my_dws_trade_day2 dws_trade_day'], known, [T]), []);
});

test('app: a submission without a declaration is refused, new or a new version; known names have to be settled', async () => {
  const { env, fake } = await setup(CFG);
  try {
    await activate(env, app('查', LIVE), env.bob);
    setServices(QUIET as any); await activate(env, app('老'), env.bob); setServices(SERVICES as any);
    for (const n of ['新', '老']) assert.equal((await env.submit(app(n))).error, 'requires_missing', n);
    const code = 'print("dws_trade_day")';
    const no = await env.submit(app('老', to(NONE), code));
    assert.deepEqual([no.error, /dw_core_db\.dws_trade_day/.test(no.message)], ['declares_incomplete', true]);
    await activate(env, app('老', { ...to(NONE), notUsed: { stock: [T] } }, code), env.bob);
    await activate(env, app('新', to([T]), code), env.bob);
    assert.ok(fake.sent.some(s => /stock 声明.*dw_core_db/s.test(FakeFeishu.text(s.card))) || [...fake.approvals.values()].some(a => /stock 声明：dw_core_db/.test(JSON.stringify(a))), 'reviewers see it');
  } finally { await env.close(); }
});

test('page: refused until the agent has said it, on every upload; its owner only sees it', async () => {
  const { env, fake, publish, confirm } = await setup(CFG);
  const said = async (html: string, json: object, name?: string) => JSON.stringify(await publish(html, json, name));
  try {
    await activate(env, app('查', LIVE), env.bob);
    await activate(env, app('快照', to([T])), env.bob);
    setServices(QUIET as any); await activate(env, app('老'), env.bob); setServices(SERVICES as any);
    for (const json of [{}, { apps: ['老'] }, { apps: ['查', '老'] }]) assert.match(await said('<p>1</p>', json), /declares_missing/);
    assert.equal(env.amber.store.listPages().length, 0);
    assert.match(await said('<p>dws_trade_day</p>', { apps: ['查', '快照'] }, 'live'), /awaiting/, 'its apps have said it');
    assert.match(await said('<p>1</p>', to([T])), /awaiting[^]*声明：stock：dw_core_db\.dws_trade_day/);
    assert.match(FakeFeishu.text(fake.sent.at(-1)!.card), /声明：stock：dw_core/);
    await confirm();
    assert.match(await said('<p>2</p>', {}), /declares_missing/);
    assert.match(await said('<p>dws_trade_day</p>', to(NONE)), /declares_incomplete[^]*dw_core_db\.dws_trade_day/);
    assert.match(await said('<p>dws_trade_day</p>', { ...to(NONE), notUsed: { stock: [T] } }), /updated/);
  } finally { await env.close(); }
});

test('page from before: opens as ever, but nobody is let in until it says; then the same request goes on', async () => {
  const { env, fake, publish, confirm, bob, carol } = await setup(CFG);
  const ask = () => { const id = fake.id('INST'); fake.approvals.set(id, { approvalCode: 'PAGES', status: 'PENDING', tasks: [], openId: bob.openId, form: JSON.stringify([{ id: 'w-pages', value: 'report' }, { id: 'w-people', open_ids: [carol.openId] }]) } as any); return id; };
  const poll = () => (env.amber.bot as any).pollApprovals(), got = (id: string) => env.amber.store.getPageRequest(id)!;
  try {
    await activate(env, app('查', LIVE), env.bob);
    setServices(QUIET as any);
    await activate(env, app('老'), env.bob);
    await publish('<p>1 dws_trade_day</p>', { apps: ['老'] }); await confirm();
    setServices(SERVICES as any);
    const id = ask(); await poll(); await poll();
    assert.equal(ready(got(id).data), false);
    assert.match(fake.comments[0].text, /暂时不能办理[^]*缺少声明[^]*请核对：[^]*dw_core_db\.dws_trade_day/);
    assert.equal(fake.comments.length, 1);
    await activate(env, app('老', to([T])), env.bob);   // the app says it: the page itself need not
    await poll(); await poll();
    assert.ok(ready(got(id).data));
    assert.equal(fake.comments.length, 2);
    assert.match(fake.comments[1].text, /都已核对[^]*用到的表：dw_core_db\.dws_trade_day/);
    assert.doesNotMatch(fake.comments[1].text, /请核对/);
  } finally { await env.close(); }
});
