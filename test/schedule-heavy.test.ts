// Schedules that run more than once an hour and take long: the admins get a list once a week (12-30).
// Also: an app approved with schedulable = false can be scheduled now, with its approved hash unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, activate, script, GROUP } from './env.ts';
import { FakeFeishu } from './fake-feishu.ts';
import { computeSpecHash } from '../src/db.ts';
import { nextRun, defaultTz } from '../src/schedule-rule.ts';

const DAY = 86400_000;

test('once a week the admins are told about frequent schedules that take long; nothing is paused', async () => {
  const env = await makeEnv();
  try {
    const { store, bot } = env.amber;
    await bot.resolveAdmins();
    const id = await activate(env, { chatId: GROUP, chatType: 'group', name: '占位', params: [], script: script('print(1)') }, env.bob);
    const db = (store as any).db, now = Date.now();
    const add = (name: string, rule: any, secs: number, ago = DAY) => {
      const c = store.insertCommand({ ...store.getCommand(id)!, name, line: name, options: { confirm: false, schedulable: false } });
      assert.equal(computeSpecHash(store.getCommand(c.id)!), c.specHash);
      const s = store.insertSchedule({ commandId: c.id, specHash: c.specHash, chatId: GROUP, chatType: 'group', replyTo: null, inThread: false, creatorUnionId: env.bob.unionId, creatorOpenId: null, args: {}, rule, nextRunAt: now + 90 * DAY, requestedBy: 'test' });
      for (const [i, d] of [-5, 5].entries()) db.prepare('INSERT INTO runs (id, command_id, spec_hash, channel, caller_union_id, chat_id, args_json, status, started_at, finished_at, schedule_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(`${s.id}-${i}`, c.id, c.specHash, 'schedule', env.bob.unionId, GROUP, '{}', 'ok', now - ago, now - ago + (secs + d) * 1000, s.id);
      return s.id;
    };
    const every = (n: number) => ({ kind: 'minutely', every: n, tz: 'Asia/Shanghai' });
    const heavy5 = add('五分钟很久', every(5), 40), heavy30 = add('半小时更久', every(30), 90);
    add('五分钟很快', every(5), 10);
    add('每小时很久', { kind: 'hourly', every: 1, minute: 0, tz: 'Asia/Shanghai' }, 200);
    add('以前很久', every(5), 200, 20 * DAY);
    store.updateSchedule(add('暂停了', every(5), 200), { status: 'paused' });
    assert.deepEqual(bot.scheduler.heavy(now).map(x => x.s.id), [heavy5, heavy30], 'the one that runs the larger part of the time first');

    const cards = () => env.fake.sent.filter(m => FakeFeishu.text(m.card).includes('不到 1 小时跑一次'));
    const settle = () => new Promise(r => setTimeout(r, 50));
    await bot.scheduler.tick(now); await settle();
    assert.equal(cards().length, 0, 'just installed: waits for Monday');
    const monday = nextRun({ kind: 'weekly', weekday: 1, time: '10:00', tz: defaultTz() }, now);
    db.prepare('UPDATE runs SET started_at = started_at + ?, finished_at = finished_at + ? WHERE started_at > ?').run(monday - now, monday - now, now - 2 * DAY);
    await bot.scheduler.tick(monday - 1000); await settle();
    assert.equal(cards().length, 0);
    await bot.scheduler.tick(monday + 1000); await env.waitFor(() => cards().length || undefined);
    await bot.scheduler.tick(monday + 31_000); await settle();
    assert.equal(cards().length, 1, 'once');
    assert.equal(cards()[0].to.unionId, env.alice.unionId);
    const text = FakeFeishu.text(cards()[0].card);
    assert.match(text, /下面 2 个/); assert.match(text, /五分钟很久.*每 5 分钟.*平均每次 40 秒/); assert.match(text, /半小时更久/);
    assert.doesNotMatch(text, /五分钟很快|每小时很久|以前很久|暂停了/);
    assert.equal(store.getSchedule(heavy5)!.status, 'active');
  } finally { await env.close(); }
});

test('an app approved with schedulable = false can be scheduled as it is; one that asks for a confirmation cannot', async () => {
  const env = await makeEnv();
  try {
    const { store, bot } = env.amber;
    const base = store.getCommand(await activate(env, { chatId: GROUP, chatType: 'group', name: '占位', params: [], script: script('print("到点了")') }, env.bob))!;
    const mk = (name: string, confirm: boolean) => store.insertCommand({ ...base, name, line: name, options: { confirm, schedulable: false } });
    const create = (cmd: any) => bot.scheduler.create({ cmd, chatId: GROUP, chatType: 'group', replyTo: null, inThread: false, creator: { unionId: env.bob.unionId, openId: env.bob.openId, chatId: GROUP, chatType: 'group', channel: 'web' }, args: {}, rule: { kind: 'daily', time: '09:00', tz: 'Asia/Shanghai' }, requestedBy: 'test', via: {} });
    const s = await create(store.getCommand(mk('旧应用', false).id)!);
    await bot.scheduler.runOnce(s, false);
    assert.equal(store.getSchedule(s.id)!.lastStatus, 'ok');
    assert.equal(store.getSchedule(s.id)!.status, 'active');
    await assert.rejects(create(store.getCommand(mk('要确认', true).id)!), /不能定时/);
  } finally { await env.close(); }
});
