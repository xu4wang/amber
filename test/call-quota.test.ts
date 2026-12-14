// Data-service calls per run are Amber's business (quota.ts, 12-14 康志平): the app need not say how many, its
// allowance grows on its own after runs that ran out or came close, never past the ceiling, trial runs teach
// nothing, and nobody gets a card about it. Other services keep the number they declared.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, activate, script, claimsService, GROUP } from './env.ts';
import { FakeFeishu } from './fake-feishu.ts';
import { setQuotaBounds } from '../src/quota.ts';

const CALL_N = (svc: string) => `import json,sys,urllib.request
inp=json.load(sys.stdin)
s=inp["services"]["${svc}"]
op=urllib.request.build_opener(urllib.request.ProxyHandler({}))
n=int(inp["params"]["n"]); toks=s["tokens"]
use=toks if n<0 else toks[:n]
for t in use:
    op.open(urllib.request.Request("http://127.0.0.1:%d/" % s["tcpPort"], headers={"Authorization":"Amber "+t}), timeout=10).read()
print("tokens=%d used=%d" % (len(toks), len(use)))`;

test('call quota: data services get an allowance Amber raises by itself; others keep what they declared', async () => {
  setQuotaBounds(4, 20);
  const svc = await claimsService();
  const env = await makeEnv({ services: { 'data-mcp': { audience: 'data-mcp', tcpPort: svc.port }, demo: { audience: 'demo', tcpPort: svc.port } } });
  try {
    const store = env.amber.store;
    const id = await activate(env, { chatId: GROUP, chatType: 'group', name: '承载', params: [{ name: 'n', label: '次数', type: 'integer', default: '1' }],
      script: script(CALL_N('data-mcp'), { services: { 'data-mcp': {} } }), options: { schedulable: true } }, env.alice, { n: '-1' });
    const sch = env.amber.bot.scheduler;
    const run = async (n: string) => {
      const s = await sch.create({ cmd: store.getCommand(id)!, chatId: GROUP, chatType: 'group', replyTo: null, inThread: false,
        creator: { unionId: env.alice.unionId, openId: env.alice.openId, chatId: GROUP, chatType: 'group', channel: 'web' }, args: { n }, rule: { kind: 'daily', time: '09:00', tz: 'Asia/Shanghai' }, requestedBy: 'test', via: {} });
      await sch.runOnce(store.getSchedule(s.id)!, false);
      const r = store.getRun(store.getSchedule(s.id)!.lastRunId!)!;
      return (r.result ?? r.error ?? '').match(/tokens=(\d+) used=(\d+)/)?.slice(1).map(Number);
    };
    // The trial above used every call it had (4) and taught nothing.
    assert.deepEqual(await run('1'), [4, 1], 'the floor; a run far below it changes nothing');
    assert.deepEqual(await run('3'), [4, 3], 'came close (3 of 4, ok): twice what it used next time');
    assert.deepEqual(await run('-1'), [6, 6], 'ran out: twice the allowance next time');
    assert.deepEqual(await run('-1'), [12, 12]);
    assert.deepEqual(await run('-1'), [20, 20], 'the ceiling');
    assert.deepEqual(await run('-1'), [20, 20], 'never past it');
    const raises = store.db.prepare(`SELECT detail FROM audit WHERE action = 'quota.raise'`).all() as { detail: string }[];
    assert.deepEqual(raises.map(x => JSON.parse(x.detail).to), [6, 12, 20]);
    assert.equal(env.fake.sent.filter(m => /调用次数/.test(FakeFeishu.text(m.card))).length, 0, 'nobody is told');

    // A service billed per call keeps what it declared, however often it runs out.
    await activate(env, { chatId: GROUP, chatType: 'group', name: '其他', params: [], script: script(CALL_N('demo').replace('int(inp["params"]["n"])', '-1'), { services: { demo: { calls: 2 } } }), options: { schedulable: true } }, env.alice, {});
    const grants = store.db.prepare(`SELECT detail FROM audit WHERE action = 'identity.grant' AND json_extract(detail, '$.service') = 'demo'`).all() as { detail: string }[];
    assert.deepEqual(grants.map(x => JSON.parse(x.detail).count), [2]);
    assert.equal((store.db.prepare(`SELECT count(*) AS n FROM audit WHERE action = 'quota.raise'`).get() as { n: number }).n, 3);
  } finally { setQuotaBounds(200, 1000); await env.close(); svc.close(); }
});
