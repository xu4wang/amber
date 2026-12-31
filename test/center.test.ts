// 报表中心: folders admins keep outside any group, and pages shared with chosen people anywhere in the company.
// A page is listed there while it is filed under one of those folders; who may open it is still its own setting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, urlButton, button, GROUP, listVersion } from './env.ts';

const file = (path: string, s: string) => ({ path, data: Buffer.from(s).toString('base64') });

test('报表中心: admins keep its folders, creators file pages there, chosen people outside the group open them', async () => {
  const env = await makeEnv();
  const { fake, alice, bob, carol } = env;   // alice: admin; bob: owns the page, in the group; carol: not in the group
  const web = `http://127.0.0.1:${env.webPort}`;
  const login = async (u: any) => { await env.dm(u, '登录'); return (await fetch(urlButton(fake.sent.at(-1)!.card)!, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]; };
  const post = (cookie: string, path: string, body: unknown) => fetch(web + path, { method: 'POST', headers: { cookie, origin: web, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async x => ({ status: x.status, body: await x.json() }));
  const center = async (cookie: string) => (await (await fetch(`${web}/web/api/overview`, { headers: { cookie } })).json()).center;
  const opens = async (cookie: string, id: string) => (await fetch(`${web}/p/${id}/`, { headers: { cookie } })).text().then(t => !t.includes('打不开这个页面'));
  const publish = async (chatId: string, chatType: string, name: string) => {
    const r = await env.api('POST', '/v1/pages', { chatId, chatType, user: bob.email, label: 'TestBot', name, files: [file('index.html', '<h1>x</h1>'), file('amber.json', '{}')] });
    assert.equal(r.body.status, 'awaiting', JSON.stringify(r.body));
    const c = fake.sent.at(-1)!;
    await env.click(bob, c.id, button(c.card, 'pg_ok')!);
    return env.amber.store.pageByName(chatId, name)!.id;
  };
  try {
    const id = await publish(GROUP, 'group', 'settle');
    const aliceC = await login(alice), bobC = await login(bob), carolC = await login(carol);
    assert.deepEqual(await center(carolC), { pages: [], dirs: [] });

    // Only folders an admin made; only admins move pages there.
    assert.equal((await post(aliceC, `/web/api/pages/${id}/center`, { folder: '财务报表' })).body.error, 'bad_folder');
    assert.equal((await post(bobC, '/web/api/folders', { chatId: 'center', op: 'add', path: '财务报表' })).status, 403, 'only admins make its folders');
    assert.equal((await post(aliceC, '/web/api/folders', { chatId: 'center', op: 'add', path: '财务报表' })).body.ok, true);
    assert.equal((await post(carolC, `/web/api/pages/${id}/center`, { folder: '财务报表' })).status, 403);
    assert.equal((await post(bobC, `/web/api/pages/${id}/center`, { folder: '财务报表' })).status, 403, 'only admins move pages into 报表中心');
    await post(bobC, `/web/api/pages/${id}/folder`, { folder: '财务/上账' });
    assert.equal((await post(aliceC, `/web/api/pages/${id}/center`, { folder: '财务报表' })).body.folder, '财务报表');
    assert.equal((await center(bobC)).pages[0].folder, '财务报表');
    const inGroup = async (cookie: string) => (await (await fetch(`${web}/web/api/overview`, { headers: { cookie } })).json()).groups.find((g: any) => g.chatId === GROUP)?.pages.some((p: any) => p.id === id) === true;
    assert.equal(await inGroup(bobC), false, 'moved: no longer listed in the group');
    assert.equal(env.amber.store.folderOf(GROUP, `page:${id}`), '');
    assert.deepEqual((await center(carolC)).pages, [], 'listed only for people who may open it');
    assert.equal(await opens(carolC, id), false);

    // Shared with carol by email: she is not in the group and still opens it, from 报表中心.
    const found = await post(bobC, '/web/api/users', { email: carol.email });
    assert.deepEqual(found.body.users, [{ unionId: carol.unionId, name: 'carol', email: carol.email }]);
    assert.equal((await post(bobC, '/web/api/users', { email: 'nobody@example.com' })).body.error, 'not_found');
    // In 报表中心 only admins set who may open it, move it or delete it; the owner sees those greyed out.
    const mineView = (await center(bobC)).pages[0];
    assert.deepEqual([mineView.canGrant, mineView.canDelete, mineView.inCenter], [false, false, true]);
    assert.equal((await post(bobC, `/web/api/pages/${id}/access`, { version: listVersion(env, `/web/api/pages/${id}/access`), access: 'people', members: [carol.unionId] })).status, 403);
    assert.equal((await post(bobC, `/web/api/pages/${id}/folder`, { folder: '运营' })).status, 403);
    assert.equal((await post(bobC, `/web/api/pages/${id}/delete`, {})).status, 403);
    assert.equal((await post(aliceC, `/web/api/pages/${id}/access`, { version: listVersion(env, `/web/api/pages/${id}/access`), access: 'people', members: [] })).body.ok, false, 'needs someone');
    assert.equal((await post(aliceC, `/web/api/pages/${id}/access`, { version: listVersion(env, `/web/api/pages/${id}/access`), access: 'people', members: [carol.unionId] })).body.ok, true);
    assert.equal((await center(carolC)).pages[0].id, id);
    assert.equal((await center(carolC)).pages[0].access, undefined, 'who else may open it: the owner\'s to see');
    assert.equal(await opens(carolC, id), true);
    // The group option still needs the group; chosen members of the group still need to be in it.
    await post(aliceC, `/web/api/pages/${id}/access`, { version: listVersion(env, `/web/api/pages/${id}/access`), access: 'members', members: [carol.unionId] });
    assert.equal(await opens(carolC, id), false);
    await post(aliceC, `/web/api/pages/${id}/access`, { version: listVersion(env, `/web/api/pages/${id}/access`), access: 'people', members: [carol.unionId] });

    // A top-level folder with reports in it cannot be removed (they would drop out of 报表中心).
    assert.equal((await post(aliceC, '/web/api/folders', { chatId: 'center', op: 'delete', path: '财务报表' })).body.error, 'bad_folder');
    assert.equal((await post(aliceC, '/web/api/folders', { chatId: 'center', op: 'add', path: '财务报表/月报' })).body.ok, true);
    assert.equal((await post(aliceC, '/web/api/folders', { chatId: 'center', op: 'rename', path: '财务报表', name: '财务' })).body.ok, true);
    assert.equal((await center(carolC)).pages[0].folder, '财务', 'renaming moves the reports along');
    assert.deepEqual((await center(aliceC)).dirs, ['财务', '财务/月报']);
    assert.equal((await post(aliceC, `/web/api/pages/${id}/folder`, { folder: '运营' })).body.folder, '运营');
    assert.equal((await post(bobC, `/web/api/pages/${id}/access`, { version: listVersion(env, `/web/api/pages/${id}/access`), access: 'people', members: [carol.unionId] })).body.ok, true, 'back in the group: the owner grants again');
    assert.deepEqual((await center(carolC)).pages, [], 'moved back to a folder of its group');
    assert.equal(await inGroup(bobC), true);
    assert.equal(await opens(carolC, id), true, 'taking it out of 报表中心 changes nothing about who may open it');
    assert.equal((await post(aliceC, '/web/api/folders', { chatId: 'center', op: 'delete', path: '财务' })).body.ok, true);

    // A group folder moved to 报表中心: its pages are listed there in the same structure; the group keeps its folders.
    await post(bobC, `/web/api/pages/${id}/folder`, { folder: '财务/上账' });
    assert.equal((await post(aliceC, '/web/api/folders', { chatId: GROUP, op: 'add', path: '财务/空目录' })).body.ok, true);
    const mv = await post(aliceC, '/web/api/folders', { chatId: GROUP, op: 'move', path: '财务', toChat: 'center', to: '' });
    assert.deepEqual([mv.body.toChat, mv.body.moved], ['center', 1]);
    assert.equal((await center(carolC)).pages[0].folder, '财务/上账');
    assert.deepEqual((await center(aliceC)).dirs, ['月报', '财务', '财务/上账', '财务/空目录']);
    assert.equal(await inGroup(bobC), false, 'moved out of the group');
    assert.deepEqual(env.amber.store.dirsOf(GROUP), [], 'its made folders went along');
    // The owner's agent still updates its content, but a folder it passes does not take it out of 报表中心.
    assert.equal((await env.api('POST', '/v1/pages', { chatId: GROUP, chatType: 'group', user: bob.email, label: 'TestBot', name: 'settle', files: [file('index.html', '<h1>y</h1>'), file('amber.json', '{}')], folder: '财务' })).body.status, 'dev_saved', 'people use it: the owner publishes it from the website');
    assert.equal(await inGroup(bobC), false);
    assert.equal((await post(aliceC, `/web/api/pages/${id}/folder`, { folder: '财务' })).body.ok, true);
    assert.equal(await inGroup(bobC), true);
    assert.deepEqual((await center(carolC)).pages, []);
    for (const d of ['财务/上账', '财务/空目录', '财务']) await post(aliceC, '/web/api/folders', { chatId: 'center', op: 'delete', path: d });

    // A private-chat page can be shared with chosen people too (only that, not "the group").
    const mine = await publish("oc_dmbob", "p2p", "mine");
    assert.equal((await post(bobC, `/web/api/pages/${mine}/access`, { version: listVersion(env, `/web/api/pages/${mine}/access`), access: 'group' })).body.ok, false);
    assert.equal((await post(bobC, `/web/api/pages/${mine}/access`, { version: listVersion(env, `/web/api/pages/${mine}/access`), access: 'people', members: [carol.unionId] })).body.ok, true);
    assert.equal(await opens(carolC, mine), true);

    // Deleting a page takes it out of 报表中心.
    await post(aliceC, '/web/api/folders', { chatId: 'center', op: 'add', path: '运营' });
    await post(aliceC, `/web/api/pages/${mine}/center`, { folder: '运营' });
    assert.equal((await post(aliceC, `/web/api/pages/${mine}/delete`, {})).body.ok, true);
    assert.equal(env.amber.store.folderOf('center', `page:${mine}`), '');
  } finally { await env.close?.(); }
});

test('a group page shared with chosen people is listed for them even when they are not in the group', async () => {
  const env = await makeEnv();
  const { fake, bob, carol } = env;   // bob: owns the page, in the group; carol: not in the group
  const web = `http://127.0.0.1:${env.webPort}`;
  const login = async (u: any) => { await env.dm(u, '登录'); return (await fetch(urlButton(fake.sent.at(-1)!.card)!, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]; };
  const post = (cookie: string, path: string, body: unknown) => fetch(web + path, { method: 'POST', headers: { cookie, origin: web, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async x => ({ status: x.status, body: await x.json() }));
  const groupOf = async (cookie: string) => (await (await fetch(`${web}/web/api/overview`, { headers: { cookie } })).json()).groups.find((g: any) => g.chatId === GROUP);
  const sharedOf = async (cookie: string) => (await (await fetch(`${web}/web/api/overview`, { headers: { cookie } })).json()).shared;
  try {
    assert.ok(!fake.chats.get(GROUP)!.members.has(carol.unionId));
    const r = await env.api('POST', '/v1/pages', { chatId: GROUP, chatType: 'group', user: bob.email, label: 'TestBot', name: 'graph', files: [file('index.html', '<h1>x</h1>'), file('amber.json', '{}')] });
    const c = fake.sent.at(-1)!;
    await env.click(bob, c.id, button(c.card, 'pg_ok')!);
    const id = env.amber.store.pageByName(GROUP, 'graph')!.id;
    assert.ok(r.body.pageId === id);
    const bobC = await login(bob), carolC = await login(carol);
    assert.equal(await groupOf(carolC), undefined, 'not shared yet: nothing of the group is listed');

    assert.equal((await post(bobC, `/web/api/pages/${id}/access`, { version: listVersion(env, `/web/api/pages/${id}/access`), access: 'people', members: [carol.unionId] })).body.ok, true);
    const got = await sharedOf(carolC);
    assert.deepEqual(got.map((p: any) => p.id), [id], 'listed under 分享给我的');
    assert.equal(await groupOf(carolC), undefined, 'and nothing of a group she is not in');
    assert.equal(got[0].access, undefined, 'who else may open it: the owner\'s to see');

    // Chosen members of the group, or the whole group, still need the group: not listed.
    await post(bobC, `/web/api/pages/${id}/access`, { version: listVersion(env, `/web/api/pages/${id}/access`), access: 'members', members: [carol.unionId] });
    assert.equal(await groupOf(carolC), undefined);
    assert.deepEqual(await sharedOf(carolC), []);
    await post(bobC, `/web/api/pages/${id}/access`, { version: listVersion(env, `/web/api/pages/${id}/access`), access: 'group' });
    assert.equal(await groupOf(carolC), undefined);
  } finally { await env.close?.(); }
});
