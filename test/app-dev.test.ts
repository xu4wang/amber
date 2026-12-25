// 开发版 of an app: saved without review when others use the app (or it reaches too far for self-use); its creator alone
// runs it, by hand, while everyone else keeps the live version. A page and the apps it needs are published together.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activate, button, script, GROUP, listVersion } from './env.ts';
import { FakeFeishu } from './fake-feishu.ts';
import { setup } from './page-env.ts';
import { runCommand } from '../src/engine.ts';

const scope = `group:${GROUP}`;
async function ready(cfg: object = { selfUse: { services: [] } }) {
  const s = await setup(cfg);
  const { env, bob, carol } = s;
  const store = env.amber.store;
  /** Submitted and tried by bob. */
  const draft = async (name: string, code: string, extra: object = {}, more: object = {}) => {
    const r = await env.submit({ chatId: GROUP, chatType: 'group', name, params: [], script: script(code, extra as any), claimer: bob.email, ...more });
    assert.equal(r.ok, true, JSON.stringify(r));
    await env.click(bob, r.claimMessageId, { a: 'claim_try', c: r.id });
    await env.waitFor(() => button(env.fake.cardOf(r.claimMessageId), 'claim_submit'));
    return r;
  };
  const save = async (name: string, code: string, extra: object = {}, more: object = {}) => {
    const r = await draft(name, code, extra, more);
    r.card = JSON.stringify(await env.click(bob, r.claimMessageId, { a: 'claim_self', c: r.id }));
    return r;
  };
  const say = (name: string, code = `print("${name} v1")`, options = {}) => activate(env, { chatId: GROUP, chatType: 'group', name, params: [], script: script(code), options }, bob);
  const decide = async (id: string, how: 'APPROVED' | 'REJECTED') => {
    const inst = store.getReview(id).instance!;
    env.fake.decide(inst, Object.fromEntries(env.fake.approvals.get(inst)!.tasks.map((t: any) => [t.open_id, how])));
    await env.amber.bot.onApprovalEvent(inst);
  };
  const st = (id: string) => store.getCommand(id)!.status;
  const bobC = await s.login(bob), carolC = await s.login(carol);
  const page = async (apps: string[], html = 'p1') => { await s.publish(html, { apps }); await s.confirm(); const id = store.pageByName(GROUP, 'report')!.id; return { id, url: `/p/${id}/`, api: `/web/api/pages/${id}` }; };
  const group = async (cookie: string) => JSON.parse((await s.get(cookie, '/web/api/overview')).text).groups.find((g: any) => g.chatId === GROUP);
  return { ...s, store, draft, save, say, decide, st, bobC, carolC, page, group };
}

