// The pages that use an app: listed on the app, and in the way of taking it offline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activate, script, GROUP, button, listVersion } from './env.ts';
import { FakeFeishu } from './fake-feishu.ts';
import { setup } from './page-env.ts';

const scope = 'group:' + GROUP;

test('an app that pages use cannot go offline before them; not even for an admin', async () => {
  const s = await setup(), { env, fake, bob, carol, post } = s, store = env.amber.store;
  try {
    const add = (name: string) => activate(env, { chatId: GROUP, chatType: 'group', name, params: [], script: script('print(1)'), options: {} }, bob);
    const id = await add('取数'), other = await add('没人用');
    await s.publish('<p>x</p>', { title: '经营看板', apps: ['取数'] }); await s.confirm();
    const page = store.listPages()[0].id, B = await s.login(bob), C = await s.login(carol), A = await s.login(env.alice);
    const pages = async (cookie: string, cmd = id, sc = scope) => JSON.parse((await s.get(cookie, `/web/api/commands/${cmd}/pages?scope=${encodeURIComponent(sc)}`)).text).pages;
    const retire = (cookie: string, cmd = id) => post(cookie, `/web/api/commands/${cmd}/retire`, { scope, confirm: true }).then(r => r.body);
    assert.deepEqual(await pages(B), [{ id: page, title: '经营看板', url: `/p/${page}/`, owner: null }]);
    assert.deepEqual(await pages(B, other), []);
    assert.deepEqual(await pages(A), [{ id: page, title: '经营看板', url: null, owner: bob.name }], 'an admin sees it, and still may not open it');

    // Someone who can use the app learns only of the pages they may open.
    store.setGlobal(id, true);
    assert.deepEqual(await pages(C, id, 'global'), []);
    await post(B, `/web/api/pages/${page}/access`, { version: listVersion(env, `/web/api/pages/${page}/access`), access: 'group' });
    assert.deepEqual((await pages(C, id, 'global')).map((p: any) => p.id), [page]);
    store.setGlobal(id, false);

    let r = await retire(B);
    assert.equal(r.error, 'in_use'); assert.match(r.message, /经营看板/);
    assert.equal((await retire(A)).error, 'in_use', 'nor for an admin');
    assert.equal(store.getCommand(id)!.status, 'active');
    await env.say(bob, GROUP, '下线 取数');
    const said = FakeFeishu.text(fake.sent.at(-1)!.card);
    assert.match(said, /有 1 个页面还在使用它/); assert.doesNotMatch(said, /经营看板/); assert.equal(button(fake.sent.at(-1)!.card, 'retire_ok'), undefined);
    const byAgent = (await env.api('POST', '/v1/commands/retire', { chatId: GROUP, chatType: 'group', user: bob.email, label: 'TestBot', command: '取数' })).body;
    assert.match(JSON.stringify(byAgent), /in_use/);

    await post(B, `/web/api/pages/${page}/delete`, {});
    assert.deepEqual(await pages(B), []);
    assert.equal((await retire(B)).ok, true);
    // Pointing the page at another app frees it too.
    const again = await add('取数2');
    await s.publish('<p>y</p>', { apps: ['取数2'] }, 'two'); await s.confirm();
    assert.equal((await retire(A, again)).error, 'in_use');
    await s.publish('<p>y</p>', { apps: ['没人用'] }, 'two'); await s.confirm();
    assert.equal((await retire(A, again)).ok, true);
  } finally { await env.close(); }
});
