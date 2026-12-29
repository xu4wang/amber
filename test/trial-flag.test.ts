// What a script is told about its run: the trial flag, and how to page a result too big to relay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { makeEnv, activate, button, script, GROUP } from './env.ts';
import { FakeFeishu } from './fake-feishu.ts';

const ctx = (u: any) => ({ chatId: GROUP, chatType: 'group', label: 'TestBot', user: u.email });

test('the script input says whether this is a trial run', async () => {
  const env = await makeEnv();
  try {
    const code = 'import json,sys\ninp=json.load(sys.stdin)\nprint("trial=" + json.dumps(inp.get("trial")))';
    const r = await env.submit({ chatId: GROUP, chatType: 'group', name: '看试运行', params: [], script: script(code) });
    await env.click(env.bob, r.claimMessageId, { a: 'claim_try', c: r.id });
    const tried = await env.waitFor(() => button(env.fake.cardOf(r.claimMessageId), 'claim_submit') && env.fake.cardOf(r.claimMessageId));
    assert.match(FakeFeishu.text(tried), /trial=true/);
    await env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    await env.approveLatest();
    const d = await env.api('POST', '/v1/runs', { ...ctx(env.bob), command: '看试运行' });
    assert.equal(d.body.markdown, 'trial=false');
  } finally { await env.close(); }
});

test('a service answer over 16MB tells the script how to page', async () => {
  const big = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('x'.repeat(17 * 1024 * 1024)); });
  const port = await new Promise<number>(r => big.listen(0, '127.0.0.1', () => r((big.address() as { port: number }).port)));
  const env = await makeEnv({ services: { demo: { audience: 'demo', tcpPort: port } } });
  try {
    const code = `import json,sys,urllib.request,urllib.error
s=json.load(sys.stdin)["services"]["demo"]
op=urllib.request.build_opener(urllib.request.ProxyHandler({}))
try:
    op.open(urllib.request.Request("http://127.0.0.1:%d/q" % s["tcpPort"], headers={"Authorization":"Amber "+s["tokens"][0]}), timeout=20)
    print("no error")
except urllib.error.HTTPError as e:
    b=json.load(e)
    print("status=%d error=%s %s" % (e.code, b["error"], b["message"]))`;
    const r = await env.submit({ chatId: GROUP, chatType: 'group', name: '大结果', params: [], script: script(code, { services: { demo: { calls: 1 } } }) });
    await env.click(env.bob, r.claimMessageId, { a: 'claim_try', c: r.id });
    const tried = await env.waitFor(() => button(env.fake.cardOf(r.claimMessageId), 'claim_submit') && env.fake.cardOf(r.claimMessageId));
    const text = FakeFeishu.text(tried);
    assert.match(text, /status=502 error=too_large/);
    assert.match(text, /16MB/);
    assert.match(text, /LIMIT\/OFFSET/);
  } finally { await env.close(); big.close(); big.closeAllConnections?.(); }
});
