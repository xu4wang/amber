// A page handed to someone else: who manages it, what goes on working, and what does not come with it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activate, script, button, GROUP } from './env.ts';
import { FakeFeishu } from './fake-feishu.ts';
import { setup } from './page-env.ts';

const b64 = (s: string) => Buffer.from(s).toString('base64');

test('page transfer: the page goes, its apps and their owner stay', async () => {
  const { env, bob, carol, login, post, publish, confirm, open, get } = await setup();
  try {
    const { store } = env.amber, { pages } = env.amber.bot;
    const app = await activate(env, { chatId: GROUP, chatType: 'group', name: '甲', params: [], script: script('print("hi")') } as any, bob);
    const { pageId: id } = await publish('<p>v1</p>', { apps: ['甲'] }); await confirm();
    const bobC = await login(bob), carolC = await login(carol), path = `/web/api/pages/${id}/transfer`;
    assert.equal((await post(carolC, path, { email: carol.email })).status >= 400, true, 'not hers to give');
    assert.match(JSON.stringify((await post(bobC, path, { email: 'nobody@x.com' })).body), /没有找到/);
    assert.match(JSON.stringify((await post(bobC, path, { email: bob.email })).body), /已经是/);
    assert.equal((await post(bobC, path, { email: carol.email })).body.ok, true);
    const p = store.getPage(id)!;
    assert.deepEqual([p.ownerUnionId, p.access, p.apps[0].owner], [carol.unionId, 'owner', bob.unionId]);
    assert.match(FakeFeishu.text(env.fake.sent.filter(s => s.to.unionId === carol.unionId).at(-1)!.card), /已转交/);
    assert.match((await open(carolC, `/p/${id}/`)).html, /v1/);
    assert.match((await get(bobC, `/p/${id}/`)).text, /打不开这个页面/);
    assert.equal((await post(bobC, path, { email: bob.email })).status >= 400, true, 'no longer his');
    assert.equal((await pages.run(id, carol, '甲', {}, false)).ok, true);
    assert.equal(store.getCommand(app)!.ownerUnionId, bob.unionId);
    assert.equal(pages.usesApp(store.getCommand(app)!), true, 'someone else uses it now: an update needs review');
    // Her agent changes what it calls: the app it came with stays available, and hers to publish.
    await activate(env, { chatId: GROUP, chatType: 'group', name: '乙', params: [], script: script('print("yo")') } as any, carol);
    const r = await env.api('POST', '/v1/pages', { chatId: GROUP, chatType: 'group', user: carol.email, label: 'TestBot', name: 'report', files: [{ path: 'index.html', data: b64('<p>v2</p>') }, { path: 'amber.json', data: b64(JSON.stringify({ apps: ['甲', '乙'] })) }] });
    assert.equal(r.body.pageId, id);
    const c = env.fake.sent.at(-1)!; await env.click(carol, c.id, button(c.card, 'pg_ok')!);
    assert.deepEqual(store.getPage(id)!.apps.map(a => [a.name, a.owner]), [['甲', bob.unionId], ['乙', undefined]]);
    // The app goes to a third person: it is not what the page was handed over with any more.
    store.setMeta(app, { ownerUnionId: 'on_x' } as any);
    await assert.rejects(pages.run(id, carol, '甲', {}, false), /不属于/);
    // Bob, an admin of nothing, cannot; an admin can, whoever's page it is.
    assert.equal((await post(await login(env.alice), path, { email: bob.email })).body.ok, true);
    assert.equal(store.getPage(id)!.ownerUnionId, bob.unionId);
  } finally { await env.close(); }
});

test('page transfer: not with unreviewed apps, not with the former owner\'s secrets, and out of a private chat', async () => {
  const { env, bob, carol } = await setup();
  try {
    const { store } = env.amber, { pages } = env.amber.bot;
    const app = await activate(env, { chatId: GROUP, chatType: 'group', name: '甲', params: [], script: script('print("hi")') } as any, bob);
    const mk = (id: string, name: string, over: object = {}) => {
      store.insertPage({ id, name, chatId: GROUP, chatType: 'group', ownerUnionId: bob.unionId, ownerOpenId: bob.openId, pending: null });
      store.updatePage(id, { status: 'active', version: 1, apps: [{ name: '甲', commandId: app, chatId: GROUP, line: '甲', global: false }], ...over });
    };
    mk('aaaaaaa1', 'one');
    store.setSelfApproved(app, true);
    await assert.rejects(pages.transfer('aaaaaaa1', bob.unionId, false, carol.unionId, carol.openId), /还没有审核/);
    store.setSelfApproved(app, false);
    await pages.transfer('aaaaaaa1', bob.unionId, false, carol.unionId, carol.openId);
    const get = store.getCommand.bind(store), by = store.activeByName.bind(store);
    const secret = (c: any) => c && { ...c, script: { ...c.script, secrets: ['TOKEN'] } };
    store.activeByName = ((a: string, b: string) => secret(by(a, b))) as any;
    await assert.rejects(pages.run('aaaaaaa1', carol, '甲', {}, false), /密钥/);
    store.activeByName = by; store.getCommand = get;
    // From a private chat: her agent finds it by name in hers, once.
    store.insertPage({ id: 'aaaaaaa2', name: 'mine', chatId: 'oc_0dmbob', chatType: 'p2p', ownerUnionId: bob.unionId, ownerOpenId: null, pending: null });
    store.updatePage('aaaaaaa2', { status: 'active', version: 1 });
    await pages.transfer('aaaaaaa2', bob.unionId, false, carol.unionId, carol.openId);
    assert.equal(store.getPage('aaaaaaa2')!.adopt, true);
    const r = await env.api('POST', '/v1/pages', { chatId: 'oc_0dmcarol', chatType: 'p2p', user: carol.email, label: 'TestBot', name: 'mine', files: [{ path: 'index.html', data: b64('<p>x</p>') }] });
    assert.equal(r.body.pageId, 'aaaaaaa2');
    assert.deepEqual([store.getPage('aaaaaaa2')!.chatId, store.getPage('aaaaaaa2')!.adopt], ['oc_0dmcarol', false]);
  } finally { await env.close(); }
});
