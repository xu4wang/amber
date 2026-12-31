// 权限总览: who may open which reports and how, every change of it, and taking someone off several reports at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listVersion } from './env.ts';
import { setup } from './page-env.ts';
import { accessEvents } from '../src/access-log.ts';

test('changes are worked out from the lists as they were after each', () => {
  const r = (at: number, d: object, actor: string | null = 'on_o') => ({ at, actor, detail: JSON.stringify({ id: 'p', ...d }) });
  const got = accessEvents([
    r(1, { access: 'people', members: ['a', 'b'] }), r(2, { access: 'people', members: ['a', 'b', 'c'], request: 'R1' }, null),
    { at: 3, actor: null, detail: 'broken' }, r(4, { access: 'people', members: ['a', 'c'], reason: '转岗' }),
    r(5, { access: 'group', members: ['a', 'c'] }), r(6, { access: 'owner', members: ['a', 'c'] }),
  ]).map(e => [e.at, e.kind, e.person, e.by, e.request ?? e.reason ?? '']);
  assert.deepEqual(got, [[1, 'add', 'a', 'on_o', ''], [1, 'add', 'b', 'on_o', ''], [2, 'add', 'c', null, 'R1'], [4, 'remove', 'b', 'on_o', '转岗'],
    [5, 'add', null, 'on_o', ''], [6, 'remove', 'a', 'on_o', ''], [6, 'remove', 'c', 'on_o', ''], [6, 'remove', null, 'on_o', '']]);
});

test('权限总览: an admin sees everyone, a creator their own reports, and people are taken off with a reason', async () => {
  const s = await setup(), { env, bob, carol, login, post, get } = s, { alice } = env;   // alice: admin
  const see = async (c: string) => JSON.parse((await get(c, '/web/api/access')).text);
  try {
    const ids: string[] = [];
    for (const name of ['r1', 'r2']) { await s.publish('<h1>x</h1>', {}, name); await s.confirm(); ids.push(env.amber.store.listPages().find(p => p.name === name)!.id); }
    const [aliceC, bobC, carolC] = [await login(alice), await login(bob), await login(carol)];
    for (const [id, m] of [[ids[0], [carol.unionId]], [ids[1], [carol.unionId, alice.unionId]]] as const)
      assert.equal((await post(bobC, `/web/api/pages/${id}/access`, { version: listVersion(env, `/web/api/pages/${id}/access`), access: 'people', members: m })).body.ok, true);
    assert.ok((await s.open(carolC, `/p/${ids[0]}/`)).data);

    for (const c of [aliceC, bobC]) {
      const o = await see(c), who = o.people.find((p: any) => p.id === carol.unionId);
      assert.deepEqual(who.pages.map((p: any) => [p.title, p.own, p.byOwner, p.open, p.request]).sort(), [['r1', false, true, true, false], ['r2', false, true, true, false]]);
      assert.ok(who.pages.find((p: any) => p.title === 'r1').lastOpen); assert.equal(who.pages.find((p: any) => p.title === 'r2').lastOpen, null);
      assert.equal(o.people.find((p: any) => p.id === bob.unionId).pages.every((p: any) => p.own), true);
      assert.equal(o.log.length, 3);
    }
    const c0 = await see(carolC);
    // Someone it is only shared with: themselves, and nobody else on the same list.
    assert.deepEqual(c0.people.map((p: any) => [p.id, p.pages.map((x: any) => [x.title, x.own, x.canTakeOff]).sort()]), [[carol.unionId, [['r1', false, false], ['r2', false, false]]]]);
    assert.deepEqual(c0.log.map((e: any) => e.personId), [carol.unionId, carol.unionId]);
    assert.equal(JSON.stringify(c0).includes(alice.unionId), false);
    assert.ok(c0.people[0].pages.every((x: any) => x.ownerId === bob.unionId));

    const off = (c: string, pages: string[], person = carol.unionId) => post(c, '/web/api/access/remove', { items: pages.map(page => ({ page, person })), reason: ' 转岗 ' });
    assert.equal((await off(carolC, ids)).body.error, 'forbidden');
    assert.equal((await off(aliceC, [ids[0], ids[0], 'ffffffff'])).body.error, 'not_found');
    assert.equal((await off(aliceC, [ids[0]], alice.unionId)).body.error, 'conflict', 'not on that list: nothing is changed');
    assert.equal(env.amber.store.getPage(ids[0])!.members.length, 1);
    // An admin, on reports that are not theirs.
    const done = await off(aliceC, ids);
    assert.deepEqual([done.body.ok, done.body.told], [true, 1], JSON.stringify(done.body));
    const p0 = env.amber.store.getPage(ids[0])!, p1 = env.amber.store.getPage(ids[1])!;
    assert.deepEqual([p0.access, p0.members, p1.access, p1.members], ['owner', [], 'people', [alice.unionId]]);
    assert.equal((await s.open(carolC, `/p/${ids[0]}/`)).data, null, 'she can no longer open it');
    assert.equal(env.amber.store.getPage(ids[0])!.members.includes(carol.unionId), false);
    assert.equal(env.amber.store.unreadMessages(carol.unionId), 2);
    assert.deepEqual((await see(carolC)).people, [], 'taken off: gone from what she sees');
    const o = await see(bobC);
    assert.equal(o.people.some((p: any) => p.id === carol.unionId), false);
    assert.deepEqual(o.log.slice(0, 2).map((e: any) => [e.kind, e.personId, e.reason]), [['remove', carol.unionId, '转岗'], ['remove', carol.unionId, '转岗']]);
    // Taking off is all an admin may do here: the list itself stays the creator's to set.
    assert.equal((await post(aliceC, `/web/api/pages/${ids[1]}/access`, { version: listVersion(env, `/web/api/pages/${ids[1]}/access`), access: 'people', members: [carol.unionId] })).body.error, 'forbidden');
  } finally { await env.close?.(); }
});