test('开发版: the creator runs the new version, everyone and everything else the live one', async () => {
  const t = await ready();
  const { env, bob, carol, store, bobC, carolC, st } = t;
  try {
    const v1 = await t.say('查数', undefined, { schedulable: true });
    const p = await t.page(['查数']);
    assert.equal((await t.post(bobC, `${p.api}/access`, { version: listVersion(env, `${p.api}/access`), access: 'group' })).body.ok, true);
    const sch = await env.amber.bot.scheduler.create({ cmd: store.getCommand(v1)!, chatId: GROUP, chatType: 'group', replyTo: null, inThread: false,
      creator: { unionId: bob.unionId, openId: bob.openId, chatId: GROUP, chatType: 'group', channel: 'web' }, args: {}, rule: { kind: 'daily', time: '09:00', tz: 'Asia/Shanghai' }, requestedBy: 'test', via: {} } as any);

    const v2 = await t.save('查数', 'print("查数 v2")', {}, { options: { schedulable: true } });
    assert.match(v2.card, /已存为开发版.*别人还看不到/s);
    assert.deepEqual([st(v1), st(v2.id)], ['active', 'dev']);

    // The page: the live version for both, the new one in the 开发版 the owner opens (its files did not change).
    const run = async (c: string, body = {}) => (await t.post(c, `${p.api}/run`, { app: '查数', ...body })).body;
    assert.match((await run(carolC)).markdown, /v1/);
    assert.match((await run(bobC)).markdown, /v1/);
    const d = await run(bobC, { dev: true });
    assert.match(d.markdown, /v2/);
    assert.equal(d.dev, true);
    assert.equal((await run(carolC, { dev: true })).ok, false);
    const mine = await t.open(bobC, p.url + 'dev/');
    assert.deepEqual([mine.data.dev, mine.data.draft.apps, mine.data.draft.review], [true, [v2.id], ['查数']]);
    assert.equal((await t.open(carolC, p.url)).data.draft, null);
    assert.equal((await t.open(carolC, p.url + 'dev/')).data, null);

    // Nobody else reaches it, by any way in; nor does a schedule.
    const c2 = store.getCommand(v2.id)!;
    const as = (u: any, channel: string) => ({ unionId: u.unionId, openId: u.openId, chatId: GROUP, chatType: 'group', channel }) as any;
    for (const ch of ['bot', 'web', 'page', 'agent']) await assert.rejects(runCommand(store, c2, {}, as(carol, ch), {}, { dev: true, viaForm: true, asPerson: true }), /只有创建人/, ch);
    await assert.rejects(runCommand(store, c2, {}, as(bob, 'schedule'), {}, { dev: true }), /手动/);
    await assert.rejects(runCommand(store, c2, {}, as(bob, 'agent'), {}, { dev: true }), /手动/);
    await assert.rejects(runCommand(store, c2, {}, as(bob, 'web')), /./, 'only where the 开发版 was asked for');
    assert.equal((await t.post(carolC, '/web/api/run', { scope, commandId: v2.id })).status, 404);
    for (const op of ['submit', 'drop', 'golive']) assert.equal((await t.post(carolC, `/web/api/commands/${v2.id}/${op}`, { scope })).status, 404, op);
    assert.equal((await t.get(carolC, `/web/api/commands/${v2.id}/source?scope=${scope}`)).status, 404);
    assert.equal((await t.post(bobC, '/web/api/schedules', { scope, commandId: v2.id, at: '每天 09:00' })).status, 404);
    await env.amber.bot.scheduler.runOnce(store.getSchedule(sch.id)!, false);
    assert.equal(store.getSchedule(sch.id)!.commandId, v1);

    // The creator on the website: beside the live app, not in its place.
    const row = (await t.group(bobC)).commands.filter((c: any) => c.name === '查数');
    assert.equal(row.length, 1);
    assert.deepEqual([row[0].id, row[0].devView.id, row[0].devView.dev, row[0].devView.hasLive], [v1, v2.id, 'dev', true]);
    assert.match((await t.post(bobC, '/web/api/run', { scope, commandId: v2.id })).body.markdown, /v2/);

    // A newer one replaces it.
    const v3 = await t.save('查数', 'print("查数 v3")');
    assert.deepEqual([st(v2.id), st(v3.id)], ['rejected', 'dev']);
    assert.match((await run(bobC, { dev: true })).markdown, /v3/);

    // Turned down: a 开发版 again, and it can be sent once more. Approved: live for everyone.
    assert.equal((await t.post(bobC, `/web/api/commands/${v3.id}/submit`, { scope })).body.ok, true);
    assert.equal(st(v3.id), 'pending');
    assert.match((await run(bobC, { dev: true })).markdown, /v3/, 'still usable while in review');
    assert.match((await run(carolC)).markdown, /v1/);
    await t.decide(v3.id, 'REJECTED');
    assert.deepEqual([st(v1), st(v3.id)], ['active', 'dev']);
    assert.equal((await t.post(bobC, `/web/api/commands/${v3.id}/submit`, { scope })).body.ok, true);
    await t.decide(v3.id, 'APPROVED');
    assert.deepEqual([st(v1), st(v3.id)], ['retired', 'active']);
    assert.match((await run(carolC)).markdown, /v3/);
    assert.equal((await t.get(bobC, p.url + 'dev/')).location, p.url, 'no 开发版 any more');
  } finally { await env.close(); }
});

