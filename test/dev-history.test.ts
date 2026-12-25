// The 开发版s of a page or an app are kept like the versions that were live; its owner goes back to one, for themselves
// alone. An agent goes on from the current version: an upload made from another one is refused (src/base.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activate, button, script, GROUP, listVersion } from './env.ts';
import { setup } from './page-env.ts';

const scope = `group:${GROUP}`;

test('page: 开发版s are kept, compared and gone back to; others see nothing of it', async () => {
  const { env, bob, carol, login, post, get, publish, confirm, open } = await setup();
  try {
    await publish('v1'); await confirm();
    const id = env.amber.store.pageByName(GROUP, 'report')!.id, url = `/p/${id}/`, api = `/web/api/pages/${id}`;
    const bobC = await login(bob), carolC = await login(carol);
    await post(bobC, `${api}/access`, { version: listVersion(env, `${api}/access`), access: 'group' });
    const vers = async () => JSON.parse((await get(bobC, `${api}/versions`)).text);
    const devs = async () => (await vers()).devs.map((d: any) => [d.no, d.current, d.published ?? null]);
    assert.deepEqual(await devs(), []);
    assert.match((await publish('a')).message, /开发版 1/);
    await publish('b');
    const c = await publish('c');
    assert.deepEqual(await devs(), [[3, true, null], [2, false, null], [1, false, null]]);

    // Only the owner, and only their view changes.
    assert.equal((await post(carolC, `${api}/rollback`, { dev: 1 })).status, 403);
    assert.deepEqual((await post(bobC, `${api}/rollback`, { dev: 1 })).body, { ok: true, dev: 1 });
    assert.equal((await open(bobC, url + 'dev/')).html, 'a');
    assert.equal((await open(carolC, url)).html, 'v1');
    assert.equal((await post(bobC, `${api}/rollback`, { dev: 1 })).status, 400);
    assert.equal((await post(bobC, `${api}/rollback`, { dev: 9 })).status, 404);
    assert.match((await post(bobC, `${api}/publish`, { version: c.version })).body.message, /又更新了/, 'not the one looked at');
    const cmp = async (from: string, to: string) => JSON.parse((await get(bobC, `${api}/compare?from=${from}&to=${to}`)).text);
    assert.deepEqual((await cmp('1', 'd3')).files.map((f: any) => f.path), ['index.html']);
    assert.equal((await cmp('d2', 'd9')).error, 'not_found');

    // The next upload gets a new number. Published, the 开发版s stay, and one of them can be taken up again.
    const d = await publish('d');
    assert.deepEqual((await devs())[0], [4, true, null]);
    assert.equal((await post(bobC, `${api}/publish`, { version: d.version })).body.ok, true);
    assert.deepEqual(await devs(), [[4, false, d.version], [3, false, null], [2, false, null], [1, false, null]]);
    assert.equal((await post(bobC, `${api}/rollback`, { dev: 2 })).body.dev, 2);
    assert.equal((await open(bobC, url + 'dev/')).html, 'b');
    assert.equal((await open(carolC, url)).html, 'd');
    // Going back to the one that is live: no 开发版 any more.
    assert.equal((await post(bobC, `${api}/rollback`, { dev: 4 })).body.dev, null);
    assert.equal(env.amber.store.getPage(id)!.dev, null);
    // A month is kept, ten at least, files included.
    const p = env.amber.store.getPage(id)!;
    env.amber.store.setPageDevs(id, p.devs.map(x => ({ ...x, at: x.at - 31 * 86400_000 })));
    for (let i = 0; i < 9; i++) await publish(`n${i}`);
    assert.deepEqual((await devs()).map((x: any) => x[0]), [13, 12, 11, 10, 9, 8, 7, 6, 5, 4]);
    assert.equal(readdirSync(join(env.cfg.dataDir, 'pages', id)).length, new Set([...env.amber.store.getPage(id)!.devs, ...env.amber.store.getPage(id)!.history].map(x => x.version)).size);
  } finally { await env.close(); }
});

test('page: a 开发版 from before they were numbered is the first', async () => {
  const { env, bob, login, post, get, publish, confirm } = await setup();
  try {
    await publish('v1'); await confirm();
    const id = env.amber.store.pageByName(GROUP, 'report')!.id, api = `/web/api/pages/${id}`, bobC = await login(bob);
    await post(bobC, `${api}/access`, { version: listVersion(env, `${api}/access`), access: 'group' });
    await publish('a');
    const { n, hash, ...old } = env.amber.store.getPage(id)!.dev!;
    (env.amber.store as any).db.prepare('UPDATE pages SET dev_json = ?, devs_json = NULL WHERE id = ?').run(JSON.stringify(old), id);
    await publish('b');
    assert.deepEqual(JSON.parse((await get(bobC, `${api}/versions`)).text).devs.map((d: any) => [d.no, d.current]), [[2, true], [1, false]]);
  } finally { await env.close(); }
});

