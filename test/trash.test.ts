// The recycle bin: what goes in, who can bring it back, and what is really gone after 30 days.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { script, GROUP, listVersion } from './env.ts';
import { setup } from './page-env.ts';

const DAY = 24 * 3600_000, scope = 'group:' + GROUP;
const world = async () => {
  const s = await setup(), store = s.env.amber.store, trash = s.env.amber.bot.trash;
  const bin = async (cookie: string) => JSON.parse((await s.get(cookie, '/web/api/overview')).text).trash as any[];
  const app = async (name = '日报') => store.insertCommand({ scopeType: 'group', chatId: GROUP, ownerUnionId: s.bob.unionId, name, description: '', params: [{ name: 'repo', label: '仓库', type: 'string', source: 'config' } as any],
    script: { ...script('print(1)'), secrets: ['TOKEN'] } as any, status: 'active', options: { schedulable: true } } as any).id;
  return { ...s, store, trash, bin, app };
};

test('an app: settings come back, secrets do not, schedules stay paused', async () => {
  const { env, bob, carol, store, bin, app, login, post } = await world();
  try {
    const id = await app(), B = await login(bob), C = await login(carol);
    store.putConfig(GROUP, '日报', 'repo', 'team/x', bob.unionId);
    assert.equal((await post(B, `/web/api/commands/${id}/secrets`, { scope, name: 'TOKEN', value: 'abcdefgh1234' })).body.ok, true);
    await post(B, `/web/api/commands/${id}/folder`, { scope, folder: '财务' });
    const sch = await env.amber.bot.scheduler.create({ cmd: store.getCommand(id)!, chatId: GROUP, chatType: 'group', replyTo: null, inThread: false,
      creator: { unionId: bob.unionId, openId: bob.openId, chatId: GROUP, chatType: 'group', channel: 'web' }, args: {}, rule: { kind: 'daily', time: '09:00', tz: 'Asia/Shanghai' }, requestedBy: 'test', via: {} });
    assert.equal((await post(B, `/web/api/commands/${id}/retire`, { scope, confirm: true })).body.ok, true);
    const [t] = await bin(B);
    assert.deepEqual([t.kind, t.id, t.folder, t.may, t.owner, t.by], ['app', id, '财务', true, null, null]);
    assert.deepEqual(await bin(C), [], 'not hers');
    assert.equal((await post(C, `/web/api/trash/app/${id}/restore`, {})).status, 404);
    assert.deepEqual(store.configRows(GROUP, '日报'), [], 'a new app of this name starts clean');

    assert.equal((await post(B, `/web/api/trash/app/${id}/restore`, {})).body.ok, true);
    assert.equal(store.getCommand(id)!.status, 'active');
    assert.equal(store.configRows(GROUP, '日报')[0].value, 'team/x');
    assert.equal(store.folderOf(GROUP, 'line:日报'), '财务');
    assert.equal((await post(B, '/web/api/run', { scope, commandId: id, args: {} })).body.ok, false, 'the secret has to be entered again');
    assert.equal(store.getSchedule(sch.id)!.status, 'paused');
    assert.equal((await post(B, `/web/api/schedules/${sch.id}/resume`, {})).body.ok, true);
    assert.deepEqual(await bin(B), []);
    assert.equal((await post(B, `/web/api/trash/app/${id}/restore`, {})).status, 404, 'once');
  } finally { await env.close(); }
});

test('an app: not over another of the same name; what an admin took down only an admin brings back', async () => {
  const { env, bob, store, bin, app, login, post } = await world();
  try {
    const B = await login(bob), A = await login(env.alice), old = await app();
    await post(B, `/web/api/commands/${old}/retire`, { scope, confirm: true });
    const now = await app();
    const r = await post(B, `/web/api/trash/app/${old}/restore`, {});
    assert.equal(r.body.error, 'name_taken');
    assert.equal(store.getCommand(old)!.status, 'retired');
    assert.equal((await bin(B)).length, 1, 'still there');

    await post(A, `/web/api/commands/${now}/retire`, { scope, confirm: true });
    assert.equal((await bin(B)).find(t => t.id === now).may, false);
    for (const op of ['restore', 'purge']) assert.equal((await post(B, `/web/api/trash/app/${now}/${op}`, { confirm: true })).status, 403, op);
    assert.equal((await post(A, `/web/api/trash/app/${now}/restore`, {})).body.ok, true);
    assert.equal(store.getCommand(now)!.status, 'active');
    assert.equal((await post(B, `/web/api/trash/app/${old}/purge`, {})).body.error, 'needs_confirm');
    assert.equal((await post(B, `/web/api/trash/app/${old}/purge`, { confirm: true })).body.ok, true);
    assert.deepEqual([await bin(B), store.getCommand(now)!.status], [[], 'active']);
  } finally { await env.close(); }
});

test('someone who left the group cannot bring their app back', async () => {
  const { env, bob, store, app, login, post, trash } = await world();
  try {
    const id = await app(), B = await login(bob);
    await post(B, `/web/api/commands/${id}/retire`, { scope, confirm: true });
    (trash as any).deps = { ...(trash as any).deps, isMember: async () => false };
    assert.equal((await post(B, `/web/api/trash/app/${id}/restore`, {})).status, 403);
    assert.equal(store.getCommand(id)!.status, 'retired');
  } finally { await env.close(); }
});

test('a page: its link dies at once and works again after coming back; after 30 days it is gone', async () => {
  const { env, bob, carol, store, trash, bin, login, post, publish, confirm, open } = await world();
  try {
    const B = await login(bob), C = await login(carol);
    const pub = await publish('<p>第一版</p>'); await confirm();
    const id = store.listPages()[0].id;
    await post(B, `/web/api/pages/${id}/access`, { version: listVersion(env, `/web/api/pages/${id}/access`), access: 'group' });
    assert.match((await open(C, `/p/${id}/`)).html, /第一版/, JSON.stringify(pub));
    const files = (env.amber.bot.pages as any).root + '/' + id;
    assert.equal((await post(B, `/web/api/pages/${id}/delete`, {})).body.ok, true);
    assert.equal((await open(C, `/p/${id}/`)).data, null);
    assert.equal((await open(B, `/p/${id}/`)).data, null);
    assert.deepEqual([(await bin(B)).map(t => t.kind), await bin(C), existsSync(files)], [['page'], [], true]);

    assert.equal((await post(B, `/web/api/trash/page/${id}/restore`, {})).body.ok, true);
    assert.match((await open(C, `/p/${id}/`)).html, /第一版/);

    await post(B, `/web/api/pages/${id}/delete`, {});
    assert.equal(trash.sweep(Date.now() + 29 * DAY), 0);
    assert.equal(existsSync(files), true);
    assert.equal(trash.sweep(Date.now() + 30 * DAY + 1000), 1);
    assert.deepEqual([existsSync(files), await bin(B)], [false, []]);
    assert.equal((await post(B, `/web/api/trash/page/${id}/restore`, {})).status, 404);
  } finally { await env.close(); }
});
