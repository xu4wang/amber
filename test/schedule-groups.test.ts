// A schedule's result sent to several groups: who may be chosen, one run for all of them, one that fails or is left.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, activate, script, urlButton, GROUP } from './env.ts';
import { FakeFeishu } from './fake-feishu.ts';

const G2 = 'oc_second', G3 = 'oc_third', OUT = 'oc_outside', NOBOT = 'oc_nobot', NOTME = 'oc_notme';

async function setup() {
  const env = await makeEnv();
  const { fake, bob, alice } = env, { store, bot } = env.amber, web = `http://127.0.0.1:${env.webPort}`;
  const add = (id: string, name: string, members: string[]) => fake.chats.set(id, { mode: 'group', name, members: new Set(members) });
  add(G2, '经营群', ['BOT', bob.unionId, alice.unionId]);
  add(G3, '管理群', ['BOT', bob.unionId]);
  add(OUT, '外部群', ['BOT', bob.unionId]);
  add(NOBOT, '没有机器人的群', [bob.unionId]);
  add(NOTME, '别人的群', ['BOT', alice.unionId]);
  fake.external.add(OUT);
  const login = async (u: any) => { await env.dm(u, '登录'); return (await fetch(urlButton(fake.sent.at(-1)!.card)!, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]; };
  const call = async (cookie: string, path: string, body?: object) => {
    const r = await fetch(web + path, body ? { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-amber': '1', origin: web }, body: JSON.stringify(body) } : { headers: { cookie } });
    return { status: r.status, body: await r.json() as any };
  };
  const app = await activate(env, { chatId: GROUP, chatType: 'group', name: '日报', params: [], script: script('print("新增 12 @alice")') }, bob);
  const make = (c: string, to?: string[]) => call(c, '/web/api/schedules', { scope: `group:${GROUP}`, commandId: app, args: {}, at: '每天 09:00', ...(to ? { to } : {}) });
  const got = (chat: string) => fake.sent.filter(m => m.to.chatId === chat && /⏰ 定时：日报/.test(FakeFeishu.text(m.card))).length;
  const told = (re: RegExp) => fake.sent.filter(m => m.to.unionId === bob.unionId && re.test(FakeFeishu.text(m.card))).length;
  const leave = (chat: string, u: any) => { fake.chats.get(chat)!.members.delete(u.unionId); (bot as any).memberCache.delete(chat); };
  return { env, store, bot, app, call, make, got, told, leave, bobC: await login(bob), aliceC: await login(alice), run: (id: string) => bot.scheduler.runOnce(store.getSchedule(id)!, true) };
}

test('only inner groups that both the person and Amber are in can be chosen; without a choice it stays as it was', async () => {
  const t = await setup();
  try {
    const { groups } = (await t.call(t.bobC, '/web/api/schedule-groups')).body;
    assert.deepEqual(groups.map((g: any) => g.chatId).sort(), [GROUP, G2, G3].sort());
    for (const bad of [[OUT], [NOBOT], [NOTME], ['home', NOTME], []]) assert.equal((await t.make(t.bobC, bad)).status, 400, JSON.stringify(bad));
    assert.equal(t.store.allSchedules().length, 0);
    for (const to of [undefined, ['home'], [GROUP]]) {
      const id = (await t.make(t.bobC, to)).body.scheduleId;
      assert.equal(t.store.getSchedule(id)!.targets, null);
      const n = t.got(GROUP);
      await t.run(id);
      assert.equal(t.got(GROUP), n + 1);
    }
    assert.equal(t.got(G2), 0);
  } finally { await t.env.close(); }
});

test('one run, the same result to each group; whoever is @ed hears once', async () => {
  const t = await setup();
  try {
    const id = (await t.make(t.bobC, [G2, 'home', G3])).body.scheduleId;
    await t.run(id);
    assert.deepEqual([t.got(GROUP), t.got(G2), t.got(G3)], [1, 1, 1]);
    assert.equal(t.store.scheduleUsage(id).runs, 1);
    assert.equal(t.store.getSchedule(id)!.lastStatus, 'ok');
    const dms = t.env.fake.sent.filter(m => m.to.openId === t.env.alice.openId && /@ 了你/.test(FakeFeishu.text(m.card)));
    assert.equal(dms.length, 1, 'in two of the groups, one private copy');
    // Its own group can be left out.
    const only = (await t.make(t.bobC, [G2])).body.scheduleId;
    await t.run(only);
    assert.deepEqual([t.got(GROUP), t.got(G2)], [1, 2]);
  } finally { await t.env.close(); }
});

test('only the creator changes where it goes, also not an admin', async () => {
  const t = await setup();
  try {
    const id = (await t.make(t.bobC)).body.scheduleId, path = `/web/api/schedules/${id}/targets`;
    assert.equal((await t.call(t.aliceC, path, { to: [G2] })).status, 403, 'an admin who is in that group');
    assert.equal((await t.call(t.bobC, path, { to: [NOTME] })).status, 400);
    assert.equal(t.store.getSchedule(id)!.targets, null);
    assert.equal((await t.call(t.bobC, path, { to: ['home', G3] })).status, 200);
    assert.deepEqual(t.store.getSchedule(id)!.targets, ['home', G3]);
    const g = (await t.call(t.bobC, '/web/api/overview')).body.groups.find((x: any) => x.chatId === GROUP);
    assert.deepEqual(g.schedules[0].to, [{ id: 'home' }, { id: G3, name: '管理群' }]);
    assert.equal((await t.call(t.bobC, path, { to: ['home'] })).status, 200);
    assert.equal(t.store.getSchedule(id)!.targets, null);
  } finally { await t.env.close(); }
});

test('a group that cannot be reached does not stop the others; the creator hears once', async () => {
  const t = await setup();
  try {
    const id = (await t.make(t.bobC, ['home', G2, G3])).body.scheduleId;
    t.env.fake.chats.get(G2)!.members.delete('BOT');
    await t.run(id);
    await t.run(id);
    assert.deepEqual([t.got(GROUP), t.got(G2), t.got(G3)], [2, 0, 2]);
    const s = t.store.getSchedule(id)!;
    assert.deepEqual([s.lastStatus, s.status, s.failCount], ['delivery_partial', 'active', 0]);
    assert.equal(t.told(/没有发到所有群/), 1);
    t.env.fake.chats.get(G2)!.members.add('BOT');
    await t.run(id);
    assert.equal(t.store.getSchedule(id)!.lastStatus, 'ok');
    assert.equal(t.got(G2), 1);
  } finally { await t.env.close(); }
});

test('a group the creator left is dropped; with none left the schedule pauses without running', async () => {
  const t = await setup();
  try {
    const id = (await t.make(t.bobC, [G2, G3])).body.scheduleId;
    t.leave(G2, t.env.bob);
    await t.run(id);
    assert.deepEqual([t.got(G2), t.got(G3)], [0, 1]);
    assert.deepEqual(t.store.getSchedule(id)!.targets, [G3]);
    assert.equal(t.told(/少发了几个群/), 1);
    t.leave(G3, t.env.bob);
    await t.run(id);
    const s = t.store.getSchedule(id)!;
    assert.deepEqual([s.status, s.targets, t.got(G3), t.store.scheduleUsage(id).runs], ['paused', [], 1, 1]);
    assert.equal((await t.call(t.bobC, `/web/api/schedules/${id}/resume`, {})).status, 400);
    assert.equal((await t.call(t.bobC, `/web/api/schedules/${id}/targets`, { to: ['home'] })).status, 200);
    assert.equal((await t.call(t.bobC, `/web/api/schedules/${id}/resume`, {})).status, 200);
  } finally { await t.env.close(); }
});
