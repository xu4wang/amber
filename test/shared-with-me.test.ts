// 分享给我的: a page shared by name out of its owner's private chat is listed for those people, and for nobody else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, urlButton, button, listVersion } from './env.ts';

const file = (path: string, s: string) => ({ path, data: Buffer.from(s).toString('base64') });

test('分享给我的: pages shared from a private chat are listed for the people they are shared with', async () => {
  const env = await makeEnv();
  const { fake, alice, bob, carol } = env;   // alice: admin; bob: owns the page
  const web = `http://127.0.0.1:${env.webPort}`;
  const login = async (u: any) => { await env.dm(u, '登录'); return (await fetch(urlButton(fake.sent.at(-1)!.card)!, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]; };
  const post = (cookie: string, path: string, body: unknown) => fetch(web + path, { method: 'POST', headers: { cookie, origin: web, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(x => x.json() as any);
  const see = async (cookie: string) => (await (await fetch(`${web}/web/api/overview`, { headers: { cookie } })).json()) as any;
  try {
    const r = await env.api('POST', '/v1/pages', { chatId: 'oc_dmbob', chatType: 'p2p', user: bob.email, label: 'TestBot', name: 'mine', files: [file('index.html', '<h1>x</h1>'), file('amber.json', '{}')] });
    assert.equal(r.body.status, 'awaiting', JSON.stringify(r.body));
    const c = fake.sent.at(-1)!;
    await env.click(bob, c.id, button(c.card, 'pg_ok')!);
    const id = env.amber.store.pageByName('oc_dmbob', 'mine')!.id;
    const aliceC = await login(alice), bobC = await login(bob), carolC = await login(carol);
    const share = async (access: string, members: string[]) => assert.equal((await post(bobC, `/web/api/pages/${id}/access`, { version: listVersion(env, `/web/api/pages/${id}/access`), access, members })).ok, true);
    assert.equal((await post(bobC, `/web/api/pages/${id}/folder`, { folder: '私人目录' })).ok, true);
    assert.deepEqual((await see(carolC)).shared, [], 'not shared yet');

    await share('people', [carol.unionId]);
    const seen = (await see(carolC)).shared;
    assert.deepEqual(seen.map((p: any) => p.id), [id]);
    assert.equal(seen[0].folder, '', 'the owner\'s own folders stay private');
    assert.deepEqual([seen[0].mine, seen[0].canGrant, seen[0].canDelete, seen[0].members], [false, false, false, undefined]);
    assert.deepEqual((await see(bobC)).shared, [], 'the owner has it in 我的私聊');
    assert.equal((await see(bobC)).p2p.pages[0].folder, '私人目录');
    assert.deepEqual((await see(aliceC)).shared, [], 'an admin it is not shared with');

    // In 报表中心 it is listed there, not twice.
    await post(aliceC, '/web/api/folders', { chatId: 'center', op: 'add', path: '客资' });
    assert.equal((await post(aliceC, `/web/api/pages/${id}/center`, { folder: '客资' })).ok, true);
    assert.deepEqual((await see(carolC)).shared, []);
    assert.equal((await see(carolC)).center.pages[0].id, id);
    assert.equal((await post(aliceC, `/web/api/pages/${id}/center`, { folder: '' })).ok, true);
    assert.equal((await see(carolC)).shared.length, 1);

    await share('owner', []);
    assert.deepEqual((await see(carolC)).shared, [], 'taken off the list: gone');
  } finally { await env.close?.(); }
});

test('我的群聊: groups are listed by name, as pages are', async () => {
  const env = await makeEnv();
  const { fake, bob } = env;
  const web = `http://127.0.0.1:${env.webPort}`;
  try {
    for (const [chatId, name] of [['oc_g1', 'KMate'], ['oc_g2', '风控10群'], ['oc_g3', '风控2群'], ['oc_g4', '1号群']] as const) {
      fake.chats.set(chatId, { mode: 'group', name, members: new Set(['BOT', bob.unionId]) });
      await env.api('POST', '/v1/pages', { chatId, chatType: 'group', user: bob.email, label: 'TestBot', name: 'p-' + chatId.slice(3), files: [file('index.html', '<h1>x</h1>'), file('amber.json', '{}')] });
      const c = fake.sent.at(-1)!;
      await env.click(bob, c.id, button(c.card, 'pg_ok')!);
    }
    await env.dm(bob, '登录');
    const cookie = (await fetch(urlButton(fake.sent.at(-1)!.card)!, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    const o = await (await fetch(`${web}/web/api/overview`, { headers: { cookie } })).json() as any;
    assert.deepEqual(o.groups.map((g: any) => g.name), ['1号群', '风控2群', '风控10群', 'KMate']);
  } finally { await env.close?.(); }
});

test('分享给我的: pages of groups too; a group one is not in is not listed for them', async () => {
  const env = await makeEnv();
  const { fake, bob, carol } = env;   // bob owns the pages; carol is in one of the two groups
  const web = `http://127.0.0.1:${env.webPort}`;
  const login = async (u: any) => { await env.dm(u, '登录'); return (await fetch(urlButton(fake.sent.at(-1)!.card)!, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]; };
  const see = async (cookie: string) => (await (await fetch(`${web}/web/api/overview`, { headers: { cookie } })).json()) as any;
  try {
    const ids: string[] = [];
    for (const [chatId, members] of [['oc_in', ['BOT', bob.unionId, carol.unionId]], ['oc_out', ['BOT', bob.unionId]]] as const) {
      fake.chats.set(chatId, { mode: 'group', name: chatId, members: new Set(members) });
      await env.api('POST', '/v1/pages', { chatId, chatType: 'group', user: bob.email, label: 'TestBot', name: 'p-' + chatId.slice(3), files: [file('index.html', '<h1>x</h1>'), file('amber.json', '{}')] });
      const c = fake.sent.at(-1)!;
      await env.click(bob, c.id, button(c.card, 'pg_ok')!);
      ids.push(env.amber.store.pageByName(chatId, 'p-' + chatId.slice(3))!.id);
    }
    const carolC = await login(carol);
    assert.deepEqual((await see(carolC)).shared, []);
    for (const id of ids) env.amber.store.updatePage(id, { access: 'people', members: [carol.unionId] });
    let o = await see(carolC);
    assert.deepEqual(o.shared.map((p: any) => p.id).sort(), [...ids].sort());
    assert.deepEqual(o.groups.map((g: any) => [g.chatId, g.pages.map((p: any) => p.id)]), [['oc_in', [ids[0]]]]);
    // 'members' also takes being in the group: what she could not open is not listed.
    env.amber.store.updatePage(ids[1], { access: 'members', members: [carol.unionId] });
    o = await see(carolC);
    assert.deepEqual(o.shared.map((p: any) => p.id), [ids[0]]);
  } finally { await env.close?.(); }
});
