// Folders: people file pages and apps under folders on the website ("财务/上账"). Display only: set when publishing
// or submitting, changed on the website by the creator (or an admin); who may open or run something does not change.
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, activate, script, urlButton, button, GROUP } from './env.ts';
import { normFolder, movedPath } from '../src/folder.ts';

const file = (path: string, s: string) => ({ path, data: Buffer.from(s).toString('base64') });

test('folders: normalising', () => {
  assert.equal(normFolder(' 财务 / 上账/ '), '财务/上账');
  assert.equal(normFolder(''), '');
  assert.equal(normFolder(undefined), '');
  assert.equal(normFolder('//'), '');
  assert.throws(() => normFolder('a/b/c/d'), /最多 3 层/);
  assert.throws(() => normFolder('x'.repeat(21)), /最多 20 个字/);
  assert.throws(() => normFolder('a\\b'), /反斜杠/);
  assert.throws(() => normFolder(3), /文字/);
  assert.equal(movedPath('财务/上账/明细', '财务/上账', '财务/结算'), '财务/结算/明细');
  assert.equal(movedPath('财务/上账', '财务/上账', '财务'), '财务');
  assert.equal(movedPath('财务/上账明细', '财务/上账', '财务'), '财务/上账明细', 'a name that only starts the same is another folder');
  assert.equal(movedPath('财务', '财务', ''), '');
});

