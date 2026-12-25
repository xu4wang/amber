// An app opened on the website: what this person last got from it, and who made it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activate, script, GROUP } from './env.ts';
import { setup } from './page-env.ts';

test('an app opens with the person\'s own last result, over its versions; nobody else\'s', async () => {
  const s = await setup();
  const { env, bob, carol } = s, store = env.amber.store, scope = 'group:' + GROUP;
  try {
    const add = (code: string) => activate(env, { chatId: GROUP, chatType: 'group', name: '日报', params: [{ name: 'day', label: '日期', type: 'string' }], script: script(code), options: {} }, bob);
    await add("import json,os,sys\nprint('第一版', (json.load(sys.stdin).get('params') or {}).get('day', ''))");
    const B = await s.login(bob), C = await s.login(carol);
    const cmd = () => store.activeByChatName(GROUP, '日报')[0];
    const last = async (cookie: string, id = cmd().id, sc = scope) => { const r = await s.get(cookie, `/web/api/commands/${id}/last?scope=${encodeURIComponent(sc)}`); return { status: r.status, ...JSON.parse(r.text) }; };
    assert.deepEqual(await last(B), { status: 200, ok: true });
    await s.post(B, '/web/api/run', { scope, commandId: cmd().id, args: { day: '周一' } });
    const r = await last(B);
    assert.deepEqual([r.run.ok, r.run.markdown, r.run.args], [true, '第一版 周一', { day: '周一' }]);
    await add("import json,sys\nif '周二' in sys.stdin.read(): raise SystemExit('坏了')");
    assert.equal((await last(B)).run.markdown, '第一版 周一', 'a new version: still what was last run');
    await s.post(B, '/web/api/run', { scope, commandId: cmd().id, args: { day: '周二' } });
    assert.equal((await last(B)).run.ok, false);

    assert.equal((await last(C)).status, 404, 'not her app');
    store.setGlobal(cmd().id, true);
    assert.deepEqual(await last(C, cmd().id, 'global'), { status: 200, ok: true }, 'she can use it, but never sees what bob got');
    const src = JSON.parse((await s.get(C, `/web/api/commands/${cmd().id}/source?scope=global`)).text);
    assert.equal(src.owner, bob.name);
  } finally { await env.close(); }
});