test('开发版: an app with nothing live works for its creator alone, in chat, by agent (with a click) and on a page', async () => {
  const t = await ready();
  const { env, bob, carol, fake, store, bobC, carolC, st } = t;
  try {
    const a = await t.save('新应用', 'print("新 v1")', { network: true });
    assert.equal(st(a.id), 'dev');
    // In the group: bob only, with the mark on the card.
    await env.say(bob, GROUP, '新应用');
    await env.waitFor(() => fake.sent.some((m: any) => /【开发版】新应用/.test(JSON.stringify(m.card)) ));
    const n = fake.sent.length;
    await env.say(carol, GROUP, '新应用');
    assert.ok(!fake.sent.slice(n).some((m: any) => /新 v1/.test(JSON.stringify(m.card))));

    // An agent: a card, and bob's click.
    const ctx = (u: any) => ({ chatId: GROUP, chatType: 'group', label: 'TestBot', user: u.email });
    const l = (await env.api('POST', '/v1/commands/list', ctx(bob))).body.commands.find((c: any) => c.name === '新应用');
    assert.deepEqual([l.dev, l.run], [true, 'confirm_card']);
    assert.equal((await env.api('POST', '/v1/commands/list', ctx(carol))).body.commands.some((c: any) => c.name === '新应用'), false);
    const r = (await env.api('POST', '/v1/runs', { ...ctx(bob), command: '新应用' })).body;
    assert.equal(r.mode, 'confirm_card');
    const card = fake.lastTo((s: any) => !!button(s.card, 'req_ok'))!;
    await env.click(carol, card.id, button(card.card, 'req_ok')!);
    assert.equal(store.getRequest(r.requestId)!.status, 'awaiting');
    await env.click(bob, card.id, button(card.card, 'req_ok')!);
    await env.waitFor(() => store.getRequest(r.requestId)!.status === 'done');
    assert.match(FakeFeishu.text(fake.cardOf(card.id)), /新 v1/);
    assert.match(JSON.stringify(fake.cardOf(card.id)), /【开发版】新应用/);
    assert.match((await env.api('POST', '/v1/schedules', { ...ctx(bob), command: '新应用', at: '每天 09:00' })).body.message, /开发版/);
    for (const path of ['/v1/commands/retire', '/v1/commands/scope']) assert.equal((await env.api('POST', path, { ...ctx(env.alice), command: '新应用', global: true })).body.ok, false, path);

    // A page may call it; the owner's result says so. Sharing it asks for a review first.
    const p = await t.page(['新应用']);
    const run = (await t.post(bobC, `${p.api}/run`, { app: '新应用' })).body;
    assert.deepEqual([run.ok, run.dev], [true, true]);
    assert.deepEqual((await t.open(bobC, p.url)).data.draft.only, ['新应用']);
    let s = (await t.post(bobC, `${p.api}/access`, { version: listVersion(env, `${p.api}/access`), access: 'group' })).body;
    assert.equal(s.error, 'needs_review');
    assert.equal(store.getPage(p.id)!.access, 'owner');
    s = (await t.post(bobC, `${p.api}/access`, { version: listVersion(env, `${p.api}/access`), access: 'group', submit: true })).body;
    assert.deepEqual([s.ok, s.access, s.submitted], [true, 'owner', ['新应用']]);
    assert.equal((await t.open(carolC, p.url)).data, null, 'not shared before the review');
    await t.decide(a.id, 'APPROVED');
    assert.deepEqual([st(a.id), store.getPage(p.id)!.access], ['active', 'group']);
    assert.equal((await t.post(carolC, `${p.api}/run`, { app: '新应用' })).body.ok, true);

    // The same name again is a new version of it.
    const b = await t.save('新应用', 'print("新 v2")', { network: true });
    assert.equal(store.getCommand(b.id)!.line, store.getCommand(a.id)!.line);
    // Taken offline, its 开发版 goes too.
    for (const p of store.listPages()) env.amber.bot.pages.remove(p.id, bob.unionId, false);   // an app goes offline after the pages that use it
    await env.amber.bot.retire(a.id, { unionId: bob.unionId }, 'bob');
    assert.deepEqual([st(a.id), st(b.id)], ['retired', 'rejected']);
  } finally { await env.close(); }
});