test('folders: set when publishing or submitting, moved on the website by the creator only', async () => {
  const env = await makeEnv();
  const { fake, alice, bob, carol } = env;   // bob owns everything; carol is another member; alice is an admin
  fake.chats.get(GROUP)!.members.add(carol.unionId);
  const web = `http://127.0.0.1:${env.webPort}`;
  const login = async (u: any) => { await env.dm(u, '登录'); return (await fetch(urlButton(fake.sent.at(-1)!.card)!, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]; };
  const post = (cookie: string, path: string, body: unknown) => fetch(web + path, { method: 'POST', headers: { cookie, origin: web, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async x => ({ status: x.status, body: await x.json() }));
  const overview = async (cookie: string) => (await fetch(`${web}/web/api/overview`, { headers: { cookie } })).json();
  const publish = (name: string, extra: object = {}) => env.api('POST', '/v1/pages', { chatId: GROUP, chatType: 'group', user: bob.email, label: 'TestBot', name, files: [file('index.html', '<h1>x</h1>'), file('amber.json', '{}')], ...extra });
  try {
    // A page filed when it is first published; a content update without --folder keeps it there, with one moves it.
    assert.equal((await publish('settle', { folder: ' 财务 /上账 ' })).body.status, 'awaiting');
    const c = fake.sent.at(-1)!;
    await env.click(bob, c.id, button(c.card, 'pg_ok')!);
    const page = env.amber.store.pageByName(GROUP, 'settle')!;
    const bobC = await login(bob), carolC = await login(carol), aliceC = await login(alice);
    const pageIn = async (cookie: string) => (await overview(cookie)).groups.find((g: any) => g.chatId === GROUP).pages.find((p: any) => p.id === page.id);
    assert.equal((await pageIn(bobC)).folder, '财务/上账');
    assert.equal((await publish('settle')).body.status, 'updated');
    assert.equal((await pageIn(bobC)).folder, '财务/上账', 'an update without a folder keeps it');
    await publish('settle', { folder: '运营' });
    assert.equal((await pageIn(bobC)).folder, '运营');
    assert.equal((await publish('bad', { folder: 'a/b/c/d' })).body.error, 'bad_folder');

    // On the website: the creator moves it; another member cannot; an admin can.
    assert.equal((await post(bobC, `/web/api/pages/${page.id}/folder`, { folder: '财务/日报' })).body.folder, '财务/日报');
    assert.equal((await post(carolC, `/web/api/pages/${page.id}/folder`, { folder: 'x' })).status, 403);
    assert.equal((await post(aliceC, `/web/api/pages/${page.id}/folder`, { folder: '' })).body.ok, true);
    assert.equal((await pageIn(bobC)).folder, '', 'cleared: back to the top level');
    assert.equal(env.amber.store.getPage(page.id)!.access, 'owner', 'filing changes nothing about who may open it');

    // A new app filed when it is submitted; its new version stays where its owner filed it.
    const id = await activate(env, { chatId: GROUP, chatType: 'group', name: '上账日报', params: [], script: script('print("ok")'), folder: '财务' }, bob);
    const appIn = async (cookie: string, cid: string) => (await overview(cookie)).groups.find((g: any) => g.chatId === GROUP)?.commands.find((x: any) => x.id === cid);
    assert.equal((await appIn(bobC, id)).folder, '财务');
    assert.equal((await post(bobC, `/web/api/commands/${id}/folder`, { scope: 'group:' + GROUP, folder: '财务/日报' })).body.folder, '财务/日报');
    assert.equal((await post(carolC, `/web/api/commands/${id}/folder`, { scope: 'group:' + GROUP, folder: 'x' })).body.ok, false);
    const v2 = await activate(env, { chatId: GROUP, chatType: 'group', name: '上账日报', params: [], script: script('print("v2")'), folder: '别处' }, bob);
    assert.notEqual(v2, id);
    assert.equal((await appIn(bobC, v2)).folder, '财务/日报', 'versions share the folder; a new version does not move it');
    assert.equal((await appIn(carolC, v2)), undefined, 'others still do not see bob\'s app');
  } finally { await env.close?.(); }
});

test('folders: 目录管理 admins make, rename, move and remove folders in a group', async () => {
  const env = await makeEnv();
  const { fake, alice, bob } = env;   // alice is an admin
  const web = `http://127.0.0.1:${env.webPort}`;
  const login = async (u: any) => { await env.dm(u, '登录'); return (await fetch(urlButton(fake.sent.at(-1)!.card)!, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]; };
  const post = (cookie: string, body: unknown) => fetch(web + '/web/api/folders', { method: 'POST', headers: { cookie, origin: web, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async x => ({ status: x.status, body: await x.json() }));
  const group = async (cookie: string) => (await (await fetch(`${web}/web/api/overview`, { headers: { cookie } })).json()).groups.find((g: any) => g.chatId === GROUP);
  try {
    const id = await activate(env, { chatId: GROUP, chatType: 'group', name: '上账日报', params: [], script: script('print("ok")'), folder: '财务/上账/明细' }, bob);
    const aliceC = await login(alice), bobC = await login(bob);

    // Made folders show while empty.
    assert.equal((await post(aliceC, { chatId: GROUP, op: 'add', path: '财务/上账/对账' })).body.ok, true);
    assert.deepEqual((await group(aliceC)).dirs, ['财务/上账/对账']);
    assert.equal((await post(aliceC, { chatId: GROUP, op: 'add', path: 'a/b/c/d' })).body.error, 'bad_folder');

    // Renaming a level moves everything under it, made folders included.
    const r = await post(aliceC, { chatId: GROUP, op: 'rename', path: '财务/上账', name: '结算' });
    assert.deepEqual([r.body.path, r.body.moved], ['财务/结算', 1]);
    assert.equal((await group(aliceC)).commands.find((c: any) => c.id === id).folder, '财务/结算/明细');
    assert.deepEqual((await group(aliceC)).dirs, ['财务/结算/对账']);
    assert.equal((await post(aliceC, { chatId: GROUP, op: 'rename', path: '财务', name: 'x/y' })).body.error, 'bad_folder');

    // Removing a folder moves what is in it up a level; nothing is deleted.
    assert.equal((await post(aliceC, { chatId: GROUP, op: 'delete', path: '财务/结算' })).body.path, '财务');
    const g = await group(aliceC);
    assert.equal(g.commands.find((c: any) => c.id === id).folder, '财务/明细');
    assert.deepEqual(g.dirs, ['财务/对账']);
    assert.equal(env.amber.store.getCommand(id)!.status, 'active');

    // Moving a whole folder, sub-folders and contents along, under another one or to the top level.
    assert.equal((await post(aliceC, { chatId: GROUP, op: 'add', path: '运营' })).body.ok, true);
    const mv = await post(aliceC, { chatId: GROUP, op: 'move', path: '财务', to: '运营' });
    assert.deepEqual([mv.body.path, mv.body.moved], ['运营/财务', 1]);
    assert.equal((await group(aliceC)).commands.find((c: any) => c.id === id).folder, '运营/财务/明细');
    assert.deepEqual((await group(aliceC)).dirs, ['运营', '运营/财务/对账']);
    assert.equal((await post(aliceC, { chatId: GROUP, op: 'move', path: '运营', to: '运营/财务' })).body.error, 'bad_folder', 'not under itself');
    assert.equal((await post(aliceC, { chatId: GROUP, op: 'add', path: '报表' })).body.ok, true);
    assert.equal((await post(aliceC, { chatId: GROUP, op: 'move', path: '运营', to: '报表' })).body.error, 'bad_folder', 'more than 3 levels');
    assert.equal((await post(aliceC, { chatId: GROUP, op: 'move', path: '运营/财务', to: '' })).body.path, '财务');
    assert.equal((await group(aliceC)).commands.find((c: any) => c.id === id).folder, '财务/明细');
    assert.equal((await post(bobC, { chatId: GROUP, op: 'move', path: '财务', to: '报表' })).status, 403);
    assert.equal((await post(aliceC, { chatId: 'center', op: 'move', path: '财务', toChat: GROUP })).body.ok, false, 'not from 报表中心 into a group');
  } finally { await env.close?.(); }
});

test('the list shows pages by name, whichever was changed last', async () => {
  const env = await makeEnv(), web = `http://127.0.0.1:${env.webPort}`;
  try {
    await env.dm(env.bob, '登录');
    const cookie = (await fetch(urlButton(env.fake.sent.at(-1)!.card)!, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    for (const [i, title] of ['周报10', '周报2', '安全', '月报'].entries()) {
      env.amber.store.insertPage({ id: `aaaaaaa${i}`, chatId: GROUP, chatType: 'group', ownerUnionId: env.bob.unionId, ownerOpenId: env.bob.openId, name: `p${i}`, pending: null });
      env.amber.store.updatePage(`aaaaaaa${i}`, { title, status: 'active', version: 1, access: 'group' });
    }
    const titles = async () => ((await (await fetch(`${web}/web/api/overview`, { headers: { cookie } })).json()) as any).groups.find((g: any) => g.chatId === GROUP).pages.map((p: any) => p.title);
    assert.deepEqual(await titles(), ['安全', '月报', '周报2', '周报10']);
    env.amber.store.updatePage('aaaaaaa0', { access: 'owner' });
    assert.deepEqual(await titles(), ['安全', '月报', '周报2', '周报10']);
  } finally { await env.close?.(); }
});

test('folders: members make and rename them, whoever made one removes it; private ones are one\'s own', async () => {
  const env = await makeEnv();
  const { fake, alice, bob, carol } = env, store = env.amber.store;   // alice is an admin
  const web = `http://127.0.0.1:${env.webPort}`;
  const login = async (u: any) => { await env.dm(u, '登录'); return (await fetch(urlButton(fake.sent.at(-1)!.card)!, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]; };
  const post = (cookie: string, body: unknown) => fetch(web + '/web/api/folders', { method: 'POST', headers: { cookie, origin: web, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async x => ({ status: x.status, body: await x.json() as any }));
  const see = async (cookie: string) => (await (await fetch(`${web}/web/api/overview`, { headers: { cookie } })).json()) as any;
  const group = async (cookie: string) => (await see(cookie)).groups.find((g: any) => g.chatId === GROUP);
  const G = (op: string, path: string, more = {}) => ({ chatId: GROUP, op, path, ...more });
  try {
    const id = await activate(env, { chatId: GROUP, chatType: 'group', name: '上账日报', params: [], script: script('print("ok")'), folder: '财务/日报' }, bob);
    fake.chats.get(GROUP)!.members.add(carol.unionId);
    const aliceC = await login(alice), bobC = await login(bob), carolC = await login(carol);
    // Not in the group: nothing (membership is remembered for a while, so this is asked of another group).
    fake.chats.set('oc_other1', { mode: 'group', name: '别的群', members: new Set(['BOT', alice.unionId]) });
    store.addDir('oc_other1', '财务', alice.unionId);
    assert.equal((await post(carolC, { chatId: 'oc_other1', op: 'add', path: 'x' })).status, 403);
    assert.equal((await post(carolC, { chatId: 'oc_other1', op: 'rename', path: '财务', name: 'x' })).status, 403);
    assert.equal((await post(carolC, G('move', '财务', { to: '' }))).status, 403, 'not her folder');
    assert.equal((await post(carolC, { chatId: 'center', op: 'add', path: 'x' })).status, 403);

    // A member makes one: the others see it, only its maker (or an admin) may remove it.
    assert.equal((await post(carolC, G('add', '运营/周报'))).body.ok, true);
    assert.equal((await post(carolC, G('add', '运营/周报'))).body.error, 'bad_folder', 'already there');
    assert.deepEqual((await group(carolC)).dirs, ['运营/周报']);
    assert.deepEqual((await group(carolC)).keepDirs, []);
    assert.deepEqual((await group(bobC)).keepDirs, ['运营', '运营/周报'], 'bob keeps his own 财务, which his agent made');
    assert.equal((await post(bobC, G('delete', '运营/周报'))).status, 403);
    // Renaming is for every member, and leaves it its maker's.
    assert.equal((await post(bobC, G('rename', '运营/周报', { name: '月报' }))).body.path, '运营/月报');
    assert.equal((await post(bobC, G('rename', '运营', { name: '财务' }))).body.error, 'bad_folder', 'no merging by renaming');
    assert.equal((await post(bobC, G('rename', '没有', { name: 'x' }))).body.error, 'bad_folder');
    assert.equal((await post(bobC, G('delete', '运营/月报'))).status, 403);
    // Moving one, with what is in it, is for whoever made it: in its own group only, never onto another.
    assert.equal((await post(bobC, G('move', '运营/月报', { to: '' }))).status, 403);
    assert.equal((await post(carolC, G('move', '运营/月报', { to: '', toChat: 'center' }))).status, 403);
    assert.equal((await post(carolC, G('move', '运营/月报', { to: '财务/日报' }))).body.path, '财务/日报/月报');
    assert.ok((await group(carolC)).dirs.includes('运营'), 'the level it left stays');
    assert.equal((await post(carolC, G('move', '财务/日报/月报', { to: '运营' }))).body.path, '运营/月报');
    assert.equal((await post(carolC, G('add', '月报'))).body.ok, true);
    assert.equal((await post(carolC, G('move', '月报', { to: '运营' }))).body.error, 'bad_folder', 'one of that name is there');
    assert.equal((await post(carolC, G('delete', '月报'))).body.ok, true);
    // Somebody else's app in it moves up, it is not deleted. The level above does not become carol's by that.
    store.setFolder(GROUP, 'line:上账日报', '运营/月报');
    assert.deepEqual((await post(carolC, G('delete', '运营/月报'))).body.moved, 1);
    assert.equal((await group(bobC)).commands.find((c: any) => c.id === id).folder, '运营');
    assert.equal((await post(carolC, G('delete', '运营'))).status, 403);
    assert.equal((await post(aliceC, G('delete', '运营'))).body.ok, true);
    // Asking for a folder that another's things made does not make it one's own.
    store.setFolder(GROUP, 'line:上账日报', '财务');
    assert.equal((await post(carolC, G('add', '财务'))).body.ok, true);
    assert.equal((await post(carolC, G('delete', '财务'))).status, 403);

    // 我的私聊: one tree over the private chats with every bot, seen and changed by nobody else.
    const P = (op: string, path: string, more = {}) => ({ chatId: 'p2p', op, path, ...more });
    await activate(env, { chatId: 'oc_dmone', chatType: 'p2p', claimer: bob.email, name: '甲', params: [], script: script('print(1)'), folder: '个人' }, bob);
    await activate(env, { chatId: 'oc_dmtwo', chatType: 'p2p', claimer: bob.email, name: '乙', params: [], script: script('print(2)'), folder: '个人/明细' }, bob);
    assert.equal((await post(bobC, P('add', '草稿'))).body.ok, true);
    assert.deepEqual([(await see(bobC)).p2p.dirs, (await see(carolC)).p2p.dirs], [['草稿'], []]);
    assert.equal((await post(carolC, P('rename', '个人', { name: 'x' }))).body.error, 'bad_folder', 'carol has no such folder');
    assert.equal((await post(carolC, { chatId: `p2p:${bob.unionId}`, op: 'add', path: 'x' })).body.ok, false);
    assert.deepEqual((await post(bobC, P('rename', '个人', { name: '我的' }))).body.moved, 2);
    const folders = async () => (await see(bobC)).p2p.commands.map((c: any) => c.folder).sort();
    assert.deepEqual(await folders(), ['我的', '我的/明细']);
    assert.equal((await post(bobC, P('move', '我的', { to: '草稿' }))).body.moved, 2);
    assert.deepEqual(await folders(), ['草稿/我的', '草稿/我的/明细']);
    assert.equal((await post(bobC, P('move', '草稿/我的', { to: '' }))).body.path, '我的');
    assert.equal((await post(bobC, P('delete', '我的'))).body.moved, 2);
    assert.deepEqual(await folders(), ['', '明细']);

    // Agents see the folders of the chat they are in, and are told when --folder made a new one.
    const list = async (chatId: string, chatType: string, user?: any) => (await env.api('POST', '/v1/folders', { chatId, chatType, user: user?.email })).body.folders;
    assert.deepEqual(await list(GROUP, 'group'), ['财务']);
    assert.deepEqual(await list('oc_dmone', 'p2p', bob), ['草稿', '明细']);
    assert.deepEqual(await list('oc_dmone', 'p2p', carol), [], 'not her chat');
    const pub = async (folder: string, name: string) => (await env.api('POST', '/v1/pages', { chatId: GROUP, chatType: 'group', user: bob.email, label: 'TestBot', name, folder, files: [file('index.html', '<h1>x</h1>'), file('amber.json', '{}')] })).body.newFolder;
    assert.deepEqual([await pub('财务', 'one'), await pub('财物', 'two')], [undefined, '财物']);
  } finally { await env.close?.(); }
});

test('folders: in the tree, every level is split into 应用 and 报表 only when it holds both', () => {
  const src = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const body = /function filed\([\s\S]*?\n\}\n/.exec(src)![0];
  const filed = new Function('node', 'tr', 'esc', 'LANG', 'dirMore', body + 'return filed;')(
    (id: string, summary: string, inner: string) => `[${id} ${/count">(\d+|空)/.exec(summary)![1]}: ${inner}]`, (s: any) => s[0], (s: string) => s, 'zh', () => '');
  const app = (html: string, folder = '') => ({ folder, html }), page = (html: string, folder = '') => ({ folder, page: true, html });
  assert.equal(filed('p2p', [app('a'), app('b'), page('x')]), '[kind:apps:p2p 2: ab][kind:pages:p2p 1: x]');
  assert.equal(filed('p2p', [app('a'), app('b')]), 'ab');
  assert.equal(filed('p2p', [page('x')]), 'x');
  assert.equal(filed('p2p', [app('a', 'F'), page('x', 'F'), page('y')]), '[p2p/F 2: [kind:apps:p2p/F 1: a][kind:pages:p2p/F 1: x]]y', 'a folder too, each by what is in it');
  assert.equal(filed('p2p', [app('a', 'F'), page('x', 'F/G'), page('y', 'F/G')]), '[p2p/F 3: [p2p/F/G 2: xy]a]', 'not by what is in its sub-folders');
  assert.equal(filed('p2p', []), '');
  assert.equal(filed('p2p', [], ['F', 'G/H']), '[p2p/F 空: ][p2p/G 0: [p2p/G/H 空: ]]', 'an empty folder says so, and holds nothing to unfold');
});
