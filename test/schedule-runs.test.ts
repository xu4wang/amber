// 执行记录 of a schedule: every run, a page at a time; for its creator and admins, what a run gave for the creator only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, urlButton, GROUP } from './env.ts';

test('执行记录: pages, filter and totals; the creator and admins see them, only the creator what a run gave', async () => {
  const env = await makeEnv();
  const { fake, alice, bob, carol } = env, { store } = env.amber;   // alice: admin; bob: the creator
  const web = `http://127.0.0.1:${env.webPort}`;
  const login = async (u: any) => { await env.dm(u, '登录'); return (await fetch(urlButton(fake.sent.at(-1)!.card)!, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]; };
  const get = async (cookie: string, path: string) => { const r = await fetch(web + path, { headers: { cookie } }); return { status: r.status, body: await r.json() as any }; };
  try {
    const sch = (creator: any) => store.insertSchedule({ commandId: 'c1', specHash: 'h', chatId: GROUP, chatType: 'group', replyTo: null, inThread: false, creatorUnionId: creator.unionId, creatorOpenId: null, args: {}, rule: { kind: 'daily', time: '09:00', tz: 'Asia/Bangkok' }, nextRunAt: Date.now() + 3600_000, requestedBy: null } as any);
    const s = sch(bob), other = sch(bob);
    const run = (id: string, ok: boolean) => {
      const r = store.startRun({ commandId: 'c1', specHash: 'h', channel: 'schedule', callerUnionId: bob.unionId, chatId: GROUP, args: {} });
      store.finishRun(r, ok ? 'ok' : 'failed', ok ? '结果' : null, ok ? null : '查询超时\nTraceback: 内部细节');
      store.setRunSchedule(r, id);
      return r;
    };
    const ids = Array.from({ length: 23 }, (_, i) => run(s.id, i % 10 !== 0));   // 3 failed
    run(other.id, true);
    const bobC = await login(bob), aliceC = await login(alice), carolC = await login(carol), path = `/web/api/schedules/${s.id}/runs`;

    const one = (await get(bobC, path)).body, two = (await get(bobC, path + '?page=2')).body;
    assert.deepEqual([one.total, one.size, one.runs.length, two.runs.length], [23, 20, 20, 3]);
    assert.deepEqual([one.usage.runs, one.usage.ok, one.usage.failed], [23, 20, 3]);
    assert.deepEqual([...one.runs, ...two.runs].map((r: any) => r.id).sort(), [...ids].sort(), 'each run once, none of another schedule');
    assert.equal((await get(bobC, path + '?page=99')).body.page, 2);

    const bad = (await get(bobC, path + '?status=failed')).body;
    assert.deepEqual([bad.total, bad.runs.length, bad.runs[0].error], [3, 3, '查询超时']);

    const seen = await get(aliceC, path);
    assert.equal(seen.body.total, 23, 'an admin');
    assert.ok(!JSON.stringify(seen.body).includes('结果'), 'without what it gave');
    assert.equal((await get(aliceC, `/web/api/runs/${ids[1]}`)).status, 404);
    assert.equal((await get(bobC, `/web/api/runs/${ids[1]}`)).body.markdown, '结果');
    assert.equal((await get(carolC, path)).status, 404);
  } finally { await env.close?.(); }
});