test('publishing: the page and its apps go live together, once every app has passed', async () => {
  const t = await ready();
  const { env, store, bobC, carolC, st, fake, bob } = t;
  try {
    const x1 = await t.say('甲'), y1 = await t.say('乙');
    const p = await t.page(['甲', '乙']);
    await t.post(bobC, `${p.api}/access`, { version: listVersion(env, `${p.api}/access`), access: 'group' });
    const x2 = await t.save('甲', 'print("甲 v2")'), y2 = await t.save('乙', 'print("乙 v2")');
    await t.publish('p2', { apps: ['甲', '乙'] });
    const draft = async () => (await t.open(bobC, p.url + 'dev/')).data.draft;
    let d = await draft();
    assert.deepEqual([d.review, d.waiting], [['甲', '乙'], false]);
    assert.equal((await t.post(bobC, `${p.api}/publish`, { version: d.version, apps: d.apps })).body.error, 'needs_review');
    assert.match((await t.post(bobC, `${p.api}/publish`, { version: d.version, apps: [x2.id], submit: true })).body.message, /又更新了/);
    const r = (await t.post(bobC, `${p.api}/publish`, { version: d.version, apps: d.apps, submit: true })).body;
    assert.deepEqual([r.ok, r.submitted], [true, ['甲', '乙']]);
    assert.equal((await draft()).waiting, true);

    const seen = async () => [(await t.open(carolC, p.url)).html, ...(await Promise.all(['甲', '乙'].map(async a => (await t.post(carolC, `${p.api}/run`, { app: a })).body.markdown.trim())))];
    await t.decide(x2.id, 'APPROVED');
    assert.deepEqual([st(x1), st(x2.id)], ['active', 'dev'], 'passed, but it waits for the other');
    assert.deepEqual(await seen(), ['p1', '甲 v1', '乙 v1']);
    await t.decide(y2.id, 'REJECTED');
    assert.deepEqual(await seen(), ['p1', '甲 v1', '乙 v1']);
    assert.match(FakeFeishu.text(fake.lastTo((s: any) => s.to.unionId === bob.unionId)!.card), /「乙」没有通过审核/);
    assert.equal((await draft()).waiting, false);

    // Fixed: only the app that changed is reviewed again.
    const y3 = await t.save('乙', 'print("乙 v3")');
    d = await draft();
    assert.deepEqual(d.review, ['乙']);
    assert.deepEqual((await t.post(bobC, `${p.api}/publish`, { version: d.version, apps: d.apps, submit: true })).body.submitted, ['乙']);
    await t.decide(y3.id, 'APPROVED');
    assert.deepEqual(await seen(), ['p2', '甲 v2', '乙 v3']);
    assert.deepEqual([st(x1), st(y1), st(x2.id), st(y3.id)], ['retired', 'retired', 'active', 'active']);
    assert.equal((await draft().catch(() => null)) ?? null, null);

    // A newer upload while waiting: what was approved is not published in its place.
    const x4 = await t.save('甲', 'print("甲 v4")');
    d = await draft();
    await t.post(bobC, `${p.api}/publish`, { version: d.version, apps: d.apps, submit: true });
    await t.publish('p5', { apps: ['甲', '乙'] });
    assert.equal((await draft()).waiting, false);
    await t.decide(x4.id, 'APPROVED');
    assert.deepEqual(await seen(), ['p2', '甲 v2', '乙 v3']);
    d = await draft();
    assert.deepEqual(d.review, []);
    assert.deepEqual((await t.post(bobC, `${p.api}/publish`, { version: d.version, apps: d.apps })).body.submitted, []);
    assert.deepEqual(await seen(), ['p5', '甲 v4', '乙 v3']);
    assert.equal(store.getPage(p.id)!.release, null);
  } finally { await env.close(); }
});

test('sharing a page that calls a self-use app: it is reviewed as it is, its schedules stay', async () => {
  const t = await ready();
  const { env, bob, store, bobC, carolC, st } = t;
  try {
    const a = await t.save('自用', 'print("自用")', {}, { options: { schedulable: true } });
    assert.equal(st(a.id), 'active');
    const s = await env.amber.bot.scheduler.create({ cmd: store.getCommand(a.id)!, chatId: GROUP, chatType: 'group', replyTo: null, inThread: false,
      creator: { unionId: bob.unionId, openId: bob.openId, chatId: GROUP, chatType: 'group', channel: 'web' }, args: {}, rule: { kind: 'daily', time: '09:00', tz: 'Asia/Shanghai' }, requestedBy: 'test', via: {} } as any);
    const p = await t.page(['自用']);
    assert.equal((await t.post(bobC, `${p.api}/access`, { version: listVersion(env, `${p.api}/access`), access: 'group' })).body.error, 'needs_review');
    assert.equal((await t.post(bobC, `${p.api}/access`, { version: listVersion(env, `${p.api}/access`), access: 'group', submit: true })).body.ok, true);
    assert.equal(st(a.id), 'active', 'bob keeps using it meanwhile');
    const copy = store.listAll().find(c => c.name === '自用' && c.status === 'pending')!;
    await t.decide(copy.id, 'APPROVED');
    const live = store.getCommand(copy.id)!;
    assert.deepEqual([live.status, live.selfApproved, store.getPage(p.id)!.access], ['active', false, 'group']);
    assert.equal((await t.post(carolC, `${p.api}/run`, { app: '自用' })).body.ok, true);
    assert.deepEqual([store.getSchedule(s.id)!.commandId, store.getSchedule(s.id)!.status], [copy.id, 'active']);
  } finally { await env.close(); }
});