async function app() {
  const s = await setup({ selfUse: { services: [] } }), { env, bob } = s, store = env.amber.store;
  const save = async (code: string, name = '数') => {
    const r = await env.submit({ chatId: GROUP, chatType: 'group', name, params: [], script: script(code), claimer: bob.email });
    assert.equal(r.ok, true, JSON.stringify(r));
    await env.click(bob, r.claimMessageId, { a: 'claim_try', c: r.id });
    await env.waitFor(() => button(env.fake.cardOf(r.claimMessageId), 'claim_submit'));
    await env.click(bob, r.claimMessageId, { a: 'claim_self', c: r.id });
    return r.id as string;
  };
  const v1 = await activate(env, { chatId: GROUP, chatType: 'group', name: '数', params: [], script: script('print("一")'), options: {} }, bob);
  await s.publish('p', { apps: ['数'] }); await s.confirm();
  const pg = `/web/api/pages/${store.pageByName(GROUP, 'report')!.id}`, bobC = await s.login(bob), carolC = await s.login(s.carol);
  await s.post(bobC, `${pg}/access`, { version: listVersion(env, `${pg}/access`), access: 'group' });   // others use it now
  const vers = async (id = v1) => JSON.parse((await s.get(bobC, `/web/api/commands/${id}/versions?scope=${scope}`)).text);
  const back = (dev: number, id = v1, c = bobC) => s.post(c, `/web/api/commands/${id}/rollback`, { scope, dev });
  const run = async (dev: boolean, c = bobC) => (await s.post(c, `${pg}/run`, { app: '数', dev })).body.markdown;
  return { ...s, store, save, v1, pg, bobC, carolC, vers, back, run };
}

test('app: going back to a 开发版 changes what its creator runs, and publishing it still takes a review', async () => {
  const t = await app(), { env, store } = t;
  try {
    const a = await t.save('print("甲")'), b = await t.save('print("乙")');
    const devs = async (id?: string) => (await t.vers(id)).devs.map((d: any) => [d.no, d.current, d.published ?? null]);
    assert.deepEqual(await devs(), [[2, true, null], [1, false, null]]);
    assert.notEqual((await t.back(1, t.v1, t.carolC)).status, 200);
    const r = (await t.back(1)).body;
    assert.deepEqual([r.ok, r.dev, r.commandId], [true, 1, t.v1]);
    assert.match(await t.run(true), /甲/);
    assert.match(await t.run(false, t.carolC), /一/);
    assert.deepEqual(await devs(), [[2, false, null], [1, true, null]], 'the same number, not a third one');
    const cur = store.devVersions(t.bob.unionId)[0];
    assert.notEqual(cur.id, a);
    assert.equal(store.getCommand(b)!.status, 'rejected');
    assert.deepEqual(JSON.parse((await t.get(t.bobC, `/web/api/commands/${t.v1}/compare?from=1&to=d2&scope=${scope}`)).text).files.map((f: any) => f.path), ['代码']);

    // Under review it cannot be swapped. Passed, it is live and still in the list.
    assert.equal((await t.post(t.bobC, `/web/api/commands/${cur.id}/submit`, { scope })).body.ok, true);
    assert.equal((await t.vers()).devs[1].state, 'pending');
    assert.equal((await t.back(2)).body.error, 'in_review');
    const inst = store.getReview(cur.id).instance!;
    env.fake.decide(inst, Object.fromEntries(env.fake.approvals.get(inst)!.tasks.map((x: any) => [x.open_id, 'APPROVED'])));
    await env.amber.bot.onApprovalEvent(inst);
    assert.match(await t.run(false, t.carolC), /甲/);
    assert.deepEqual(await devs(cur.id), [[2, false, null], [1, false, 2]]);
    assert.match((await t.back(1, cur.id)).body.message, /现在的生产版/);
    // Opened as its 开发版: the answer names the one now in use.
    const two = (await t.back(2, cur.id)).body;
    assert.equal(two.commandId, cur.id);
    const dev2 = store.devVersions(t.bob.unionId)[0].id;
    await t.save('print("丙")');
    const dev3 = store.devVersions(t.bob.unionId)[0].id;
    assert.notEqual(dev3, dev2);
    const from = (await t.back(2, dev3)).body;
    assert.equal(from.commandId, store.devVersions(t.bob.unionId)[0].id);
    assert.equal(store.devVersions(t.bob.unionId).length, 1);
    // Dropped: it can be found again.
    await t.post(t.bobC, `/web/api/commands/${from.commandId}/drop`, { scope });
    assert.equal(store.devVersions(t.bob.unionId).length, 0);
    assert.equal((await t.back(3, cur.id)).body.ok, true);
    assert.match(await t.run(true), /丙/);
  } finally { await env.close(); }
});

