// Page embeds: a page shows other pages inside it. The embedded page opts in, the owner confirms the list like apps,
// and each open checks the viewer may open every embedded page (others get a notice); embedded pages call their own apps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, activate, script, urlButton, button, GROUP, listVersion } from './env.ts';
import { FakeFeishu } from './fake-feishu.ts';
import { checkFiles, embedsOf, embeddableOf } from '../src/pages.ts';

const b64 = (s: string) => Buffer.from(s).toString('base64');
const file = (path: string, s: string) => ({ path, data: b64(s) });
const files = (json: object) => checkFiles([file('index.html', ''), file('amber.json', JSON.stringify(json))]);

test('page embeds: amber.json declarations', () => {
  assert.equal(embeddableOf(files({})), undefined, 'not embeddable unless it says so');
  assert.deepEqual(embeddableOf(files({ embeddable: true })), { params: [], receive: [], emit: [] });
  assert.deepEqual(embeddableOf(files({ embeddable: { title: '贸易订单', params: ['date', 'date'], receive: ['region'], emit: ['region', 'mch'] } })),
    { title: '贸易订单', params: ['date'], receive: ['region'], emit: ['region', 'mch'] });
  assert.throws(() => embeddableOf(files({ embeddable: { params: ['a b'] } })), /字段名/);
  assert.deepEqual(embedsOf(files({ embeds: [{ page: 'trade', params: { day: 'date' }, receive: true }] })),
    [{ key: 'trade', page: 'trade', title: undefined, params: { day: 'date' }, follow: true, receive: true, emit: false }]);
  assert.throws(() => embedsOf(files({ embeds: [{ page: 'a' }, { page: 'b', key: 'a' }] })), /重复/);
  assert.throws(() => embedsOf(files({ embeds: [{ page: '../x' }] })), /页面 id/);
  assert.throws(() => embedsOf(files({ embeds: [{ page: 'a', params: ['x'] }] })), /params/);
  assert.throws(() => embedsOf(files({ embeds: Array.from({ length: 11 }, (_, i) => ({ page: `p${i}` })) })), /最多 10/);
});

