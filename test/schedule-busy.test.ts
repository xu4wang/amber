// A schedule refused for too many runs at once (12-11: 数捞仔's reports start close together, its executor takes 4):
// the app did not run, so it is not the app failing. It waits and tries again; after a few tries this run is skipped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, activate, script, GROUP } from './env.ts';
import { FakeFeishu } from './fake-feishu.ts';
import { executorHub } from '../src/engine.ts';
import { SLOTS, getLimits } from '../src/limits.ts';
import { BUSY_RETRIES } from '../src/scheduler.ts';

test('busy: no failure, no pause; retried a few times, then skipped with one notice', async () => {
  const env = await makeEnv();
  try {
    const id = await activate(env, { chatId: GROUP, chatType: 'group', name: '周报', params: [], script: script('print("周报好了")'), options: { schedulable: true } }, env.alice);
    const sch = env.amber.bot.scheduler;
    sch.busyRetryMs = 50;
    const s0 = await sch.create({ cmd: env.amber.store.getCommand(id)!, chatId: GROUP, chatType: 'group', replyTo: null, inThread: false,
      creator: { unionId: env.alice.unionId, openId: env.alice.openId, chatId: GROUP, chatType: 'group', channel: 'web' }, args: {}, rule: { kind: 'daily', time: '09:00', tz: 'Asia/Shanghai' }, requestedBy: 'test', via: {} });
    const get = () => env.amber.store.getSchedule(s0.id)!;
    const notices = () => env.fake.sent.filter(m => m.to.unionId === env.alice.unionId && FakeFeishu.text(m.card).includes(`定时任务 ${s0.id}`));
    const audits = (a: string) => (env.amber.store as any).db.prepare('SELECT COUNT(*) n FROM audit WHERE action = ?').get(a).n as number;

    // 1. Alice already has as many runs going as she may: the run is refused, waits, and goes once there is room.
    const l = getLimits(env.amber.store);
    const held = Array.from({ length: l.maxConcurrentPerUser }, () => SLOTS.acquire(env.alice.unionId, undefined, l));
    await sch.runOnce(get(), false);
    assert.equal(get().lastStatus, 'busy_retry');
    assert.equal(get().failCount, 0);
    assert.equal(get().status, 'active');
    assert.equal(audits('schedule.busy_retry'), 1);
    held.forEach(f => f());
    await env.waitFor(() => get().lastStatus === 'ok');
    assert.equal(get().failCount, 0);
    assert.equal(notices().length, 0, 'nothing to tell: it ran, a little late');
    assert.match(FakeFeishu.text(env.fake.sent.at(-1)!.card), /周报好了/);

    // 2. The executor says it is busy every time: tried BUSY_RETRIES more times, then skipped and told once; never paused.
    const hub = executorHub()!;
    const real = hub.runLocal.bind(hub);
    let calls = 0;
    (hub as any).runLocal = () => { calls++; return Promise.resolve({ ok: false, content: '', error: '执行端：执行端繁忙（同时最多执行 4 个任务），这次没有执行' }); };
    await sch.runOnce(get(), false);
    await env.waitFor(() => get().lastStatus === 'busy_skipped', 5000);
    assert.equal(calls, BUSY_RETRIES + 1);
    assert.equal(get().failCount, 0);
    assert.equal(get().status, 'active');
    assert.equal(notices().length, 1);
    assert.match(FakeFeishu.text(notices()[0].card), /不算这个任务失败，不会因此暂停/);

    // 3. A script that merely prints the executor's words is an ordinary failure.
    (hub as any).runLocal = () => Promise.resolve({ ok: false, content: '', error: '脚本退出码 1：执行端：执行端繁忙' });
    await sch.runOnce(get(), false);
    assert.equal(get().lastStatus, 'failed');
    assert.equal(get().failCount, 1);

    // 4. The next due run replaces a waiting retry.
    (hub as any).runLocal = () => Promise.resolve({ ok: false, content: '', error: '执行端：执行端繁忙（同时最多执行 4 个任务），这次没有执行' });
    sch.busyRetryMs = 60_000;
    await sch.runOnce(get(), false);
    assert.equal(get().lastStatus, 'busy_retry');
    // Still busy at its next due time: it starts its own tries from the first.
    env.amber.store.updateSchedule(s0.id, { nextRunAt: Date.now() - 1000 });
    await sch.tick();
    await env.waitFor(() => (sch as any).busyRetry.get(s0.id)?.tries === 1 && audits('schedule.busy_retry') === BUSY_RETRIES + 3);
    (hub as any).runLocal = real;
    env.amber.store.updateSchedule(s0.id, { nextRunAt: Date.now() - 1000 });
    await sch.tick();
    await env.waitFor(() => get().lastStatus === 'ok');
    assert.equal((sch as any).busyRetry.size, 0, 'the waiting retry is gone');
  } finally { await env.close(); }
});
