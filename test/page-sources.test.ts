// A page whose data does not come from apps that declare says itself where it comes from.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activate, script, GROUP } from './env.ts';
import { setup } from './page-env.ts';
import { readSources, mustSay, mentioned } from '../src/page-sources.ts';
import { ready } from '../src/page-requests.ts';
import { FakeFeishu } from './fake-feishu.ts';

const SERVICES = { stock: { audience: 'stock', tcpPort: 1, requires: '用到的表', requiresPattern: '\\w+\\.\\w+' } };
const CFG = { services: SERVICES, pageRequests: { code: 'PAGES', pagesField: 'w-pages', peopleField: 'w-people', commentAs: 'ou_alice' } } as any;
const app = (name: string, services: object = {}, code = 'print(1)') => ({ chatId: GROUP, chatType: 'group', name, params: [], script: script(code, { services }) }) as any;
const T = 'dw_core_db.dws_trade_day';

test('sources: tables, or a sentence; nothing in between', () => {
  const asking = [{ name: 'stock', what: 'x', pattern: '\\w+\\.\\w+' }];
  assert.equal(readSources(undefined), undefined);
  assert.deepEqual(readSources(['a.b', 'a.b', 'a.c'], asking), { items: ['a.b', 'a.c'] });
  assert.deepEqual(readSources(' 来自飞书表格，\n不含数仓 '), { none: '来自飞书表格， 不含数仓' });
  for (const bad of [[], '无', '', 'x'.repeat(201), {}, true, [1], ['a b'], ['`a`']]) assert.throws(() => readSources(bad, asking), /sources/);
  assert.throws(() => readSources(['订单表'], asking), /订单表/);
});

test('sources: needed when some app, or no app at all, declares', () => {
  const asking = [{ name: 'stock', what: 'x' }], c = (services: object) => ({ script: { services } }) as any;
  assert.equal(mustSay([], []), false);
  assert.equal(mustSay([], asking), true);
  assert.equal(mustSay([c({ stock: {} })], asking), false);
  assert.equal(mustSay([c({ stock: {} }), c({ llm: {} })], asking), true);
});

test('sources: names it knows are noticed, other words are not', () => {
  const known = [T, 'dw_core_db.users'];
  assert.deepEqual(mentioned(['x = dws_trade_day.amount; dims.map(users)'], known, []), [T]);
  assert.deepEqual(mentioned(['from dw_core_db.ods_new_one'], known, []), ['dw_core_db.ods_new_one']);
  assert.deepEqual(mentioned(['my_dws_trade_day2 dws_trade_day'], known, [T]), []);
});

test('page publish: refused without sources, shown for confirmation with them', async () => {
  const { env, fake, publish, confirm } = await setup(CFG);
  try {
    await activate(env, app('查', { stock: { calls: 1, requires: [T] } }), env.bob);
    await activate(env, app('快照'), env.bob);
    for (const json of [{}, { apps: ['快照'] }, { apps: ['查', '快照'] }]) {
      const r = await publish('<p>1</p>', json);
      assert.match(JSON.stringify(r), /no_sources/);
    }
    assert.equal(env.amber.store.listPages().length, 0);
    assert.match(JSON.stringify(await publish('<p>1</p>', { apps: ['查'] }, 'live')), /awaiting/);
    const r = JSON.stringify(await publish('<p>1</p>', { apps: ['快照'], sources: [T] }));
    assert.match(r, /awaiting[^]*数据来源：dw_core_db\.dws_trade_day/);
    assert.match(FakeFeishu.text(fake.sent.at(-1)!.card), /数据来源：dw_core/);
    await confirm();
    assert.match(JSON.stringify(await publish('<p>2</p>', { apps: ['快照'] })), /no_sources/, 'said once, it stays said');
    assert.match(JSON.stringify(await publish('<p>2 dws_trade_day</p>', { apps: ['快照'], sources: '来自飞书表格，不含数仓' })), /updated[^]*没有声明：dw_core_db\.dws_trade_day/);
  } finally { await env.close(); }
});

test('page from before: goes on being updated, but nobody is let in until it says', async () => {
  const { env, fake, publish, confirm, bob, carol } = await setup(CFG);
  const asked = env.cfg.services.stock as any, what = asked.requires;
  const ask = () => { const id = fake.id('INST'); fake.approvals.set(id, { approvalCode: 'PAGES', status: 'PENDING', tasks: [], openId: bob.openId, form: JSON.stringify([{ id: 'w-pages', value: 'report' }, { id: 'w-people', open_ids: [carol.openId] }]) } as any); return id; };
  const poll = () => (env.amber.bot as any).pollApprovals(), got = (id: string) => env.amber.store.getPageRequest(id)!;
  try {
    await activate(env, app('查', { stock: { calls: 1, requires: [T] } }), env.bob);
    delete asked.requires;
    await publish('<p>1</p>'); await confirm();
    asked.requires = what;
    assert.match(JSON.stringify(await publish('<p>2 dws_trade_day</p>')), /updated[^]*还没有声明数据来源/);
    const id = ask(); await poll(); await poll();
    assert.equal(ready(got(id).data), false);
    assert.match(fake.comments[0].text, /暂时不能办理[^]*数据来源：未声明[^]*请核对：[^]*dw_core_db\.dws_trade_day/);
    assert.equal(fake.comments.length, 1);
    await publish('<p>3 dws_trade_day</p>', { sources: [T] });
    await poll(); await poll();
    assert.ok(ready(got(id).data));
    assert.equal(fake.comments.length, 2);
    assert.match(fake.comments[1].text, /都已核对[^]*用到的表：dw_core_db\.dws_trade_day/);
    assert.doesNotMatch(fake.comments[1].text, /请核对/);
  } finally { await env.close(); }
});
