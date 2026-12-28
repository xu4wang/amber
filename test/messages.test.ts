// The message box: people taken off a page find out on the website; everyone sees and marks only their own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './page-env.ts';

test('messages: people taken off a page are told, once, and only when they lost it', async () => {
  const x = await setup();
  const { env, bob, carol, login, post, get } = x, { store, bot } = env.amber;
  try {
    await x.publish('<h1>x</h1>', { title: '商户订单', apps: [] }); await x.confirm();
    const id = store.listPages()[0].id, by = { unionId: bob.unionId }, alice = env.alice;
    const boss = await login(bob), her = await login(carol), his = await login(alice);
    const inbox = async (c: string) => JSON.parse((await get(c, '/web/api/messages')).text);
    const save = (access: string, members: string[]) => post(boss, `/web/api/pages/${id}/access`, { access, members, version: bot.pages.accessVersion(store.getPage(id)!) }).then(r => r.body);
    store.updatePage(id, { access: 'people', members: [alice.unionId, carol.unionId] });
    assert.deepEqual((await inbox(her)).messages, []);
    assert.deepEqual((await save('people', [alice.unionId])).told, [carol.unionId]);
    const m = await inbox(her);
    assert.equal(m.unread, 1); assert.equal(m.messages.length, 1);
    assert.deepEqual([m.messages[0].title, m.messages[0].read, m.messages[0].url, m.messages[0].gone], ['商户订单', false, null, false]);
    assert.ok(m.messages[0].by);
    assert.equal((await inbox(his)).unread, 0, 'he is still on it');
    assert.equal((await inbox(boss)).unread, 0);
    // The same list again tells nobody.
    assert.deepEqual((await save('people', [alice.unionId])).told, []);
    // Off the list but in the group it is opened to: still hers to open. Then the group as a whole loses it: nobody is told one by one.
    store.updatePage(id, { access: 'people', members: [carol.unionId] });
    assert.deepEqual((await save('group', [])).told, []);
    assert.equal(typeof (await inbox(her)).messages[0].url, 'string', 'the earlier message leads to it now');
    assert.deepEqual((await save('owner', [])).told, []);
    assert.equal((await inbox(her)).messages.length, 1);
    // Whether she is in the group cannot be told: nothing is claimed.
    store.updatePage(id, { access: 'people', members: [carol.unionId] });
    const deps = (bot.pages as any).deps, isMember = deps.isMember;
    deps.isMember = async () => undefined;
    assert.deepEqual((await save('group', [])).told, []);
    deps.isMember = isMember;
    // Refused changes tell nobody.
    store.updatePage(id, { access: 'people', members: [carol.unionId] });
    await assert.rejects(bot.pages.setAccess(id, { unionId: alice.unionId }, 'owner', []));
    assert.equal((await inbox(her)).messages.length, 1);
    await bot.pages.setAccess(id, by, 'owner', []);
    bot.pages.remove(id, bob.unionId, false);
    const gone = await inbox(her);
    assert.deepEqual([gone.messages.length, gone.messages[0].gone, gone.messages[0].url], [2, true, null]);
  } finally { await env.close(); }
});

test('messages: read one by one or all up to the last seen, never someone else\'s', async () => {
  const x = await setup();
  const { env, carol, login, post, get } = x, { store } = env.amber;
  try {
    const add = (u: string, title: string) => store.addMessage({ unionId: u, kind: 'page_removed', pageId: 'aaaaaaa1', title, actor: 'on_bob' });
    for (const t of ['a', 'b', 'c']) add(carol.unionId, t);
    add(env.alice.unionId, 'd');
    const her = await login(carol), ids = store.listMessages(carol.unionId).map(m => m.id), other = store.listMessages(env.alice.unionId)[0].id;
    const read = (body: object) => post(her, '/web/api/messages/read', body);
    assert.equal((await read({ id: ids[1] })).body.unread, 2);
    assert.equal((await read({ id: other })).body.unread, 2);
    add(carol.unionId, 'late');
    assert.equal((await read({ id: ids[0], upTo: true })).body.unread, 1, 'what came since stays unread');
    assert.equal((await read({ id: other, upTo: true })).body.unread, 1);
    assert.equal(store.unreadMessages(env.alice.unionId), 1);
    for (const bad of [{}, { id: 'x' }, { id: 0 }, { id: 1.5 }]) assert.equal((await read(bad)).body.ok, false);
    assert.equal((await get('', '/web/api/messages')).status, 401);
    assert.equal((await fetch(`${x.web}/web/api/messages/read`, { method: 'POST', headers: { cookie: her, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{"id":1}' })).status, 403);
  } finally { await env.close(); }
});
