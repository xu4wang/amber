// A scheduled run whose script exits non-zero: what it printed goes to the chat too, on a card marked as failed
// (12-11, 康志平's list #11). Other failures (timeouts, refusals) stay private to the creator, as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, activate, script, GROUP } from './env.ts';
import { FakeFeishu } from './fake-feishu.ts';
import { executorHub } from '../src/engine.ts';

test('exit non-zero: output posted to the chat in red; the creator still hears privately; failures still count', async () => {
  const env = await makeEnv();
  try {
    const code = 'import json,sys\ninp=json.load(sys.stdin)\nprint("## 周报")\nprint("取数失败：审核明细超过 4MB")\nif not inp["trial"]: sys.exit(1)';
    const id = await activate(env, { chatId: GROUP, chatType: 'group', name: '周报', params: [], script: script(code), options: { schedulable: true } }, env.alice);
    const sch = env.amber.bot.scheduler;
    const s0 = await sch.create({ cmd: env.amber.store.getCommand(id)!, chatId: GROUP, chatType: 'group', replyTo: null, inThread: false,
      creator: { unionId: env.alice.unionId, openId: env.alice.openId, chatId: GROUP, chatType: 'group', channel: 'web' }, args: {}, rule: { kind: 'daily', time: '09:00', tz: 'Asia/Shanghai' }, requestedBy: 'test', via: {} });
    const inGroup = () => env.fake.sent.filter(m => m.to.chatId === GROUP && /⏰ 定时：周报/.test(FakeFeishu.text(m.card)));
    const before = inGroup().length;
    await sch.runOnce(env.amber.store.getSchedule(s0.id)!, false);
    const s = env.amber.store.getSchedule(s0.id)!;
    assert.equal(s.lastStatus, 'failed');
    assert.equal(s.failCount, 1, 'still a failure');
    const posted = inGroup().slice(before);
    assert.equal(posted.length, 1);
    const text = FakeFeishu.text(posted[0].card);
    assert.match(text, /运行失败/);
    assert.match(text, /取数失败：审核明细超过 4MB/);
    assert.match(text, /以下是脚本退出前打印的内容/, "the output itself, not only the error tail");
    assert.equal((posted[0].card as any).header.template, 'red');
    assert.ok(env.fake.sent.some(m => m.to.unionId === env.alice.unionId && /定时任务失败：周报/.test(FakeFeishu.text(m.card))), 'creator told privately');

    // An executor older than 12-11 sends no output with a failure: the card shows the error (it ends with the output's tail).
    const hub = executorHub()!;
    const real = hub.runLocal.bind(hub);
    (hub as any).runLocal = () => Promise.resolve({ ok: false, content: '', error: '执行端：脚本退出码 1：取数失败' });
    await sch.runOnce(env.amber.store.getSchedule(s0.id)!, false);
    const old = inGroup().at(-1)!;
    assert.match(FakeFeishu.text(old.card), /运行失败.{0,20}：执行端：脚本退出码 1：取数失败/);
    assert.doesNotMatch(FakeFeishu.text(old.card), /没有输出/);

    // Not an exit failure (timed out): private only, as before.
    const n = inGroup().length;
    (hub as any).runLocal = () => Promise.resolve({ ok: false, content: '', error: '运行超时或被终止' });
    await sch.runOnce(env.amber.store.getSchedule(s0.id)!, false);
    assert.equal(inGroup().length, n);
    (hub as any).runLocal = real;
  } finally { await env.close(); }
});