test('page embeds: confirm, per-viewer access, embedded pages call their own apps', async () => {
  const env = await makeEnv();
  const { fake, alice, bob, carol } = env;   // bob owns both pages; carol is another member
  fake.chats.get(GROUP)!.members.add(carol.unionId);
  (env.amber.bot as any).adminUnionIds.delete(alice.unionId);
  const web = `http://127.0.0.1:${env.webPort}`, pages = `http://localhost:${env.webPort}`;
  const login = async (u: any) => { await env.dm(u, '登录'); return (await fetch(urlButton(fake.sent.at(-1)!.card)!, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]; };
  const post = (cookie: string, path: string, body: unknown) => fetch(web + path, { method: 'POST', headers: { cookie, origin: web, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async x => ({ status: x.status, body: await x.json() }));
  const publish = (name: string, json: object, html = '<h1>x</h1>') => env.api('POST', '/v1/pages', { chatId: GROUP, chatType: 'group', user: bob.email, label: 'TestBot', name, files: [file('index.html', html), file('amber.json', JSON.stringify(json))] });
  const confirm = async () => { const c = fake.sent.at(-1)!; return { card: c, result: JSON.stringify(await env.click(bob, c.id, button(c.card, 'pg_ok')!)) }; };
  const shellData = async (cookie: string, id: string) => {
    const t = await (await fetch(`${web}/p/${id}/`, { headers: { cookie } })).text();
    const m = /const PAGE = (\{.*\});/.exec(t);
    return m ? JSON.parse(m[1]) : t;
  };
  try {
    await activate(env, { chatId: GROUP, chatType: 'group', name: '订单数', params: [], script: script('import json,sys\ninp=json.load(sys.stdin)\nprint("```json\\n" + json.dumps({"who": inp["caller"]["unionId"]}) + "\\n```")') }, bob);

    // The embedded page, and one that does not allow embedding.
    assert.equal((await publish('trade', { apps: ['订单数'], embeddable: { title: '贸易订单看板', params: ['date', 'currency'], receive: ['region'], emit: ['region'] } })).body.status, 'awaiting');
    await confirm();
    const trade = env.amber.store.pageByName(GROUP, 'trade')!;
    await publish('closed', {});
    await confirm();

    // A page embedding one that did not opt in is not published.
    await publish('overview', { embeds: [{ key: 'c', page: 'closed' }] });
    assert.match((await confirm()).result, /没有在它的 amber\.json 里允许被嵌入/);
    assert.notEqual(env.amber.store.pageByName(GROUP, 'overview')!.status, 'active');

    // The host: the card names the embedded page; the mapping keeps only parameters the embedded page takes.
    const r = await publish('overview', { embeds: [{ key: 'orders', page: 'trade', params: { date: 'month', currency: 'cur', other: 'x' }, receive: true, emit: true }] });
    assert.equal(r.body.status, 'awaiting');
    assert.match(r.body.message, /页面嵌入：trade/);
    const c = await confirm();
    assert.match(FakeFeishu.text(c.card.card), /页面会嵌入这些页面：「trade」/);
    assert.match(c.result, /页面已发布/);
    const host = env.amber.store.pageByName(GROUP, 'overview')!;

    // Content-only updates stay unconfirmed; a changed embed list needs the card again.
    const sent = fake.sent.length;
    assert.equal((await publish('overview', { embeds: [{ key: 'orders', page: 'trade', params: { date: 'month', currency: 'cur', other: 'x' }, receive: true, emit: true }] }, '<h1>v2</h1>')).body.status, 'updated');
    assert.equal(fake.sent.length, sent);
    assert.equal((await publish('overview', { embeds: [{ key: 'orders', page: 'trade', params: { date: 'month' }, receive: true, emit: true }] }, '<h1>v3</h1>')).body.status, 'awaiting');
    await env.click(bob, fake.sent.at(-1)!.id, button(fake.sent.at(-1)!.card, 'pg_no')!);

    // Viewers: the owner gets a link for the embedded page; carol can open the host but not (yet) the embedded page.
    const bobC = await login(bob), carolC = await login(carol);
    const own = await shellData(bobC, host.id);
    const e = own.embeds.orders;
    assert.equal(e.page, trade.id);
    assert.equal(e.title, '贸易订单看板');
    assert.deepEqual(e.params, { date: 'month', currency: 'cur' });
    assert.deepEqual(e.receive, ['region']);
    assert.deepEqual(e.emit, ['region']);
    assert.ok(e.src.startsWith(`${pages}/c/${trade.id}.`));
    assert.equal((await fetch(e.src + 'index.html')).status, 200, 'the embedded page\'s files open with its link');
    const f = await fetch(own.src + 'index.html');
    assert.match(f.headers.get('content-security-policy')!, /frame-src 'self'/);
    assert.match(f.headers.get('content-security-policy')!, /frame-ancestors \S+ 'self'/);

    // The page's info lists the pages shown inside it and the apps they call.
    const inside = async (cookie: string) => { const r = await fetch(`${web}/web/api/pages/${host.id}/embedded`, { headers: { cookie } }); return r.status === 200 ? (await r.json()).pages.map((p: any) => [p.title, p.url, p.apps.map((a: any) => a.name)]) : r.status; };
    assert.deepEqual(await inside(bobC), [['trade', `/p/${trade.id}/`, ['订单数']]]);
    assert.equal(await inside(carolC), 404, 'not for people who cannot open the host');

    assert.equal((await post(bobC, `/web/api/pages/${host.id}/access`, { version: listVersion(env, `/web/api/pages/${host.id}/access`), access: 'group' })).body.ok, true);
    assert.deepEqual(await inside(carolC), [['trade', null, []]], 'only the name of an embedded page they may not open');
    const theirs = await shellData(carolC, host.id);
    assert.equal(theirs.embeds.orders.denied, 'forbidden');
    assert.equal(theirs.embeds.orders.src, undefined, 'no link to a page they may not open');
    assert.match(theirs.embeds.orders.message, /没有「trade」的访问权限/);
    assert.equal((await post(carolC, `/web/api/pages/${trade.id}/run`, { app: '订单数', args: {} })).status, 403);

    // Shared with carol: the embedded page runs its own apps as her.
    assert.equal((await post(bobC, `/web/api/pages/${trade.id}/access`, { version: listVersion(env, `/web/api/pages/${trade.id}/access`), access: 'group' })).body.ok, true);
    assert.ok((await shellData(carolC, host.id)).embeds.orders.src);
    assert.deepEqual(await inside(carolC), [['trade', `/p/${trade.id}/`, ['订单数']]]);
    const run = await post(carolC, `/web/api/pages/${trade.id}/run`, { app: '订单数', args: {} });
    assert.deepEqual(run.body.json, { who: carol.unionId });

    // Taking people off the host: they may still open the embedded page, which is said before anything changes.
    const off = (body: object) => post(bobC, `/web/api/pages/${host.id}/access`, { version: listVersion(env, `${host.id}/access`), ...body }).then(r => r.body), hostNow = () => env.amber.store.getPage(host.id)!;
    const first = await off({ access: 'owner' });
    assert.equal(first.error, 'still_open');
    assert.deepEqual(first.pages.map((x: any) => [x.title, x.people.sort()]), [['trade', [alice.name, carol.name]]], 'the whole group had it (its creator is not listed)');
    assert.equal(hostNow().access, 'group', 'nothing saved yet');
    env.amber.store.updatePage(host.id, { access: 'people', members: [carol.unionId, alice.unionId] });
    env.amber.store.updatePage(trade.id, { access: 'people', members: [carol.unionId] });
    assert.equal((await off({ access: 'people', members: [carol.unionId] })).ok, true, 'alice cannot open the embedded page: nothing to say');
    assert.deepEqual((await off({ access: 'owner' })).pages.map((x: any) => x.people), [[carol.name]]);
    assert.equal((await post(carolC, `/web/api/pages/${host.id}/access`, { version: listVersion(env, `/web/api/pages/${host.id}/access`), access: 'owner' })).status, 403, 'others learn nothing');
    const set = (p: { id: string }, x: object) => env.amber.store.updatePage(p.id, x), P = (...u: any[]) => ({ access: 'people' as const, members: u.map(x => x.unionId) });
    const ownedBy = (u: any) => (env.amber.store as any).db.prepare('UPDATE pages SET owner_union_id = ? WHERE id = ?').run(u.unionId, trade.id);
    const shown = await off({ access: 'owner' });
    // Someone added while the window was open is not taken off by it; nor is a list that grew inside saved unseen.
    set(host, P(carol, alice));
    assert.equal((await off({ access: 'owner', confirmed: shown.confirm })).error, 'conflict');
    assert.deepEqual(hostNow().members, [carol.unionId, alice.unionId], 'nothing saved');
    const again = await off({ access: 'owner' });
    set(trade, P(carol, alice));
    const more = await off({ access: 'owner', confirmed: again.confirm });
    assert.deepEqual([more.error, more.pages[0].people.sort()], ['still_open', [alice.name, carol.name]]);
    assert.equal((await off({ access: 'people', members: [carol.unionId], confirmed: more.confirm })).error, 'still_open', 'confirmed for that change only');
    assert.equal((await off({ access: 'owner', confirmed: more.confirm })).ok, true);
    assert.equal(hostNow().access, 'owner');

    // Someone else's page inside: no word of which, whose, who or how many, and the same whether or not they may open it.
    set(host, P(carol)); set(trade, P(carol)); ownedBy(alice);
    const notMine = await off({ access: 'owner' });
    assert.deepEqual([notMine.error, notMine.others, notMine.pages], ['still_open', true, []]);
    assert.ok(![trade.id, carol.unionId, alice.unionId].some(x => JSON.stringify(notMine).includes(x)));
    set(trade, { access: 'owner', members: [] });
    const { confirm: _a, ...one } = notMine, { confirm: _b, ...two } = await off({ access: 'owner' });
    assert.deepEqual(two, one);
    ownedBy(bob);

    // Who loses it goes by who may open it, before and after.
    const cache = (env.amber.bot as any).memberCache, chat = fake.chats.get(GROUP)!;
    chat.members.delete(carol.unionId); cache.clear();
    set(trade, P(carol)); set(host, { access: 'members', members: [carol.unionId], direct: [] });
    assert.equal((await off({ access: 'owner' })).ok, true, 'left the group: could not open it before either');
    set(host, P(carol));
    assert.deepEqual((await off({ access: 'group', members: [carol.unionId] })).pages?.map((x: any) => x.people), [[carol.name]], 'not in the group: the whole group does not cover them');
    chat.members.add(carol.unionId); cache.clear();
    assert.equal((await off({ access: 'group', members: [] })).ok, true, 'in the group: keeps it');

    // A group too large to read to the end, or one that cannot be read: said, and saved only when meant.
    set(trade, { access: 'owner', members: [] });
    const real = env.amber.bot.rosterOf.bind(env.amber.bot);
    for (const broken of ['endless', 'unreadable']) {
      set(host, { access: 'group', members: [] });
      if (broken === 'endless') fake.memberListEndless = true; else env.amber.bot.rosterOf = async () => undefined;
      cache.clear();
      const u = await off({ access: 'owner' });
      assert.deepEqual([u.error, u.unchecked, hostNow().access], ['still_open', true, 'group'], broken);
      fake.memberListEndless = false; env.amber.bot.rosterOf = real; cache.clear();
      assert.equal((await off({ access: 'owner', confirmed: u.confirm })).ok, true, 'read in full by now: nobody keeps anything');
    }
    // Feishu answering with an error instead of a list: not an empty group.
    const client = (env.amber.bot as any).client, request = client.request;
    const some = [{ member_id: bob.unionId }], gap = [{ code: 0, data: { items: some, has_more: true, page_token: '2' } }, { code: 0, data: { has_more: true, page_token: '3' } }, { code: 0, data: { items: some, has_more: false } }];
    for (const answer of [[{ code: 99991400, msg: 'busy' }], [{ code: 0, data: {} }], gap]) {
      let at = 0;
      set(host, { access: 'group', members: [] }); cache.clear();
      client.request = async (o: any) => /\/members$/.test(o.url) ? answer[Math.min(at++, answer.length - 1)] : request.call(client, o);
      const u = await off({ access: 'owner' });
      client.request = request; cache.clear();
      assert.deepEqual([u.error, u.unchecked, hostNow().access], ['still_open', true, 'group'], JSON.stringify(answer));
    }

    // The group is read again meanwhile: someone who just joined counts too.
    set(host, { access: 'group', members: [] }); set(trade, P(carol));
    const fresh = await real(GROUP);
    env.amber.bot.rosterOf = async c => {
      if (cache.get(c) === fresh) return fresh;
      cache.set(c, fresh); return { ids: new Set([bob.unionId]), whole: true, at: Date.now() };
    };
    cache.set(GROUP, { ids: new Set([bob.unionId]), whole: true, at: Date.now() });
    assert.deepEqual((await off({ access: 'owner' })).pages?.map((x: any) => x.people), [[carol.name]]);
    assert.equal(hostNow().access, 'group');

    // Someone is added to the embedded page meanwhile.
    set(trade, { access: 'owner', members: [] });
    env.amber.bot.rosterOf = async c => { set(trade, P(carol)); return real(c); };
    assert.deepEqual((await off({ access: 'owner' })).pages?.map((x: any) => x.people), [[carol.name]]);
    assert.equal(hostNow().access, 'group');

    // The embedded page moves to where only admins set access, while members or names are read: it is no longer told about.
    const center = (on: boolean) => env.amber.store.setFolder('center', `page:${trade.id}`, on ? '财务' : '');
    const nameOf = env.amber.bot.nameOf.bind(env.amber.bot);
    env.amber.bot.rosterOf = async c => { center(true); return real(c); };
    const moved = await off({ access: 'owner' });
    assert.equal(env.amber.bot.pages.inCenter(trade.id), true);
    env.amber.bot.rosterOf = real; center(false);
    env.amber.bot.nameOf = async u => { if (u === carol.unionId) center(true); return nameOf(u); };
    const late = await off({ access: 'owner' });
    env.amber.bot.nameOf = nameOf;
    for (const x of [moved, late]) {
      assert.deepEqual([x.error, x.others, x.pages], ['still_open', true, []]);
      assert.ok(![trade.id, carol.unionId, carol.name].some(y => JSON.stringify(x).includes(y)));
    }
    center(false);

    // A page opened before someone was added does not take them off.
    set(host, P(carol)); set(trade, { access: 'owner', members: [] });
    const seenAt = env.amber.bot.pages.accessVersion(hostNow());
    set(host, P(carol, alice));
    assert.equal((await off({ access: 'owner', version: seenAt })).error, 'conflict');
    assert.equal(hostNow().members.length, 2);
    assert.equal((await off({ access: 'owner', version: undefined })).error, 'conflict', 'open since before lists had versions');
    assert.equal((await off({ access: 'people', members: [alice.unionId], version: env.amber.bot.pages.accessVersion(hostNow()) })).ok, true);
    env.amber.store.updatePage(host.id, { access: 'people', members: [carol.unionId] });
    env.amber.store.updatePage(trade.id, { access: 'owner', members: [] });
    assert.equal((await off({ access: 'owner' })).ok, true, 'taken off there first');
    env.amber.store.updatePage(host.id, { access: 'group', members: [] });
    env.amber.store.updatePage(trade.id, { access: 'group', members: [] });

    // Opened from the host (打开原页面): a way back for viewers who may open the host; nothing for other pages.
    const viaHost = async (cookie: string, from: string) => JSON.parse(/const PAGE = (\{.*\});/.exec(await (await fetch(`${web}/p/${trade.id}/?from=${from}`, { headers: { cookie } })).text())![1]);
    assert.deepEqual((await viaHost(carolC, host.id)).back, { url: `/p/${host.id}/`, name: 'overview' });
    assert.equal((await viaHost(carolC, trade.id)).back, null, 'not back to itself');
    assert.equal((await viaHost(carolC, 'zzzz')).back, null);
    assert.equal((await post(bobC, `/web/api/pages/${host.id}/access`, { version: listVersion(env, `/web/api/pages/${host.id}/access`), access: 'owner', confirmed: (await off({ access: 'owner' })).confirm })).body.ok, true);
    assert.equal((await viaHost(carolC, host.id)).back, null, 'no way back to a page they may not open');

    // It cannot be deleted before that: whoever may delete it is told where it is shown, a page they may not open included; nobody else is.
    const shownIn = async (cookie: string, id = trade.id) => { const r = await fetch(`${web}/web/api/pages/${id}/shown-in`, { headers: { cookie } }); return r.status === 200 ? (await r.json()).pages : r.status; };
    assert.deepEqual(await shownIn(bobC), [{ id: host.id, title: 'overview', owner: null }]);
    assert.deepEqual(await shownIn(bobC, host.id), []);
    assert.equal(await shownIn(carolC), 404);
    (env.amber.store as any).db.prepare('UPDATE pages SET owner_union_id = ? WHERE id = ?').run(alice.unionId, host.id);
    assert.deepEqual(await shownIn(bobC), [{ id: host.id, title: 'overview', owner: alice.name }]);
    (env.amber.store as any).db.prepare('UPDATE pages SET owner_union_id = ? WHERE id = ?').run(bob.unionId, host.id);
    const refused = (await post(bobC, `/web/api/pages/${trade.id}/delete`, {})).body;
    assert.equal(refused.error, 'in_use'); assert.match(refused.message, /有 1 张报表还在引用它/);
    assert.throws(() => env.amber.bot.pages.remove(trade.id, alice.unionId, true), /还在引用它/, 'nor an admin');
    assert.equal(env.amber.store.getPage(trade.id)!.status, 'active');

    // The embedded page withdraws: the host shows a notice instead.
    const draft = await publish('trade', { apps: ['订单数'] }, '<h1>不再允许</h1>');
    assert.equal(draft.body.status, 'dev_saved', 'embedded by another page: people use it');
    assert.equal((await shellData(bobC, host.id)).embeds.orders.denied, undefined, 'not before it is published');
    assert.equal((await post(bobC, `/web/api/pages/${trade.id}/publish`, { version: draft.body.version })).body.ok, true);
    assert.equal((await shellData(bobC, host.id)).embeds.orders.denied, 'not_embeddable');
    assert.deepEqual(await shownIn(bobC), [], 'nothing is lost there any more');
    assert.equal((await post(bobC, `/web/api/pages/${trade.id}/delete`, {})).body.ok, true);
  } finally { await env.close(); }
});

test('page embeds: one level only; a deeper one is refused when it is published', async () => {
  const env = await makeEnv(), { fake, bob } = env, store = env.amber.store;
  const publish = async (name: string, json: object, html = '<h1>x</h1>') => (await env.api('POST', '/v1/pages', { chatId: GROUP, chatType: 'group', user: bob.email, label: 'TestBot', name, files: [file('index.html', html), file('amber.json', JSON.stringify(json))] })).body;
  const confirm = async () => { const c = fake.sent.at(-1)!; return JSON.stringify(await env.click(bob, c.id, button(c.card, 'pg_ok')!)); };
  const live = (name: string) => store.pageByName(GROUP, name)!;
  const pub = async (name: string, json: object) => { assert.equal((await publish(name, json)).status, 'awaiting'); await confirm(); assert.equal(live(name).status, 'active'); };
  try {
    await pub('c', { embeddable: true });
    await pub('b', { embeddable: true, embeds: [{ page: 'c' }] });
    // On top of one that shows others: refused at once, nothing is kept.
    let r = await publish('a', { embeds: [{ page: 'b' }, { page: live('b').id, key: 'again' }] });
    assert.equal(r.error, 'bad_page'); assert.equal(r.message.match(/里引用了别的报表/g).length, 1);
    assert.equal(store.pageByName(GROUP, 'a'), undefined);
    await pub('a', { embeds: [{ page: 'c' }] });

    // Under one that is shown itself.
    await pub('d', { embeddable: true });
    r = await publish('c', { embeddable: true, embeds: [{ page: 'd' }] });
    assert.match(r.message, /已经被别的报表引用/); assert.equal(live('c').dev, null);
    assert.equal((await publish('c', { embeds: [{ page: 'd' }] })).status, 'dev_saved', 'no longer shown there itself');

    // It became so while a confirmation was waiting: checked again then.
    assert.equal((await publish('e', { embeds: [{ page: 'd' }] })).status, 'awaiting');
    const waiting = fake.sent.at(-1)!;
    await pub('d', { embeddable: true, embeds: [{ page: 'c' }] });
    assert.match(JSON.stringify(await env.click(bob, waiting.id, button(waiting.card, 'pg_ok')!)), /「d」里引用了别的报表/);
    assert.notEqual(live('e').status, 'active');

    // Going back to a version is no way round it.
    await pub('f', { embeds: [{ page: 'b' }].slice(1) });
    await pub('g', { embeddable: true, embeds: [{ page: 'c' }] });
    const before = live('g').version;
    await pub('g', { embeddable: true });
    await pub('f', { embeds: [{ page: 'g' }] });
    assert.throws(() => env.amber.bot.pages.rollback(live('g').id, bob.unionId, before), /不能回到这个版本.*已经被别的报表引用/);
  } finally { await env.close(); }
});