test('amber CLI: goes on from the current version, and never brings back what the user went back from', async () => {
  const t = await app(), { env, bob, store } = t;
  const home = mkdtempSync(join(tmpdir(), 'amber-keep-'));
  try {
    const cli = (...args: string[]) => new Promise<{ code: number; out: string }>(done => {
      const p = spawn('python3', [join(import.meta.dirname, '..', 'client', 'amber'), ...args, '--chat', GROUP, '--user', bob.email], { env: { PATH: process.env.PATH!, HOME: home, CLAUDE_CONFIG_DIR: join(home, 'cc'), AMBER_URL: `http://127.0.0.1:${env.apiPort}` } });
      let o = ''; p.stdout.on('data', d => { o += d; }); p.stderr.on('data', d => { o += d; });
      p.on('close', code => done({ code: code!, out: o }));
    });
    const dir = (n: string) => join(home, n);
    const draft = (d: string, code: string) => { mkdirSync(dir(d), { recursive: true }); writeFileSync(join(dir(d), 'app.json'), JSON.stringify({ name: '数', params: [], script: { kind: 'script', lang: 'python', codeFile: 'x.py' } })); writeFileSync(join(dir(d), 'x.py'), code); };
    const submit = async (d: string, ...more: string[]) => {
      const r = await cli('submit', join(dir(d), 'app.json'), ...more);
      const c = store.listAll().find(x => x.name === '数' && x.status === 'draft');
      if (c) { const m = store.getMeta(c.id).claimMessageId!; await env.click(bob, m, { a: 'claim_try', c: c.id }); await env.waitFor(() => button(env.fake.cardOf(m), 'claim_submit')); await env.click(bob, m, { a: 'claim_self', c: c.id }); }
      return r;
    };
    // Never submitted from here: accepted as before, since nobody went back. No copy of the live one on this machine.
    let r = await cli('current', '数', '--out', dir('none'));
    assert.equal(r.code, 1); assert.match(r.out, /V1.*没有留这一版/s);
    draft('w', 'print("甲")'); r = await submit('w'); assert.equal(r.code, 0, r.out);
    draft('w', 'print("乙")'); r = await submit('w'); assert.equal(r.code, 0, r.out);

    // The user goes back on the website: the files in w are not the current version any more.
    assert.equal((await t.back(1)).body.ok, true);
    draft('w', 'print("乙2")'); r = await submit('w');
    assert.equal(r.code, 1); assert.match(r.out, /stale_base/); assert.match(r.out, /开发版 1/);
    draft('fresh', 'print("乙3")'); r = await submit('fresh');
    assert.match(r.out, /base_required/, 'an agent that cannot say is asked too');
    r = await cli('current', '数', '--out', dir('n')); assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(join(dir('n'), 'app.py'), 'utf8'), 'print("甲")');
    assert.match((await cli('current', '数', '--out', dir('n'))).out, /直接在上面改/);
    assert.match((await cli('current', '数', '--out', dir('w'))).out, /不是空目录/);
    writeFileSync(join(dir('n'), 'app.py'), 'print("甲2")');
    r = await submit('n'); assert.equal(r.code, 0, r.out);
    assert.match(await t.run(true), /甲2/);
    // The user agreed to replace it.
    r = await submit('w', '--replace'); assert.equal(r.code, 0, r.out);
    assert.match(await t.run(true), /乙2/);
    // A submission that never took effect counts as the version it was made from.
    writeFileSync(join(dir('w'), 'x.py'), 'print("丁")');
    r = await cli('submit', join(dir('w'), 'app.json')); assert.equal(r.code, 0, r.out);
    const c = store.listAll().find(x => x.name === '数' && x.status === 'draft')!;
    await env.click(bob, store.getMeta(c.id).claimMessageId!, { a: 'claim_drop', c: c.id });
    writeFileSync(join(dir('w'), 'x.py'), 'print("丁2")');
    r = await submit('w'); assert.equal(r.code, 0, r.out);
    // Kept privately, and nothing but the number and the hash comes from Amber.
    assert.equal(statSync(join(home, 'cc', 'amber-versions')).mode & 0o077, 0);
    const said = JSON.parse((await cli('current', '数', '--json')).out);
    assert.deepEqual(Object.keys(said).sort(), ['at', 'by', 'dev', 'hash', 'ok', 'version']);

    // Pages, the same.
    mkdirSync(join(dir('pg'), 'js'), { recursive: true });
    const page = (html: string) => { writeFileSync(join(dir('pg'), 'index.html'), html); writeFileSync(join(dir('pg'), 'js', 'a.js'), '1'); writeFileSync(join(dir('pg'), 'amber.json'), '{"apps":["数"]}'); return cli('page', 'publish', dir('pg'), '--name', 'report'); };
    r = await page('一'); assert.match(r.out, /开发版 1/);
    r = await page('二'); assert.match(r.out, /开发版 2/);
    assert.equal((await t.post(t.bobC, `${t.pg}/rollback`, { dev: 1 })).body.ok, true);
    r = await page('三'); assert.equal(r.code, 1); assert.match(r.out, /stale_base/);
    r = await cli('page', 'current', 'report', '--out', dir('pg2')); assert.equal(r.code, 0, r.out);
    assert.deepEqual([readFileSync(join(dir('pg2'), 'index.html'), 'utf8'), readFileSync(join(dir('pg2'), 'js', 'a.js'), 'utf8')], ['一', '1']);
    writeFileSync(join(dir('pg2'), 'index.html'), '四');
    r = await cli('page', 'publish', dir('pg2'), '--name', 'report'); assert.match(r.out, /开发版 3/);
  } finally { rmSync(home, { recursive: true, force: true }); await env.close(); }
});
