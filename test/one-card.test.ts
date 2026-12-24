// A new app and a page that calls it, submitted together: one card (the app's claim card) settles both.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { button, script, GROUP } from './env.ts';
import { setup } from './page-env.ts';

async function ready() {
  const s = await setup({ selfUse: { services: [] } });
  const { env, fake, bob } = s, store = env.amber.store;
  const draft = async (name: string, extra: object = {}, claimer: string | null = bob.email) => {
    const r = await env.submit({ chatId: GROUP, chatType: 'group', name, params: [], script: script(`print("${name} out")`, extra as any), ...(claimer ? { claimer } : {}) });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r;
  };
  const card = (r: any) => fake.cardOf(r.claimMessageId), text = (r: any) => JSON.stringify(card(r));
  const tryIt = async (r: any, who = bob) => { await env.click(who, r.claimMessageId, { a: 'claim_try', c: r.id }); await env.waitFor(() => store.getMeta(r.id).trialBy === who.unionId && button(card(r), 'claim_submit')); await new Promise(f => setTimeout(f, 20)); };
  const press = async (r: any, a: string, who = bob) => JSON.stringify(await env.click(who, r.claimMessageId, button(card(r), a)!));
  const page = () => store.pageByName(GROUP, 'report');
  const decide = async (id: string, how: 'APPROVED' | 'REJECTED') => {
    const inst = store.getReview(id).instance!;
    fake.decide(inst, Object.fromEntries(fake.approvals.get(inst)!.tasks.map((t: any) => [t.open_id, how])));
    await env.amber.bot.onApprovalEvent(inst);
  };
  return { ...s, store, draft, card, text, tryIt, press, page, decide };
}

test('one card: claiming the app publishes the page that came with it', async () => {
  const t = await ready();
  const { env, fake, store } = t;
  try {
    const a = await t.draft('查数'), before = fake.sent.length;
    const r = await t.publish('hello', { title: '看板', apps: ['查数'] });
    assert.match(r.message, /认领卡，没有另外发卡片/);
    assert.equal(fake.sent.length, before, 'no card of its own');
    assert.match(t.text(a), /同时发布页面.*看板.*英文名 report/s);
    assert.equal(t.page()!.status, 'pending');
    await t.tryIt(a);
    assert.match(t.text(a), /同时发布页面/, 'still there after the trial');
    const done = await t.press(a, 'claim_self');
    assert.match(done, /已生效（仅自己用）.*页面「看板」已发布.*打开页面/s);
    assert.equal(t.page()!.status, 'active');
    const open = await t.open(await t.login(t.bob), `/p/${t.page()!.id}/`);
    assert.equal(open.html, 'hello');
    // Its app is live: the next version of the page needs no card.
    assert.equal((await t.publish('again', { title: '看板', apps: ['查数'] })).status, 'updated');
    assert.equal(store.getCommand(a.id)!.status, 'active');
  } finally { await env.close(); }
});

test('one card: the page may come first, and an app kept as 开发版 brings it along too', async () => {
  const t = await ready();
  const { env, fake } = t;
  try {
    await t.publish('p', { apps: ['联网'] });
    const own = fake.sent.at(-1)!.id;
    assert.ok(button(fake.cardOf(own), 'pg_ok'));
    const v = String(t.page()!.pending!.version);
    const a = await t.draft('联网', { network: true });
    assert.match(JSON.stringify(fake.cardOf(own)), /已合并/);
    assert.match(JSON.stringify(await env.click(t.bob, own, { a: 'pg_ok', p: t.page()!.id, v })), /认领卡上操作/);
    await t.tryIt(a);
    assert.match(await t.press(a, 'claim_self'), /已存为开发版.*页面「report」已发布/s);
    assert.equal(t.page()!.status, 'active');
  } finally { await env.close(); }
});

test('one card: sent to review, the page follows the approval; turned down, it is dropped', async () => {
  const t = await ready();
  const { env, fake } = t;
  try {
    const a = await t.draft('查数');
    await t.publish('p', { apps: ['查数'] });
    await t.tryIt(a);
    assert.match(await t.press(a, 'claim_submit'), /审核中.*「查数」通过审核后自动发布/s);
    assert.equal(t.page()!.status, 'pending');
    await t.decide(a.id, 'APPROVED');
    assert.equal(t.page()!.status, 'active');
    assert.ok(fake.sent.some((m: any) => /页面「report」已发布/.test(JSON.stringify(m.card))));

    const b = await t.draft('另一个');
    await t.publish('q', { apps: ['查数', '另一个'] });
    assert.match(t.text(b), /同时更新页面.*页面还会调用：「查数」/s);
    await t.tryIt(b);
    await t.press(b, 'claim_submit');
    await t.decide(b.id, 'REJECTED');
    assert.deepEqual([t.page()!.status, t.page()!.pending, t.page()!.apps.map(x => x.name)], ['active', null, ['查数']]);
    assert.ok(fake.sent.some((m: any) => /页面「report」没有发布/.test(JSON.stringify(m.card))));
  } finally { await env.close(); }
});

test('one card: two new apps — the page waits for both; dropping one drops it', async () => {
  const t = await ready();
  const { env } = t;
  try {
    let [a, b] = [await t.draft('甲'), await t.draft('乙')];
    await t.publish('p', { apps: ['甲', '乙'] });
    assert.match(t.text(a), /还要等「乙」也认领/);
    await t.tryIt(a); await t.tryIt(b);
    assert.match(await t.press(a, 'claim_self'), /「乙」认领后自动发布/);
    assert.equal(t.page()!.status, 'pending');
    assert.match(await t.press(b, 'claim_self'), /已发布/);
    assert.equal(t.page()!.status, 'active');

    [a, b] = [await t.draft('丙'), await t.draft('丁')];
    await t.publish('p', { apps: ['丙', '丁'] }, 'second');
    assert.match(t.text(b), /second/);
    assert.match(await t.press(a, 'claim_drop'), /页面「second」没有发布/);
    assert.equal(t.store.pageByName(GROUP, 'second'), undefined);
    assert.doesNotMatch(t.text(b), /second/);
  } finally { await env.close(); }
});

test('one card: the click covers only the upload the card showed, and only its owner’s', async () => {
  const t = await ready();
  const { env, carol, bob } = t;
  try {
    const a = await t.draft('查数');
    await t.tryIt(a);
    const old = button(t.card(a), 'claim_self')!;
    await t.publish('p', { apps: ['查数'] });
    assert.match(t.text(a), /查数 out.*同时|同时.*查数 out/s, 'the trial result stays on the refreshed card');
    const again = JSON.stringify(await env.click(bob, a.claimMessageId, old));
    assert.match(again, /待认领.*同时发布页面/s);
    assert.equal(t.store.getCommand(a.id)!.status, 'draft');
    // Someone else in the group claims the app: the page is not theirs to publish.
    await t.tryIt(a, carol);
    assert.match(await t.press(a, 'claim_self', carol), /不是由页面的创建人认领/);
    assert.equal(t.page(), undefined);

    // A draft that says nobody's name keeps the two cards.
    await t.draft('无名', {}, null);
    const b = env.fake.sent.length;
    await t.publish('p', { apps: ['无名'] }, 'third');
    assert.equal(env.fake.sent.length, b + 1);
  } finally { await env.close(); }
});