test('app versions: the creator goes back to a version that was live; in use, only to a reviewed one', async () => {
  const t = await ready();
  const { env, store, bobC, carolC, st } = t;
  try {
    const v1 = await t.save('回', 'print("一")');          // self-use: never reviewed
    const v2 = await t.say('回', 'print("二")');
    const v3 = await t.say('回', 'print("三")');
    const p = await t.page(['回']);
    const list = async (id: string) => JSON.parse((await t.get(bobC, `/web/api/commands/${id}/versions?scope=${scope}`)).text);
    assert.deepEqual((await list(v3)).history.map((h: any) => [h.version, h.how, h.live, !!h.off]), [[3, 'review', true, false], [2, 'review', false, false], [1, 'self', false, false]]);
    const c = JSON.parse((await t.get(bobC, `/web/api/commands/${v3}/compare?from=2&to=3&scope=${scope}`)).text);
    assert.deepEqual(c.files.map((f: any) => [f.path, f.added, f.removed]), [['代码', 1, 1]]);
    assert.equal((await t.get(carolC, `/web/api/commands/${v3}/versions?scope=${scope}`)).status, 404);
    assert.equal((await t.post(carolC, `/web/api/commands/${v3}/rollback`, { scope, version: 2 })).status, 404);

    await t.post(bobC, `${p.api}/access`, { version: listVersion(env, `${p.api}/access`), access: 'group' });
    assert.equal((await list(v3)).history.find((h: any) => h.version === 1).review, true);
    assert.equal((await t.post(bobC, `/web/api/commands/${v3}/rollback`, { scope, version: 1 })).body.error, 'review_required');
    const r = (await t.post(bobC, `/web/api/commands/${v3}/rollback`, { scope, version: 2 })).body;
    assert.deepEqual([r.ok, r.commandId, st(v2), st(v3), st(v1.id)], [true, v2, 'active', 'retired', 'retired']);
    assert.match((await t.post(carolC, `${p.api}/run`, { app: '回' })).body.markdown, /二/);
    assert.deepEqual((await list(v2)).history.map((h: any) => [h.version, h.how, h.live]), [[2, 'rollback', true], [3, 'review', false], [1, 'self', false]]);
    // A new version after that replaces the one that is live now.
    const v4 = await t.say('回', 'print("四")');
    assert.deepEqual([st(v2), st(v4)], ['retired', 'active']);
    // One never reviewed goes to review first; everyone keeps the live one until it passes.
    const back = () => t.post(bobC, `/web/api/commands/${v4}/rollback`, { scope, version: 1, submit: true });
    let b = (await back()).body;
    assert.deepEqual([b.ok, b.submitted, b.commandId, st(v4)], [true, true, v4, 'active']);
    assert.equal((await list(v4)).devs[0].state, 'pending');
    assert.equal((await back()).body.error, 'has_dev');
    const copy = store.listAll().find(x => x.name === '回' && x.status === 'pending')!;
    assert.match((await t.post(carolC, `${p.api}/run`, { app: '回' })).body.markdown, /四/);
    await t.decide(copy.id, 'APPROVED');
    assert.deepEqual([st(copy.id), st(v4)], ['active', 'retired']);
    assert.match((await t.post(carolC, `${p.api}/run`, { app: '回' })).body.markdown, /一/);
    assert.equal(store.listActiveByChat(GROUP).filter(x => x.name === '回').length, 1);
  } finally { await env.close(); }
});

test('rollback: a version from before a service asked for `requires` does not go to review without it', async () => {
  const services: any = { stock: { audience: 'stock', tcpPort: 1 } };
  const t = await ready({ services, selfUse: { services: ['stock'] } });
  const { store, st, bobC } = t;
  try {
    const v1 = await t.save('旧', 'print("一")', { services: { stock: { calls: 1 } } });
    assert.equal(st(v1.id), 'active');
    const v2 = await t.say('旧', 'print("二")');
    const p = await t.page(['旧']);
    await t.post(bobC, `${p.api}/access`, { version: listVersion(t.env, `${p.api}/access`), access: 'group' });
    services.stock.requires = '用到的表';
    const r = (await t.post(bobC, `/web/api/commands/${v2}/rollback`, { scope, version: 1, submit: true })).body;
    assert.equal(r.error, 'requires_missing', JSON.stringify(r));
    assert.equal(st(v2), 'active');
    assert.equal(store.listAll().filter(c => c.name === '旧' && (c.status === 'pending' || c.status === 'dev')).length, 0);
  } finally { await t.env.close(); }
});
