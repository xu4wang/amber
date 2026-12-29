// How many due schedules run at once is an admin setting (it was fixed at 2: with more schedules, runs started minutes late).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './env.ts';
import { checkLimits, saveLimits, getLimits, DEFAULT_LIMITS, RUN_LIMITS_KEY, SLOTS } from '../src/limits.ts';

test('due runs: up to the set number at once, the rest wait in order; a change applies without a restart', async () => {
  const env = await makeEnv();
  try {
    const store = env.amber.store, sch = env.amber.bot.scheduler as any;
    const set = (n: number) => saveLimits(store, { ...getLimits(store), maxConcurrentScheduled: n });
    const started: number[] = [], finish: (() => void)[] = [];
    const add = (i: number) => sch.slot({ id: 's' + i, creatorUnionId: 'on_' + i, commandId: 'none' }, () => { started.push(i); return new Promise<void>(r => { finish[i] = r; }); });
    const settle = () => new Promise(r => setTimeout(r, 5));

    set(2);
    const all = [0, 1, 2, 3, 4, 5].map(add);
    await settle();
    assert.deepEqual(started, [0, 1]);
    finish[0](); await settle();
    assert.deepEqual(started, [0, 1, 2], 'one ends, the next in line starts');

    set(4);
    await sch.tick(0); await settle();
    assert.deepEqual(started, [0, 1, 2, 3, 4], 'raised: the waiting ones fill the new room');

    set(1);
    finish[1](); finish[2](); finish[3](); await settle();
    assert.deepEqual(started, [0, 1, 2, 3, 4], 'lowered: nothing new until fewer are running');
    finish[4](); await settle();
    assert.deepEqual(started, [0, 1, 2, 3, 4, 5]);

    finish[5](); await Promise.all(all);
    await assert.rejects(sch.slot({ id: 'x', creatorUnionId: 'on_x', commandId: 'none' }, async () => { throw new Error('x'); }));
    assert.equal(sch.active, 0, 'a run that throws gives its place back');
  } finally { await env.close(); }
});

test('a run whose creator is at their own limit stays in line instead of being refused; others go past it', async () => {
  const env = await makeEnv();
  try {
    const store = env.amber.store, sch = env.amber.bot.scheduler as any;
    saveLimits(store, { ...getLimits(store), maxConcurrentScheduled: 6, maxConcurrentPerUser: 2 });
    const started: string[] = [], finish: Record<string, () => void> = {};
    const add = (id: string, who: string) => sch.slot({ id, creatorUnionId: who, commandId: 'none' }, () => { started.push(id); return new Promise<void>(r => { finish[id] = r; }); });
    const settle = () => new Promise(r => setTimeout(r, 5));
    const all = [add('a1', 'on_a'), add('a2', 'on_a'), add('a3', 'on_a'), add('b1', 'on_b')];
    await settle();
    assert.deepEqual(started, ['a1', 'a2', 'b1']);
    finish.a1(); await settle();
    assert.deepEqual(started, ['a1', 'a2', 'b1', 'a3']);
    // Runs a person started count too; when they end, the next tick lets the waiting one go.
    const held = [0, 1].map(() => SLOTS.acquire('on_c', undefined, getLimits(store)));
    all.push(add('c1', 'on_c')); await settle();
    assert.equal(started.includes('c1'), false);
    held.forEach(f => f());
    await sch.tick(0); await settle();
    assert.equal(started.includes('c1'), true);
    for (const f of Object.values(finish)) f();
    await Promise.all(all);
  } finally { await env.close(); }
});

test('limits saved before this setting existed get its initial value', () => {
  const { maxConcurrentScheduled: _, ...old } = { ...DEFAULT_LIMITS, maxConcurrentPerUser: 4 };
  const l = getLimits({ getSetting: k => k === RUN_LIMITS_KEY ? JSON.stringify(old) : undefined, setSetting() {} });
  assert.equal(l.maxConcurrentScheduled, DEFAULT_LIMITS.maxConcurrentScheduled);
  assert.equal(l.maxConcurrentPerUser, 4);
  assert.throws(() => checkLimits({ ...DEFAULT_LIMITS, maxConcurrentScheduled: 0 }), /定时任务同时运行的上限/);
});
