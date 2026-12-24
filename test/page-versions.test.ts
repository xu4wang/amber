// Page versions: once other people use a page, an upload waits as a 开发版 only its owner can open and publish; the
// last ten live versions are kept to go back to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { diffFile, diffLines } from '../src/textdiff.ts';
import { makeEnv, activate, script, urlButton, button, GROUP } from './env.ts';

const file = (path: string, s: string) => ({ path, data: Buffer.from(s).toString('base64') });

async function setup() {
  const env = await makeEnv();
  const { fake, bob, carol } = env;   // bob owns the page, carol uses it
  fake.chats.get(GROUP)!.members.add(carol.unionId);
  const web = `http://127.0.0.1:${env.webPort}`, pages = `http://localhost:${env.webPort}`;
  const login = async (u: any) => { await env.dm(u, '登录'); return (await fetch(urlButton(fake.sent.at(-1)!.card)!, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]; };
  const post = (cookie: string, path: string, body: unknown) => fetch(web + path, { method: 'POST', headers: { cookie, origin: web, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async x => ({ status: x.status, body: await x.json() }));
  const get = (cookie: string, path: string) => fetch(web + path, { headers: { cookie }, redirect: 'manual' }).then(async r => ({ status: r.status, location: r.headers.get('location'), text: await r.text() }));
  const publish = (html: string, json: object = {}, name = 'report') => env.api('POST', '/v1/pages', { chatId: GROUP, chatType: 'group', user: bob.email, label: 'TestBot', name, files: [file('index.html', html), file('amber.json', JSON.stringify(json))] }).then((r: any) => r.body);
  const confirm = async () => { const c = fake.sent.at(-1)!; return JSON.stringify(await env.click(bob, c.id, button(c.card, 'pg_ok')!)); };
  /** What a person sees at a path: the shell's data and the page's own html. */
  const open = async (cookie: string, path: string) => {
    const r = await get(cookie, path);
    const m = /const PAGE = (\{.*\});/.exec(r.text);
    if (!m) return { ...r, data: null, html: '', tab: '' };
    const data = JSON.parse(m[1]);
    return { ...r, data, html: await (await fetch(data.src.replace(new URL(data.src).origin, pages) + 'index.html')).text(), tab: /<title>(.*?)<\/title>/.exec(r.text)![1] };
  };
  return { env, fake, bob, carol, web, login, post, get, publish, confirm, open };
}

test('page versions: a shared page is updated through a 开发版', async () => {
  const { env, bob, carol, login, post, get, publish, confirm, open, fake } = await setup();
  try {
    const say = (name: string, options = {}) => activate(env, { chatId: GROUP, chatType: 'group', name, params: [], script: script(`print("${name}")`), options }, bob);
    await say('查数'); await say('新应用'); await say('写数', { confirm: true });
    await publish('v1', { title: '看板', apps: ['查数'] });
    await confirm();
    const p = () => env.amber.store.pageByName(GROUP, 'report')!;
    const id = p().id, url = `/p/${id}/`, dev = `${url}dev/`, api = `/web/api/pages/${id}`;
    const bobC = await login(bob), carolC = await login(carol);

    // Only the owner uses it: as before, at once. There is no 开发版 to open.
    assert.equal((await publish('v2', { title: '看板', apps: ['查数'] })).status, 'updated');
    assert.equal((await open(bobC, url)).html, 'v2');
    assert.equal((await get(bobC, dev)).location, url);
    assert.equal((await open(bobC, url)).data.draft, null);

    // Shared: an upload changes nothing for the others, not even with a new app, and sends no card.
    assert.equal((await post(bobC, `${api}/access`, { access: 'group' })).body.ok, true);
    const cards = fake.sent.length, updatedAt = p().updatedAt;
    let r = await publish('v3', { title: '新看板', apps: ['查数', '新应用', '写数'] });
    assert.equal(r.status, 'dev_saved');
    assert.match(r.message, /别人还看不到/);
    assert.ok(r.devUrl.endsWith(dev));
    assert.equal(fake.sent.length, cards);
    assert.equal(p().updatedAt, updatedAt);
    for (const c of [bobC, carolC]) { const s = await open(c, url); assert.deepEqual([s.html, s.tab, s.data.dev], ['v2', '看板', false]); }
    assert.equal((await open(carolC, url)).data.draft, null, 'others are not told about it');
    assert.equal((await open(bobC, url)).data.draft.version, r.version);

    // The owner opens it; nobody else does, by any way in.
    const mine = await open(bobC, dev);
    assert.deepEqual([mine.html, mine.tab, mine.data.dev], ['v3', '【开发版】新看板', true]);
    assert.deepEqual(mine.data.draft.changes, ['新增调用应用：新应用、写数']);
    const theirs = await open(carolC, dev);
    assert.equal(theirs.data, null);
    assert.match(theirs.text, /这是开发版/);
    assert.match(theirs.text, new RegExp(`href="${url}"`));
    assert.equal((await post(carolC, `${api}/run`, { app: '查数', dev: true })).status, 403);
    assert.equal((await post(carolC, `${api}/run`, { app: '新应用', dev: true, allowNew: true })).status, 403);
    assert.equal((await get(carolC, `${api}/versions`)).status, 403);
    for (const op of ['publish', 'rollback']) assert.equal((await post(carolC, `${api}/${op}`, { version: op === 'rollback' ? 1 : r.version })).status, 403, op);
    const ov = async (c: string) => JSON.parse((await get(c, '/web/api/overview')).text).groups.find((g: any) => g.chatId === GROUP).pages[0];
    assert.equal((await ov(bobC)).hasDev, true);
    assert.equal((await ov(carolC)).hasDev, false);

    // Apps: the published page still calls only what was confirmed; the 开发版 asks before an app that is new to the page.
    assert.equal((await post(bobC, `${api}/run`, { app: '新应用' })).body.error, 'not_bound');
    assert.equal((await post(bobC, `${api}/run`, { app: '查数', dev: true })).body.ok, true);
    assert.equal((await post(bobC, `${api}/run`, { app: '新应用', dev: true })).body.error, 'needs_new_app');
    assert.equal((await post(bobC, `${api}/run`, { app: '新应用', dev: true, allowNew: true })).body.ok, true);
    assert.equal((await post(bobC, `${api}/run`, { app: '写数', dev: true, allowNew: true })).body.error, 'needs_confirm', 'an app that changes data still asks each time');

    // Another upload replaces it: publishing needs the one that was looked at.
    const old = r.version;
    r = await publish('v4', { title: '新看板', apps: ['查数', '新应用'] });
    assert.ok(r.version > old);
    assert.match((await post(bobC, `${api}/publish`, { version: old })).body.message, /又更新了/);
    assert.equal((await open(carolC, url)).html, 'v2');
    assert.equal((await post(bobC, `${api}/publish`, { version: r.version })).body.ok, true);
    const now = await open(carolC, url);
    assert.deepEqual([now.html, now.tab], ['v4', '新看板']);
    assert.equal((await post(carolC, `${api}/run`, { app: '新应用' })).body.ok, true, 'and its apps');
    assert.equal((await get(bobC, dev)).location, url, 'no 开发版 any more');
    assert.equal((await post(bobC, `${api}/publish`, { version: r.version })).status, 400);

    // Naming an app that does not exist is found out when publishing: nothing changes.
    r = await publish('v5', { apps: ['没有的应用'] });
    assert.match((await post(bobC, `${api}/publish`, { version: r.version })).body.message, /没有的应用/);
    assert.equal((await open(carolC, url)).html, 'v4');

    // Going back: content, title and the apps confirmed for that version; and forward again.
    const h = JSON.parse((await get(bobC, `${api}/versions`)).text).history;
    assert.deepEqual(h.map((x: any) => [x.requestedBy, x.how, x.live]), [['TestBot', 'publish', true], ['TestBot', 'update', false], ['TestBot', 'publish', false]]);
    const cmp = async (c: string, a: number, b: number) => { const x = await get(c, `${api}/compare?from=${a}&to=${b}`); return { status: x.status, ...JSON.parse(x.text) }; };
    const d = await cmp(bobC, h[1].version, h[0].version);
    assert.deepEqual(d.files.map((f: any) => [f.path, f.status, f.added, f.removed]), [['amber.json', 'changed', 1, 1], ['index.html', 'changed', 1, 1]]);
    assert.deepEqual(d.files[1].hunks, [[{ t: '-', a: 1, s: 'v2' }, { t: '+', b: 1, s: 'v4' }]]);
    assert.deepEqual((await cmp(bobC, h[0].version, h[0].version)).files, []);
    assert.equal((await cmp(carolC, h[1].version, h[0].version)).status, 403, 'the owner only');
    assert.equal((await cmp(bobC, 99, h[0].version)).status, 404);
    assert.deepEqual((await post(bobC, `${api}/rollback`, { version: h[1].version })).body, { ok: true, version: h[1].version, missing: [] });
    const back = await open(carolC, url);
    assert.deepEqual([back.html, back.tab], ['v2', '看板']);
    assert.equal((await post(carolC, `${api}/run`, { app: '新应用' })).body.error, 'not_bound');
    r = await publish('v6', { apps: ['查数'] });
    assert.ok(r.version > h[0].version, 'a number is not used twice');
    assert.equal((await post(bobC, `${api}/rollback`, { version: h[0].version })).body.ok, true);
    assert.equal((await open(carolC, url)).html, 'v4');
    assert.equal((await open(bobC, dev)).html, 'v6', 'the 开发版 is kept');
    assert.equal((await post(bobC, `${api}/rollback`, { version: r.version })).status, 404, 'a 开发版 was never live');
    const actions = env.amber.store.listAudit({ prefixes: ['page.'], limit: 100 }).map(a => a.action);
    for (const a of ['page.dev_save', 'page.publish', 'page.rollback']) assert.ok(actions.includes(a), a);
  } finally { await env.close(); }
});

test('page versions: ten are kept; pages from before start with the one they have', async () => {
  const { env, bob, login, post, publish, confirm, open, get } = await setup();
  try {
    await publish('v1');
    await confirm();
    const id = env.amber.store.pageByName(GROUP, 'report')!.id, api = `/web/api/pages/${id}`;
    const bobC = await login(bob);
    // As an earlier Amber left it: no history recorded.
    (env.amber.store as any).db.prepare('UPDATE pages SET history_json = NULL, dev_json = NULL WHERE id = ?').run(id);
    await publish('v2');
    let h = JSON.parse((await get(bobC, `${api}/versions`)).text).history;
    assert.deepEqual(h.map((x: any) => x.version), [2, 1]);
    assert.equal((await post(bobC, `${api}/rollback`, { version: 1 })).body.ok, true);
    assert.equal((await open(bobC, `/p/${id}/`)).html, 'v1');
    for (let i = 3; i <= 14; i++) assert.equal((await publish(`v${i}`)).version, i);
    h = JSON.parse((await get(bobC, `${api}/versions`)).text).history;
    assert.deepEqual(h.map((x: any) => x.version), [14, 13, 12, 11, 10, 9, 8, 7, 6, 5]);
    assert.equal(readdirSync(join(env.cfg.dataDir, 'pages', id)).length, 10, 'the files of the others are gone');
    assert.equal((await post(bobC, `${api}/rollback`, { version: 4 })).status, 404);
  } finally { await env.close(); }
});

test('page versions: line differences', () => {
  const t = (a: string, b: string) => diffLines([...a], [...b]).map(l => l.t + l.s).join(' ');
  assert.equal(t('abcd', 'abxd'), ' a  b -c +x  d');
  assert.equal(t('', 'ab'), '+a +b');
  assert.equal(t('abcabc', 'bcab'), '-a  b  c  a  b -c');
  const long = Array.from({ length: 100 }, (_, i) => `l${i}`), b = [...long]; b[10] = 'x'; b[80] = 'y';
  const f = diffFile('a.js', Buffer.from(long.join('\n')), Buffer.from(b.join('\n')))!;
  assert.deepEqual([f.added, f.removed, f.hunks.length, f.hunks[0].length], [2, 2, 2, 8], 'only what is near a change');
  assert.deepEqual(f.hunks[1].find(l => l.t === '+'), { t: '+', b: 81, s: 'y' });
  assert.equal(diffFile('a.js', Buffer.from('x'), Buffer.from('x')), undefined);
  assert.match(diffFile('a.png', Buffer.from('x'), Buffer.from('y'))!.note!, /不是文本/);
  assert.equal(diffFile('a.css', undefined, Buffer.from('x\n'))!.status, 'added');
  // Far too much changed to line up: still answers, as replaced.
  const big = (c: string) => Buffer.from(Array.from({ length: 3000 }, (_, i) => c + i).join('\n'));
  assert.equal(diffFile('a.js', big('a'), big('b'))!.removed, 3000);
});

test('page info: the display name and description are edited on the website', async () => {
  const { env, bob, carol, login, post, get, publish, confirm, open } = await setup();
  try {
    await publish('v1', { title: '文件里的名字' });
    await confirm();
    const id = env.amber.store.pageByName(GROUP, 'report')!.id, api = `/web/api/pages/${id}`;
    const bobC = await login(bob), carolC = await login(carol);
    await post(bobC, `${api}/access`, { access: 'group' });
    const row = async (c: string) => JSON.parse((await get(c, '/web/api/overview')).text).groups.find((g: any) => g.chatId === GROUP).pages[0];
    assert.equal((await post(carolC, `${api}/edit`, { title: '我来改' })).status, 403);
    assert.equal((await post(bobC, `${api}/edit`, { title: '长'.repeat(41) })).status, 400);
    assert.equal((await post(bobC, `${api}/edit`, { title: '好', description: '长'.repeat(1001) })).status, 400);
    assert.equal((await post(bobC, `${api}/edit`, { title: ' 经营\n看板 ', description: '口径：T+1\n找小王' })).body.ok, true);
    // At once for everyone, though the page is shared: no 开发版.
    assert.equal((await open(carolC, `/p/${id}/`)).tab, '经营 看板');
    const seen = await row(carolC);
    assert.deepEqual([seen.title, seen.description, seen.name, seen.canDelete, seen.hasDev], ['经营 看板', '口径：T+1\n找小王', 'report', false, false]);
    // It survives an agent's upload, which is told so, publishing, and going back.
    const r = await publish('v2', { title: '新的文件名' });
    assert.match(r.message, /显示名仍是网站上设置的「经营 看板」/);
    assert.equal((await post(bobC, `${api}/publish`, { version: r.version })).body.ok, true);
    assert.equal((await open(carolC, `/p/${id}/`)).tab, '经营 看板');
    assert.equal((await post(bobC, `${api}/rollback`, { version: 1 })).body.ok, true);
    assert.equal((await row(bobC)).description, '口径：T+1\n找小王');
    // Cleared: the files' title again.
    assert.equal((await post(bobC, `${api}/edit`, { title: '', description: '' })).body.ok, true);
    assert.equal((await open(carolC, `/p/${id}/`)).tab, '文件里的名字');
    // In 报表中心 only admins edit it, like moving and deleting.
    env.amber.store.setFolder('center', `page:${id}`, '财务');
    const inCenter = (env.amber.bot as any).pages.inCenter(id);
    if (inCenter) assert.equal((await post(bobC, `${api}/edit`, { title: 'x' })).status, 403);
    assert.ok(inCenter);
  } finally { await env.close(); }
});
