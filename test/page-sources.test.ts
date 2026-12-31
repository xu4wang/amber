// Where the data of apps and pages comes from, when no service can tell: written by the agent with every submission.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activate, script, GROUP } from './env.ts';
import { setup } from './page-env.ts';
import { mustSay, mentioned } from '../src/page-sources.ts';
import { ready } from '../src/page-requests.ts';
import { setServices, sourcesFrom, sourcesWrong, validateScript, missingRequires } from '../src/runner.ts';
import { FakeFeishu } from './fake-feishu.ts';

const SERVICES = { stock: { audience: 'stock', tcpPort: 1, requires: '用到的表', requiresPattern: '\\w+\\.\\w+', sources: { none: '不涉及', how: '写成 ["区.名"]，没有就写「不涉及」' } } };
const NONE = '不涉及';
const QUIET = { stock: { audience: 'stock', tcpPort: 1 } };
const CFG = { services: SERVICES, pageRequests: { code: 'PAGES', pagesField: 'w-pages', peopleField: 'w-people', commentAs: 'ou_alice' } } as any;
const app = (name: string, extra: object = {}, code = 'print(1)') => ({ chatId: GROUP, chatType: 'group', name, params: [], script: script(code, extra as any) }) as any;
const T = 'dw_core_db.dws_trade_day', LIVE = { services: { stock: { calls: 1, requires: [T] } } };

test('sources: tables, or the words for none', () => {
  setServices(SERVICES as any);
  assert.deepEqual(sourcesFrom({}), {});
  assert.deepEqual(sourcesFrom({ sources: ['a.b', 'a.b', 'a.c'], sourcesNotUsed: ['a.d'] }), { sources: ['a.b', 'a.c'], sourcesNotUsed: ['a.d'] });
  assert.deepEqual(sourcesFrom({ sources: ` ${NONE}，\n读飞书表格 ` }), { sources: `${NONE}， 读飞书表格` });
  for (const bad of [[], '', 'x'.repeat(201), {}, true, [1], ['a b'], ['`a`']]) assert.throws(() => sourcesFrom({ sources: bad }), /sources/, JSON.stringify(bad));
  for (const bad of [{ sources: '没有' }, { sources: ['订单表'] }, { sources: NONE, sourcesNotUsed: ['订单表'] }]) assert.match(sourcesWrong(bad)!, /区\.名/, 'told in the words of the service');
  assert.equal(sourcesWrong({ sources: ['a.b'], sourcesNotUsed: ['a.c'] }), undefined);
  assert.throws(() => sourcesFrom({ sourcesNotUsed: 'a.b' }), /sourcesNotUsed/);
  assert.equal(validateScript(script('print(1)')).sources, undefined, 'versions from before keep their hash');
});

test('sources: every app and page has to say, one way or the other', () => {
  setServices(SERVICES as any);
  const c = (s: object) => ({ script: s }) as any;
  assert.match(missingRequires({})!, /没有就写「不涉及」/);
  assert.equal(missingRequires({ sources: NONE }), undefined);
  assert.equal(missingRequires(LIVE), undefined);
  assert.deepEqual([[], [c(LIVE)], [c({ sources: [T] })], [c(LIVE), c({})]].map(mustSay), [true, false, false, true]);
  setServices({ stock: { ...SERVICES.stock, sources: undefined } } as any);
  assert.equal(missingRequires({}), undefined, 'only where a service asks for it, not wherever one asks for requires');
  assert.equal(mustSay([]), false);
});

test('sources: names it knows are noticed, other words are not', () => {
  const known = [T, 'dw_core_db.users'];
  assert.deepEqual(mentioned(['x = dws_trade_day.amount; dims.map(users)'], known, []), [T]);
  assert.deepEqual(mentioned(['from dw_core_db.ods_new_one'], known, []), ['dw_core_db.ods_new_one']);
  assert.deepEqual(mentioned(['my_dws_trade_day2 dws_trade_day'], known, [T]), []);
});

test('app: a submission without sources is refused, new or a new version; known names have to be settled', async () => {
  const { env, fake } = await setup(CFG);
  try {
    await activate(env, app('查', LIVE), env.bob);
    setServices(QUIET as any); await activate(env, app('老'), env.bob); setServices(SERVICES as any);
    for (const n of ['新', '老']) assert.equal((await env.submit(app(n))).error, 'requires_missing', n);
    const code = 'print("dws_trade_day")';
    const no = await env.submit(app('老', { sources: NONE }, code));
    assert.deepEqual([no.error, /dw_core_db\.dws_trade_day/.test(no.message)], ['sources_incomplete', true]);
    await activate(env, app('老', { sources: NONE, sourcesNotUsed: [T] }, code), env.bob);
    await activate(env, app('新', { sources: [T] }, code), env.bob);
    assert.ok(fake.sent.some(s => /数据来源 声明.*dw_core_db/s.test(FakeFeishu.text(s.card))) || [...fake.approvals.values()].some(a => /数据来源 声明：dw_core_db/.test(JSON.stringify(a))), 'reviewers see it');
  } finally { await env.close(); }
});

test('page: refused until the agent has said it, on every upload; its owner only sees it', async () => {
  const { env, fake, publish, confirm } = await setup(CFG);
  const said = async (html: string, json: object, name?: string) => JSON.stringify(await publish(html, json, name));
  try {
    await activate(env, app('查', LIVE), env.bob);
    await activate(env, app('快照', { sources: [T] }), env.bob);
    setServices(QUIET as any); await activate(env, app('老'), env.bob); setServices(SERVICES as any);
    for (const json of [{}, { apps: ['老'] }, { apps: ['查', '老'] }]) assert.match(await said('<p>1</p>', json), /no_sources/);
    assert.equal(env.amber.store.listPages().length, 0);
    assert.match(await said('<p>dws_trade_day</p>', { apps: ['查', '快照'] }, 'live'), /awaiting/, 'its apps have said it');
    assert.match(await said('<p>1</p>', { sources: [T] }), /awaiting[^]*数据来源：dw_core_db\.dws_trade_day/);
    assert.match(FakeFeishu.text(fake.sent.at(-1)!.card), /数据来源：dw_core/);
    await confirm();
    assert.match(await said('<p>2</p>', {}), /no_sources/);
    assert.match(await said('<p>dws_trade_day</p>', { sources: NONE }), /sources_incomplete[^]*dw_core_db\.dws_trade_day/);
    assert.match(await said('<p>dws_trade_day</p>', { sources: NONE, sourcesNotUsed: [T] }), /updated/);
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
    assert.match(fake.comments[0].text, /暂时不能办理[^]*数据来源：未声明[^]*请核对：[^]*dw_core_db\.dws_trade_day/);
    assert.equal(fake.comments.length, 1);
    await activate(env, app('老', { sources: [T] }), env.bob);   // the app says it: the page itself need not
    await poll(); await poll();
    assert.ok(ready(got(id).data));
    assert.equal(fake.comments.length, 2);
    assert.match(fake.comments[1].text, /都已核对[^]*用到的表：dw_core_db\.dws_trade_day/);
    assert.doesNotMatch(fake.comments[1].text, /请核对/);
  } finally { await env.close(); }
});
