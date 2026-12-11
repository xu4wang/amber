// A run that used every call it declared: the app's owner hears about it privately, at most once a day per app.
// Trial runs are left out. 12-11: 数捞仔's 风险商户看板 ran out of calls every day from 12-03 and nobody noticed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, activate, script, claimsService, GROUP } from './env.ts';
import { FakeFeishu } from './fake-feishu.ts';

const CALL_N = `import json,sys,urllib.request
inp=json.load(sys.stdin)
s=inp["services"]["demo"]
op=urllib.request.build_opener(urllib.request.ProxyHandler({}))
for t in s["tokens"][:int(inp["params"]["n"])]:
    op.open(urllib.request.Request("http://127.0.0.1:%d/" % s["tcpPort"], headers={"Authorization":"Amber "+t}), timeout=10).read()
print("ok")`;

test('calls used up: the owner is told, once a day per app, never for a trial', async () => {
  const svc = await claimsService();
  const env = await makeEnv({ services: { demo: { audience: 'demo', tcpPort: svc.port } } });
  try {
    const told = () => env.fake.sent.filter(m => m.to.unionId === env.alice.unionId && /调用次数用完了/.test(FakeFeishu.text(m.card)));
    const id = await activate(env, { chatId: GROUP, chatType: 'group', name: '看板', params: [{ name: 'n', label: '次数', type: 'integer', default: '2' }], script: script(CALL_N, { services: { demo: { calls: 2 } } }), options: { schedulable: true } }, env.alice, { n: '2' });
    assert.equal(told().length, 0, 'the trial used both calls: no reminder');
    const sch = env.amber.bot.scheduler;
    const mk = (n: string) => sch.create({ cmd: env.amber.store.getCommand(id)!, chatId: GROUP, chatType: 'group', replyTo: null, inThread: false,
      creator: { unionId: env.alice.unionId, openId: env.alice.openId, chatId: GROUP, chatType: 'group', channel: 'web' }, args: { n }, rule: { kind: 'daily', time: '09:00', tz: 'Asia/Shanghai' }, requestedBy: 'test', via: {} });
    const one = await mk('1'), two = await mk('2');
    await sch.runOnce(env.amber.store.getSchedule(one.id)!, false);
    assert.equal(env.amber.store.getSchedule(one.id)!.lastStatus, 'ok');
    assert.equal(told().length, 0, '1 of 2: no reminder');
    await sch.runOnce(env.amber.store.getSchedule(two.id)!, false);
    assert.equal(env.amber.store.getSchedule(two.id)!.lastStatus, 'ok');
    assert.equal(told().length, 1);
    assert.match(FakeFeishu.text(told()[0].card), /「看板」.*demo 2 次/s);
    assert.doesNotMatch(JSON.stringify(told()[0].card), /＜/, 'no markup shown as text (infoCard escapes it)');
    await sch.runOnce(env.amber.store.getSchedule(two.id)!, false);
    assert.equal(told().length, 1, 'once a day');
  } finally { await env.close(); svc.close(); }
});
