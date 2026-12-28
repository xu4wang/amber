// With `required`, people are added to pages only by an approval: who hears what, when they are added, and when not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeEnv, activate, script, button, GROUP, type Env } from './env.ts';
import { FakeFeishu } from './fake-feishu.ts';
import { pageRequestsOf, requestFormUrl } from '../src/page-requests.ts';

const CFG = { code: 'PAGES', pagesField: 'w-pages', peopleField: 'w-people', commentAs: 'ou_alice', required: true, handleNode: 'n2' };
const SERVICES = { stock: { audience: 'stock', tcpPort: 1, requires: '用到的表' } };
const setup = (over: object = {}): Promise<Env> => makeEnv({ services: SERVICES, pageRequests: { ...CFG, ...over } } as any);
function page(env: Env, id: string, name: string, apps: string[] = [], over: object = {}): void {
  const { store } = env.amber;
  store.insertPage({ id, name, chatId: GROUP, chatType: 'group', ownerUnionId: 'on_bob', ownerOpenId: 'ou_bob', pending: null });
  store.updatePage(id, { status: 'active', version: 1, apps: apps.map(a => ({ name: a, chatId: GROUP, line: a, global: false })) as any, ...over });
  const dir = join(env.cfg.dataDir, 'pages', id, 'v1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'amber.json'), JSON.stringify({ apps }));
}
function ask(env: Env, pages: string, people: any[]): string {
  const id = env.fake.id('INST');
  env.fake.approvals.set(id, { approvalCode: 'PAGES', status: 'PENDING', tasks: [{ open_id: 'ou_carol', status: 'PENDING', node_name: '审批' }], openId: 'ou_bob', form: JSON.stringify([
    { id: 'w-pages', value: pages }, { id: 'w-people', open_ids: people.map(p => p.openId) }]) });
  return id;
}
const poll = (env: Env) => (env.amber.bot as any).pollApprovals();
/** Alice is the one who handles requests. */
const turn = (env: Env, id: string, status = 'PENDING') => last(env, id, [['ou_alice', status]]);
/** The tasks of the last node; a person's own click leaves a PASS, unless `how` says otherwise. */
function last(env: Env, id: string, tasks: [string, string][], how = 'PASS', at = Date.now()): void {
  const a = env.fake.approvals.get(id)!;
  a.tasks = [{ open_id: 'ou_carol', status: 'APPROVED', node_name: '审批', id: 't0' }, ...tasks.map(([open_id, status]) => ({ open_id, status, node_name: '办理', node_id: 'n2', id: `t-${open_id}` }))];
  a.timeline = [{ type: 'START', open_id: 'ou_bob' }, { type: 'PASS', open_id: 'ou_carol', task_id: 't0', create_time: '1000' },
    ...tasks.filter(t => t[1] === 'APPROVED').map(([open_id]) => ({ type: how, open_id, task_id: `t-${open_id}`, create_time: String(at) }))];
}
const handled = (env: Env, id: string) => { turn(env, id, 'APPROVED'); env.fake.approvals.get(id)!.status = 'APPROVED'; };
const heard = (env: Env, to: any, what: RegExp) => env.fake.sent.filter(s => (s.to.openId === to.openId || s.to.unionId === to.unionId) && what.test(FakeFeishu.text(s.card)));
const members = (env: Env, id: string) => { const p = env.amber.store.getPage(id)!; return [p.access, p.members]; };
const daily = async (env: Env) => { await activate(env, { chatId: GROUP, chatType: 'group', name: '甲', params: [], script: script('print(1)', { services: { stock: { calls: 1, requires: ['库.商户', '库.交易'] } } }) } as any, env.bob); page(env, 'aaaaaaa1', 'daily', ['甲']); };

test('page requests: the config of the last node is checked', () => {
  assert.equal(pageRequestsOf(CFG).handleNode, 'n2');
  for (const bad of [{ required: 'yes' }, { handleNode: undefined }, { handleNode: '办理' }, { notifyTo: [] }, { notifyTo: ['x'] }, { handleChat: 'ou_x' }, { handleChat: ['oc_x'] }, { handleChatNote: 1 }, { handleNote: 1 }]) assert.throws(() => pageRequestsOf({ ...CFG, ...bad }), /pageRequests/);
  assert.throws(() => pageRequestsOf({ ...CFG, formId: 'ABC-1' }), /formId/);
  assert.match(decodeURIComponent(requestFormUrl('678236754')), /create-form\/index\?id=678236754$/);
  assert.match(decodeURIComponent(requestFormUrl()), /pages\/create\/index$/);
});

test('page requests: passed by the last node, people are added and told, once', async () => {
  const env = await setup();
  try {
    await daily(env); page(env, 'aaaaaaa2', 'plain', [], { access: 'people', members: ['on_alice'] });
    const id = ask(env, 'daily，plain', [env.carol]);
    await poll(env);
    assert.equal(env.fake.sent.filter(s => /报表审批/.test(FakeFeishu.text(s.card))).length, 0, 'not their turn yet');
    turn(env, id); await poll(env); await poll(env);
    const [card, ...more] = heard(env, env.alice, /等你办理/);
    assert.equal(more.length, 0);
    assert.match(FakeFeishu.text(card.card), /NO-1.*on_carol.*库\.商户.*库\.交易/s);
    assert.deepEqual(members(env, 'aaaaaaa1'), ['owner', []]);
    handled(env, id); await poll(env); await poll(env);
    assert.deepEqual(members(env, 'aaaaaaa1'), ['people', ['on_carol']]);
    assert.deepEqual(members(env, 'aaaaaaa2'), ['people', ['on_alice', 'on_carol']]);
    for (const u of [env.bob, env.carol]) assert.equal(heard(env, u, /已经可以看了/).length, 1);
    // Taken off afterwards, they stay off; taking the approval back only asks those who handled it.
    await env.amber.bot.pages.setAccess('aaaaaaa1', { unionId: 'on_bob' }, 'owner', []);
    await poll(env);
    assert.deepEqual(members(env, 'aaaaaaa1'), ['owner', []]);
    env.fake.approvals.get(id)!.reverted = true; await poll(env); await poll(env);
    assert.equal(heard(env, env.alice, /被撤回.*要不要收回/s).length, 1);
    assert.deepEqual(env.amber.store.openPageRequests(), []);
  } finally { await env.close(); }
});

test('page requests: nobody is added when it was stopped, has problems or skipped the last node', async () => {
  const env = await setup();
  try {
    await daily(env);
    const id = ask(env, 'daily', [env.carol]);
    turn(env, id); await poll(env);
    const card = heard(env, env.alice, /等你办理/)[0];
    const no = await env.click(env.carol, card.id, { a: 'preq_stop', i: id });
    assert.match(JSON.stringify(no), /只有办理这张单的管理员/);
    assert.match(JSON.stringify(await env.click(env.alice, card.id, { a: 'preq_stop', i: id })), /已停止/);
    handled(env, id); await poll(env);
    assert.equal(heard(env, env.bob, /管理员停止了/).length, 1);
    const wrong = ask(env, 'nothing', [env.carol]); turn(env, wrong); await poll(env);
    assert.equal(heard(env, env.alice, /先不要办理/).length, 1);
    handled(env, wrong); await poll(env);
    const skipped = ask(env, 'daily', [env.carol]);
    Object.assign(env.fake.approvals.get(skipped)!, { status: 'APPROVED', tasks: [] }); await poll(env); await poll(env);
    assert.equal(heard(env, env.bob, /没有经过管理员办理/).length, 1);
    assert.deepEqual(members(env, 'aaaaaaa1'), ['owner', []]);
  } finally { await env.close(); }
});

test('page requests: finished without the list, or only handed on, nobody is added until it is confirmed', async () => {
  const env = await setup();
  try {
    await daily(env);
    const moved = ask(env, 'daily', [env.carol]); turn(env, moved); await poll(env);
    turn(env, moved, 'TRANSFERRED'); env.fake.approvals.get(moved)!.status = 'APPROVED'; await poll(env);
    assert.equal(heard(env, env.bob, /没有经过管理员办理/).length, 1);
    // Amber first sees it when it is over.
    const id = ask(env, 'daily', [env.carol]); handled(env, id); await poll(env); await poll(env);
    assert.deepEqual(members(env, 'aaaaaaa1'), ['owner', []]);
    const cards = heard(env, env.alice, /等你核对清单/); assert.equal(cards.length, 1);
    const ok = button(cards[0].card, 'preq_ok')!;
    assert.match(JSON.stringify(await env.click(env.carol, cards[0].id, ok)), /只有点了「已办理」的管理员/);
    assert.match(JSON.stringify(await env.click(env.alice, cards[0].id, { ...ok, l: 'other' })), /清单已经变了/);
    assert.match(JSON.stringify(await env.click(env.alice, cards[0].id, ok)), /已确认/);
    await poll(env);
    assert.deepEqual(members(env, 'aaaaaaa1'), ['people', ['on_carol']]);
  } finally { await env.close(); }
});

test('page requests: handed on, the one who finished it must have seen the list, and nobody else confirms it', async () => {
  const env = await setup();
  try {
    await daily(env);
    const onto = (id: string) => { last(env, id, [['ou_alice', 'TRANSFERRED'], ['ou_carol', 'APPROVED']]); env.fake.approvals.get(id)!.status = 'APPROVED'; };
    const id = ask(env, 'daily', [{ openId: 'ou_bob' }, env.carol]); turn(env, id); await poll(env);
    onto(id); await poll(env);
    assert.deepEqual(members(env, 'aaaaaaa1'), ['owner', []], 'alice had the list, carol finished it');
    assert.equal(heard(env, env.alice, /等你核对清单/).length, 0);
    const card = heard(env, env.carol, /等你核对清单/)[0], ok = button(card.card, 'preq_ok')!;
    assert.match(JSON.stringify(await env.click(env.alice, card.id, ok)), /只有点了「已办理」的管理员/);
    await env.click(env.carol, card.id, ok); await poll(env);
    assert.deepEqual(members(env, 'aaaaaaa1'), ['people', ['on_carol']]);
    // The list arrived after it was finished.
    page(env, 'aaaaaaa2', 'late'); const late = ask(env, 'late', [env.carol]); turn(env, late); await poll(env);
    handled(env, late); last(env, late, [['ou_alice', 'APPROVED']], 'PASS', 1000); await poll(env);
    assert.deepEqual(members(env, 'aaaaaaa2'), ['owner', []]);
    assert.equal(heard(env, env.alice, /等你核对清单/).length, 1);
  } finally { await env.close(); }
});

test('page requests: a task done by a rule, or a list Feishu gave no message for, is not enough', async () => {
  const env = await setup();
  try {
    await daily(env);
    const auto = ask(env, 'daily', [env.carol]); turn(env, auto); await poll(env);
    // DONE with nobody's PASS, then passed by a rule.
    last(env, auto, [['ou_alice', 'DONE']]); (env.fake.approvals.get(auto)!.timeline as any[]).push({ type: 'AUTO_PASS', open_id: 'ou_alice', task_id: 't-ou_alice', create_time: String(Date.now()) });
    env.fake.approvals.get(auto)!.status = 'APPROVED'; await poll(env);
    assert.equal(heard(env, env.bob, /没有经过管理员办理/).length, 1);
    // One is enough: the others' tasks read DONE, and only the one who did it had to see the list.
    page(env, 'aaaaaaa2', 'two'); const two = ask(env, 'two', [env.carol]); last(env, two, [['ou_alice', 'PENDING'], ['ou_dave', 'PENDING']]); await poll(env);
    last(env, two, [['ou_alice', 'APPROVED'], ['ou_dave', 'DONE']]); env.fake.approvals.get(two)!.status = 'APPROVED'; await poll(env);
    assert.deepEqual(members(env, 'aaaaaaa2'), ['people', ['on_carol']]);
    // The call came back without a message id: tried again, and not taken as seen.
    const { deps } = (env.amber.bot as any).pageRequests, send = deps.send; let calls = 0;
    deps.send = async () => { calls++; return undefined; };
    page(env, 'aaaaaaa3', 'three'); const three = ask(env, 'three', [env.carol]); turn(env, three); await poll(env); await poll(env);
    assert.ok(calls >= 2);
    assert.equal(env.amber.store.getPageRequest(three)!.progress.listed, undefined);
    deps.send = send; handled(env, three); await poll(env);
    assert.deepEqual(members(env, 'aaaaaaa3'), ['owner', []]);
    assert.equal(heard(env, env.alice, /等你核对清单/).length, 1);
    // From the version that kept only one list: as if nobody had been shown it, and it can be written to.
    page(env, 'aaaaaaa4', 'four'); const four = ask(env, 'four', [env.carol]); await poll(env);
    env.amber.store.setPageRequestProgress(four, { listed: 'abc' } as any);
    turn(env, four); await poll(env); await poll(env);
    assert.equal(typeof env.amber.store.getPageRequest(four)!.progress.listed!.ou_alice.at, 'number');
    assert.equal(heard(env, env.alice, /等你办理.*four/s).length, 1);
  } finally { await env.close(); }
});

test('page requests: an earlier node of the same name does not count, whether or not the last one was reached', async () => {
  for (const reached of [true, false]) {
    const env = await setup();
    try {
      await daily(env); const id = ask(env, 'daily', [env.carol]), a = env.fake.approvals.get(id)!;
      const early = { open_id: 'ou_alice', node_name: '办理', node_id: 'n1', id: 't1' };
      a.tasks = [{ ...early, status: 'PENDING' }]; await poll(env);
      a.tasks = [{ ...early, status: 'APPROVED' }, ...(reached ? [{ open_id: '', status: 'APPROVED', node_name: '办理', node_id: 'n2', id: 't2' }] : [])];
      a.timeline = [{ type: 'PASS', open_id: 'ou_alice', task_id: 't1', create_time: String(Date.now()) }, { type: 'AUTO_PASS', open_id: '', task_id: 't2', create_time: String(Date.now()) }];
      a.status = 'APPROVED'; await poll(env);
      assert.deepEqual(members(env, 'aaaaaaa1'), ['owner', []], String(reached));
      const ok = ask(env, 'daily', [env.carol]), b = env.fake.approvals.get(ok)!;
      b.tasks = [{ ...early, status: 'APPROVED' }, { open_id: 'ou_alice', status: 'PENDING', node_name: '办理', node_id: 'n2', id: 't2' }]; await poll(env);
      b.tasks[1].status = 'APPROVED'; b.timeline = [{ type: 'PASS', open_id: 'ou_alice', task_id: 't2', create_time: String(Date.now()) }];
      b.status = 'APPROVED'; await poll(env);
      assert.deepEqual(members(env, 'aaaaaaa1'), ['people', ['on_carol']]);
    } finally { await env.close(); }
  }
});

test('page requests: a list with data also goes to the group, once, and proves nothing', async () => {
  const env = await setup({ handleChat: 'oc_data', handleChatNote: '在群里核对' });
  try {
    env.fake.chats.set('oc_data', { ...env.fake.chats.get(GROUP)! });
    await daily(env); page(env, 'aaaaaaa2', 'plain');
    const inChat = () => env.fake.sent.filter(s => s.to.chatId === 'oc_data');
    const id = ask(env, 'daily', [env.carol]), none = ask(env, 'plain', [env.carol]);
    await poll(env); assert.equal(inChat().length, 0, 'not before the last node');
    turn(env, id); turn(env, none); await poll(env); await settle(); await poll(env); await settle();
    assert.equal(inChat().length, 1);
    const t = FakeFeishu.text(inChat()[0].card);
    assert.match(t, /NO-1.*在群里核对.*on_carol.*库\.商户.*库\.交易/s); assert.doesNotMatch(t, /停止这张单/);
    assert.equal(heard(env, env.alice, /等你办理/).length, 2, 'they are told as before');
    assert.deepEqual(Object.keys(env.amber.store.getPageRequest(id)!.progress.listed as object), ['ou_alice']);
    handled(env, id); await poll(env);
    assert.deepEqual(members(env, 'aaaaaaa1'), ['people', ['on_carol']]); assert.equal(inChat().length, 1);
    // Out of the group, the rest goes on.
    env.fake.chats.delete('oc_data'); page(env, 'aaaaaaa3', 'other', ['甲']);
    const out = ask(env, 'other', [env.carol]); turn(env, out); await poll(env); await settle(); handled(env, out); await poll(env);
    assert.deepEqual(members(env, 'aaaaaaa3'), ['people', ['on_carol']]); assert.equal(inChat().length, 1);
  } finally { await env.close(); }
});

/** The group is told on the side: let it finish. */
const settle = () => new Promise(r => setTimeout(r, 30));
const withChat = async (f: (env: Env, inChat: () => any[], create: (g: (send: () => Promise<any>, data: any, timeout?: number) => Promise<any>) => void) => Promise<void>) => {
  const env = await setup({ handleChat: 'oc_data' });
  try {
    env.fake.chats.set('oc_data', { ...env.fake.chats.get(GROUP)! }); await daily(env);
    const m = env.fake.im.v1.message, real = m.create;
    await f(env, () => env.fake.sent.filter(s => s.to.chatId === 'oc_data'), g => { m.create = async (a: any) => a.data.receive_id === 'oc_data' ? g(() => real(a), a.data, a.timeout) : real(a); });
  } finally { await env.close(); }
};

test('page requests: stopped meanwhile, the group is not told', () => withChat(async (env, inChat) => {
  const id = ask(env, 'daily', [env.carol]); turn(env, id);
  const m = env.fake.im.v1.message, real = m.create;
  // Alice stops it the moment she gets her card.
  m.create = async (a: any) => { const r = await real(a); if (a.data.receive_id === 'ou_alice') (env.amber.bot as any).pageRequests.stop(id, { unionId: 'on_alice', openId: 'ou_alice' }, false); return r; };
  await poll(env); await settle(); await poll(env); await settle();
  assert.equal(heard(env, env.alice, /等你办理/).length, 1); assert.equal(inChat().length, 0);
}));

test('page requests: gone back to an earlier node meanwhile, the group is not told', () => withChat(async (env, inChat) => {
  const id = ask(env, 'daily', [env.carol]); turn(env, id);
  const m = env.fake.im.v1.message, real = m.create, a = env.fake.approvals.get(id)!;
  m.create = async (x: any) => { const r = await real(x); if (x.data.receive_id === 'ou_alice') a.tasks = [{ open_id: 'ou_carol', status: 'PENDING', node_name: '审批', node_id: 'n1', id: 't0' }, { open_id: 'ou_alice', status: 'REJECTED', node_name: '办理', node_id: 'n2', id: 't-ou_alice' }]; return r; };
  await poll(env); await settle(); await poll(env); await settle();
  assert.equal(heard(env, env.alice, /等你办理/).length, 1); assert.equal(inChat().length, 0);
  m.create = real; turn(env, id); await poll(env); await settle(); assert.equal(inChat().length, 1, 'told once it is there again');
}));

test('page requests: a group message that hangs holds up nothing', () => withChat(async (env, inChat, create) => {
  let calls = 0, go = () => {}; const gate = new Promise<void>(r => { go = r; });
  create(async (send, _data, timeout) => { calls++; assert.equal(timeout, 20_000, 'the request itself ends'); await gate; return send(); });
  const id = ask(env, 'daily', [env.carol]); turn(env, id); await poll(env); await settle(); await poll(env); await settle();
  assert.equal(calls, 1, 'one at a time');
  handled(env, id); const next = ask(env, 'daily', [env.alice]); await poll(env);
  assert.deepEqual(members(env, 'aaaaaaa1'), ['people', ['on_carol']]); assert.ok(env.amber.store.getPageRequest(next));
  go(); await settle(); assert.equal(inChat().length, 1);
}));

test('page requests: a lost receipt does not post the list twice, nor is it tried past the hour', () => withChat(async (env, inChat, create) => {
  const uuids: string[] = []; let lose = true;
  create(async (send, data) => { uuids.push(data.uuid); const r = await send(); if (lose) throw new Error('socket hang up'); return r; });
  const id = ask(env, 'daily', [env.carol]); turn(env, id); await poll(env); await settle(); await poll(env); await settle();
  lose = false; await poll(env); await settle(); await poll(env); await settle();
  assert.equal(uuids.length, 3); assert.equal(new Set(uuids).size, 1); assert.ok(uuids[0].length <= 50); assert.equal(inChat().length, 1);
  // Another request has its own; first tried an hour ago, it is given up on.
  lose = true; const old = ask(env, 'daily', [env.carol]); turn(env, old); await poll(env); await settle();
  assert.notEqual(uuids[3], uuids[0]);
  const p = env.amber.store.getPageRequest(old)!.progress; for (const k of Object.keys(p.chat!)) p.chat![k] -= 3600_000; env.amber.store.setPageRequestProgress(old, p);
  await poll(env); await settle(); await poll(env); await settle();
  assert.equal(uuids.length, 4);
}));

test('page requests: people chosen from the group lose the page with the group, whatever is saved', async () => {
  const env = await setup();
  try {
    const { pages } = env.amber.bot; env.fake.chats.get(GROUP)!.members.add('on_carol');
    page(env, 'aaaaaaa1', 'daily', [], { access: 'members', members: ['on_carol'] });
    await pages.setAccess('aaaaaaa1', { unionId: 'on_bob' }, 'people', ['on_carol']);
    assert.deepEqual(members(env, 'aaaaaaa1'), ['members', ['on_carol']]);
    // Someone outside the group is let in by a request: that is for them alone.
    await pages.open(['aaaaaaa1'], ['on_dave'], { instance: 'I', still: () => true });
    const can = (u: string) => pages.canView(env.amber.store.getPage('aaaaaaa1')!, u);
    assert.deepEqual([await can('on_dave'), await can('on_carol')], [true, true]);
    env.fake.chats.get(GROUP)!.members.delete('on_carol'); (env.amber.bot as any).memberCache.clear();
    assert.deepEqual([await can('on_dave'), await can('on_carol')], [true, false]);
    await pages.setAccess('aaaaaaa1', { unionId: 'on_bob' }, 'people', ['on_carol']);
    assert.deepEqual([await can('on_dave'), env.amber.store.getPage('aaaaaaa1')!.direct], [false, []]);
    // The same from 'the whole group', whose extra people were let in by a request.
    env.fake.chats.get(GROUP)!.members.add('on_carol'); (env.amber.bot as any).memberCache.clear();
    page(env, 'aaaaaaa2', 'team', [], { access: 'group', members: ['on_dave'] });
    await pages.setAccess('aaaaaaa2', { unionId: 'on_bob' }, 'people', ['on_carol', 'on_dave']);
    const p = env.amber.store.getPage('aaaaaaa2')!;
    assert.deepEqual([p.access, p.members, p.direct], ['members', ['on_carol', 'on_dave'], ['on_dave']]);
  } finally { await env.close(); }
});

test('page requests: turned down, the one who asked hears why', async () => {
  const env = await setup();
  try {
    await daily(env);
    const id = ask(env, 'daily', [env.carol]); await poll(env);
    env.fake.sendFails = true;
    Object.assign(env.fake.approvals.get(id)!, { status: 'REJECTED', timeline: [{ type: 'REJECT', comment: '不需要看' }] });
    await poll(env);
    env.fake.sendFails = false;
    await poll(env); await poll(env);
    assert.equal(heard(env, env.bob, /没有通过.*不需要看/s).length, 1, 'told again after Feishu failed, then never more');
    assert.deepEqual(env.amber.store.openPageRequests(), []);
    // Over before Amber first looked: nobody is told about old ones.
    const old = ask(env, 'daily', [env.carol]); env.fake.approvals.get(old)!.status = 'REJECTED'; await poll(env);
    assert.equal(heard(env, env.bob, /没有通过/).length, 1);
  } finally { await env.close(); }
});

test('page requests: the website takes people off but adds nobody', async () => {
  const env = await setup({ notifyTo: ['ou_dave'] });
  try {
    const { pages } = env.amber.bot, me = { unionId: 'on_bob' };
    page(env, 'aaaaaaa1', 'daily', [], { access: 'people', members: ['on_alice', 'on_carol'] });
    await assert.rejects(pages.setAccess('aaaaaaa1', me, 'people', ['on_alice', 'on_x']), /飞书审批/);
    await pages.setAccess('aaaaaaa1', me, 'people', ['on_alice']);
    assert.deepEqual(members(env, 'aaaaaaa1'), ['people', ['on_alice']]);
    // A page for the whole group: someone from outside is added next to it, and can be taken off again.
    page(env, 'aaaaaaa2', 'team', [], { access: 'group' });
    const id = ask(env, 'team', [{ openId: 'ou_dave' }]);
    env.fake.users.push({ email: 'dave@x', unionId: 'on_dave', openId: 'ou_dave', name: 'Dave' });
    turn(env, id); await poll(env);
    assert.equal(heard(env, env.alice, /办理/).length, 0, 'notifyTo stands in for the people of the node');
    handled(env, id); await poll(env);
    assert.deepEqual(members(env, 'aaaaaaa2'), ['group', []], 'alice finished it without the list: dave confirms');
    const card = heard(env, { openId: 'ou_dave' }, /等你核对清单/)[0];
    (env.amber.bot as any).pageRequests.confirm(id, { unionId: 'on_dave', openId: 'ou_dave' }, button(card.card, 'preq_ok')!.l); await poll(env);
    assert.deepEqual(members(env, 'aaaaaaa2'), ['group', ['on_dave']]);
    assert.equal(await pages.canView(env.amber.store.getPage('aaaaaaa2')!, 'on_dave'), true);
    await pages.setAccess('aaaaaaa2', me, 'group', []);
    assert.equal(await pages.canView(env.amber.store.getPage('aaaaaaa2')!, 'on_dave'), false);
    // Stopped at the last moment: asked again right before anyone is added.
    await pages.open(['aaaaaaa1'], ['on_carol'], { instance: id, still: () => false });
    assert.deepEqual(members(env, 'aaaaaaa1'), ['people', ['on_alice']]);
    // Two pages of one name are told apart by id.
    page(env, 'aaaaaaa3', 'other', [], { title: 'daily' });
    assert.equal(pages.requestName(env.amber.store.getPage('aaaaaaa1')!), 'aaaaaaa1');
    const called = (id: string) => pages.requestName(env.amber.store.getPage(id)!);
    assert.equal(called('aaaaaaa3'), 'other', 'its title is shared, its name is not');
    // What people see it called, unless that cannot be typed as one name; each leads back to its page.
    page(env, 'aaaaaaa4', 'plan', [], { title: '经营 看板' }); page(env, 'aaaaaaa5', 'both', [], { title: '日报，周报' }); page(env, 'aaaaaaa6', 'sly', [], { title: 'aaaaaaa4' });
    assert.deepEqual(['aaaaaaa4', 'aaaaaaa5', 'aaaaaaa6'].map(called), ['经营 看板', 'both', 'sly']);
    const all = ['aaaaaaa1', 'aaaaaaa3', 'aaaaaaa4', 'aaaaaaa5', 'aaaaaaa6'], each = ask(env, all.map(called).join('，'), [env.carol]); await poll(env);
    assert.deepEqual(env.amber.store.getPageRequest(each)!.data.pages.map(p => p.id), all);
    const by = ask(env, 'aaaaaaa1', [env.carol]); await poll(env);
    assert.deepEqual(env.amber.store.getPageRequest(by)!.data.pages.map(p => p.name), ['daily']);
  } finally { await env.close(); }
});

test('page requests: people taken off a page are named to the group that checks access to data', async () => {
  const env = await setup({ handleChat: 'oc_data' });
  try {
    env.fake.chats.set('oc_data', { ...env.fake.chats.get(GROUP)! });
    await daily(env); page(env, 'aaaaaaa2', 'plain', [], { access: 'people', members: ['on_carol'] });
    const { store, bot } = env.amber, by = { unionId: 'on_bob' };
    const told = () => env.fake.sent.filter(s => (s.to as any).chatId === 'oc_data').map(s => FakeFeishu.text(s.card));
    const settle = async (n: number) => { for (let i = 0; i < 50 && told().length < n; i++) await new Promise(r => setTimeout(r, 10)); await new Promise(r => setTimeout(r, 50)); assert.equal(told().length, n); };
    store.updatePage('aaaaaaa1', { access: 'people', members: ['on_alice', 'on_carol'] });
    await bot.pages.setAccess('aaaaaaa1', by, 'people', ['on_alice']);
    await settle(1);
    assert.match(told()[0], /移出报表名单.*on_carol.*库\.商户.*库\.交易/s);
    assert.doesNotMatch(told()[0], /on_alice/);
    // Nothing changes for anyone: nothing is said.
    await bot.pages.setAccess('aaaaaaa1', by, 'people', ['on_alice']);
    // It asks for no data.
    await bot.pages.setAccess('aaaaaaa2', by, 'owner', []);
    await settle(1);
    await bot.pages.setAccess('aaaaaaa1', by, 'owner', []);
    await settle(2);
    assert.match(told()[1], /on_alice/);
    // Off the list, but in the group that may open it.
    store.updatePage('aaaaaaa1', { access: 'people', members: ['on_carol'] });
    const isMember = (bot.pages as any).deps.isMember;
    (bot.pages as any).deps.isMember = async () => true;
    await bot.pages.setAccess('aaaaaaa1', by, 'group', []);
    await settle(2);
    (bot.pages as any).deps.isMember = isMember;
    // Feishu does not answer at first.
    store.updatePage('aaaaaaa1', { access: 'people', members: ['on_carol'] });
    const pr = (bot as any).pageRequests, send = pr.deps.send;
    pr.retryMs = 1; let failed = 0; const uuids = new Set<string>();
    pr.deps.send = async (...a: any[]) => { uuids.add(a[2].uuid); if (failed++ < 2) throw new Error('timeout'); return send(...a); };
    await bot.pages.setAccess('aaaaaaa1', by, 'owner', []);
    await settle(3);
    assert.equal(uuids.size, 1);
  } finally { await env.close(); }
});
