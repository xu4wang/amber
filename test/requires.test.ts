// services.<name>.requires: what an app declares it needs from a service. Amber keeps it, shows it to the reviewers and
// signs it into every token; it never interprets it. Also: who submitted a version for review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeEnv, activate, script, claimsService, callForClaims, urlButton, GROUP } from './env.ts';
import { FakeFeishu } from './fake-feishu.ts';
import { validateScript, setServices, missingRequires, describeRequires } from '../src/runner.ts';
import { reviewCard } from '../src/flow.ts';
import { loadConfig } from '../src/config.ts';

const WHAT = '用到的东西，写成「区.名」';
const svc = (port: number, requires?: string) => ({ stock: { audience: 'stock', tcpPort: port, ...(requires ? { requires } : {}) } });
const code = callForClaims('stock') + 'print(json.dumps({"has": "requires" in c, "requires": c.get("requires"), "channel": c["channel"]}, ensure_ascii=False))';
const draft = (name: string, use: object, extra = '') => ({ chatId: GROUP, chatType: 'group', name, params: [], script: script(code + extra, { services: { stock: { calls: 1, ...use } } }) });
const lastDoc = (env: any) => ([...env.fake.docs.values()].pop() as string[]).join('\n');

async function login(env: any, u: any): Promise<string> {
  await env.dm(u, '登录');
  const r = await fetch(urlButton(env.fake.sent.at(-1)!.card)!, { redirect: 'manual' });
  return r.headers.get('set-cookie')!.split(';')[0];
}

test('requires: kept word for word, in order, without repeats; not written = not there', () => {
  setServices(svc(1));
  const v = (use: unknown) => validateScript({ kind: 'script', lang: 'python', code: 'print(1)', services: { stock: use } }).services!.stock;
  assert.deepEqual(v({ calls: 2, requires: ['b.y', 'A.甲', 'b.y'] }), { calls: 2, requires: ['b.y', 'A.甲'] });
  assert.deepEqual(v({ calls: 2, requires: [] }), { calls: 2, requires: [] });
  assert.equal(JSON.stringify(v({ calls: 2 })), '{"calls":2}', 'the hash of apps without it does not change');
  for (const bad of ['a.b', {}, null, [1], [''], ['a b'], ['a\nb'], ['a`b'], ['a|b'], ['<b>'], ['a​b'], ['x'.repeat(201)]]) assert.throws(() => v({ calls: 1, requires: bad }), /requires/, JSON.stringify(bad));
  assert.throws(() => v({ calls: 1, requires: Array.from({ length: 101 }, (_, i) => `a.t${i}`) }), /太长/);
  assert.throws(() => v({ calls: 1, requires: Array.from({ length: 60 }, (_, i) => `a.${i}${'表'.repeat(60)}`) }), /太长/);
});

test('requires: a service that asks for it refuses new submissions without it; what is live keeps running', async () => {
  const s = await claimsService();
  const env = await makeEnv({ services: svc(s.port) } as any);
  try {
    const run = async (name: string) => { const n = env.fake.sent.length; await env.say(env.bob, GROUP, name); return env.waitFor(() => { const t = env.fake.sent.slice(n).map(m => FakeFeishu.text(env.fake.cardOf(m.id) ?? m.card)).join('\n').replaceAll('\\', ''); return /"has"/.test(t) && t; }); };
    await activate(env, draft('老应用', {}), env.bob);
    setServices(svc(s.port, WHAT));
    assert.match(await run('老应用'), /"has": false/, 'nothing about it in the token');
    const no = await env.submit(draft('新应用', {}));
    assert.equal(no.error, 'requires_missing', JSON.stringify(no));
    assert.match(JSON.stringify(no), /用到的东西/, 'the service\'s own words say what to write');
    assert.equal(missingRequires({ services: { stock: { calls: 1, requires: [] } } }), undefined);
    await activate(env, draft('空的', { requires: [] }), env.bob);
    assert.match(await run('空的'), /"has": true, "requires": \[\]/, 'none is not the same as not said');
  } finally { await env.close(); s.close(); }
});

test('requires: a draft from before the service asked for it cannot go live without it, reviewed or for its creator only', async () => {
  const s = await claimsService();
  const env = await makeEnv({ services: svc(s.port), selfUse: { services: ['stock'] } } as any);
  try {
    const store = env.amber.store;
    const r = await env.submit(draft('旧草稿', {}));
    await env.click(env.bob, r.claimMessageId, { a: 'claim_try', c: r.id });
    await env.waitFor(() => store.getMeta(r.id).trialBy);
    setServices(svc(s.port, WHAT));
    // The trial from before still counts: only the declaration is missing.
    const buttons = () => ['claim_try', 'claim_submit', 'claim_self', 'claim_drop'].filter(a => JSON.stringify(env.fake.cardOf(r.claimMessageId)).includes(`"a":"${a}"`));
    await env.waitFor(() => buttons().length === 4);
    for (const a of ['claim_submit', 'claim_self', 'claim_try']) {
      const said = await env.click(env.bob, r.claimMessageId, { a, c: r.id });
      assert.equal(store.getCommand(r.id)!.status, 'draft', a);
      assert.match(JSON.stringify(said), /缺少声明/, a);
      assert.equal(said.card, undefined, `${a}: a toast, the card is left alone`);
    }
    await new Promise(f => setTimeout(f, 600)); // a trial would have patched the card by now
    assert.equal(buttons().length, 4, 'every button is still on the card');
    // Asked for between the click and the run: the card comes back with the reason and its buttons.
    setServices(svc(s.port));
    await env.click(env.bob, r.claimMessageId, { a: 'claim_try', c: r.id });
    setServices(svc(s.port, WHAT));
    await env.waitFor(() => /缺少声明/.test(JSON.stringify(env.fake.cardOf(r.claimMessageId))));
    assert.deepEqual(buttons(), ['claim_try', 'claim_drop']);
    const declared = draft('旧草稿', { requires: ['demo.orders'] });
    assert.equal((await env.submit(declared)).error, 'name_taken');
    assert.equal(env.fake.approvals.size, 0);
    await env.click(env.bob, r.claimMessageId, { a: 'claim_drop', c: r.id });
    assert.equal(store.getCommand(r.id)!.status, 'rejected', 'it can still be dropped');
    assert.equal(store.getCommand((await env.submit(declared)).id)!.status, 'draft', 'and the declared one takes the name');
  } finally { await env.close(); s.close(); }
});

test('requires: what a new version no longer declares is named, also when the whole service is gone', () => {
  setServices(svc(1, WHAT));
  const was = { services: { stock: { calls: 1, requires: ['demo.a', 'demo.b'] } } };
  const d = (now: object) => describeRequires(now, was).map(r => [r.service, r.items.map(i => i.name), r.removed, r.dropped]);
  assert.deepEqual(d({}), [['stock', [], ['demo.a', 'demo.b'], true]]);
  assert.deepEqual(d({ services: { stock: { calls: 1 } } }), [['stock', [], ['demo.a', 'demo.b'], true]]);
  assert.deepEqual(d({ services: { stock: { calls: 1, requires: [] } } }), [['stock', [], ['demo.a', 'demo.b'], false]]);
  assert.deepEqual(d({ services: { stock: { calls: 1, requires: ['demo.b'] } } }), [['stock', ['demo.b'], ['demo.a'], false]]);
  assert.deepEqual(describeRequires({ services: { stock: { calls: 1 } } }), []);
});

test('requires: signed into the token on trial and formal runs; the reviewers see it, the claim card does not change', async () => {
  const s = await claimsService();
  const env = await makeEnv({ services: svc(s.port, WHAT) } as any);
  try {
    const store = env.amber.store;
    const r = await env.submit(draft('报表', { requires: ['demo.orders', 'demo.商户'] }));
    await env.click(env.bob, r.claimMessageId, { a: 'claim_try', c: r.id });
    await env.waitFor(() => store.getMeta(r.id).trialBy);
    const card = FakeFeishu.text(env.fake.cardOf(r.claimMessageId));
    assert.match(card, /demo\.商户.*bot\.trial/, 'the trial\'s token carried it');
    assert.doesNotMatch(card, /声明/, 'the creator is not told');
    await env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    const form = [...env.fake.approvals.values()].pop()!.form!;
    assert.match(form, /stock 声明：demo\.orders、demo\.商户/);
    assert.match(lastDoc(env), /## 声明[^]*\*\*stock\*\*（用到的东西，写成「区\.名」）[^]*- `demo\.orders`\n- `demo\.商户`\n/);
    await env.approveLatest();
    assert.equal(store.getCommand(r.id)!.status, 'active');
    // A new version: what is new is marked.
    const v2 = await env.submit(draft('报表', { requires: ['demo.商户', 'demo.refunds'] }, '\n#v2'));
    await env.click(env.bob, v2.claimMessageId, { a: 'claim_try', c: v2.id });
    await env.waitFor(() => store.getMeta(v2.id).trialBy);
    await env.click(env.bob, v2.claimMessageId, { a: 'claim_submit', c: v2.id });
    const form2 = [...env.fake.approvals.values()].pop()!.form!;
    assert.match(form2, /demo\.商户、demo\.refunds（新增）；比当前版本少了：demo\.orders/);
    assert.match(lastDoc(env), /- `demo\.refunds`（新增）[^]*比当前版本少了：`demo\.orders`/);
    assert.match(FakeFeishu.text(reviewCard(store.getCommand(v2.id)!, 'ou_x', { approved: 0, total: 1 })), /stock 声明.*demo\.refunds/);
    assert.notEqual(store.getCommand(v2.id)!.specHash, store.getCommand(r.id)!.specHash);
    await env.approveLatest();
    // The next one leaves the service altogether.
    const v3 = await env.submit({ ...draft('报表', {}), script: script('print("ok")', { sources: '不涉及查询数仓表' }) });
    await env.click(env.bob, v3.claimMessageId, { a: 'claim_try', c: v3.id });
    await env.waitFor(() => store.getMeta(v3.id).trialBy);
    await env.click(env.bob, v3.claimMessageId, { a: 'claim_submit', c: v3.id });
    assert.match([...env.fake.approvals.values()].pop()!.form!, /stock 声明：这个版本不再声明；比当前版本少了：demo\.商户、demo\.refunds/);
    assert.match(lastDoc(env), /这个版本不再声明。[^]*比当前版本少了：`demo\.商户`、`demo\.refunds`/);
  } finally { await env.close(); s.close(); }
});

test('submission: who and when, the name of now; only admins see it; taken back when Feishu refuses', async () => {
  const env = await makeEnv();
  try {
    const store = env.amber.store, bot = env.amber.bot as any, review = bot.flow.review, start = review.startApproval;
    bot.nameCache.set(env.bob.unionId, '旧名');
    bot.askName = async (u: string) => u === env.bob.unionId ? '小波' : undefined;
    const r = await env.submit({ chatId: GROUP, chatType: 'group', name: '谁交的', params: [], script: script('print("ok")', { sources: '不涉及查询数仓表' }) });
    await env.click(env.bob, r.claimMessageId, { a: 'claim_try', c: r.id });
    await env.waitFor(() => store.getMeta(r.id).trialBy);
    review.startApproval = async () => { throw new Error('down'); };
    await env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    assert.equal(store.getCommand(r.id)!.status, 'draft');
    assert.equal(store.getSubmission(r.id), undefined);
    review.startApproval = start;
    await env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    await env.approveLatest();
    const by = store.getSubmission(r.id)!;
    assert.deepEqual([by.unionId, by.name, Math.abs(Date.now() - by.at) < 60_000], [env.bob.unionId, '小波', true]);
    const see = async (u: any) => (await fetch(`http://127.0.0.1:${env.webPort}/web/api/commands/${r.id}/source?scope=group:${GROUP}`, { headers: { cookie: await login(env, u) } })).json() as any;
    assert.equal((await see(env.alice)).submission.name, '小波');
    const own = await see(env.bob);
    assert.equal(own.ok, true);
    assert.equal('submission' in own, false);
  } finally { await env.close(); }
});

test('submission: reviewers that cannot be resolved, or a record that cannot be written, leave the draft a draft', async () => {
  const env = await makeEnv();
  try {
    const store = env.amber.store, flow = (env.amber.bot as any).flow, ids = flow.reviewerOpenIds;
    const r = await env.submit({ chatId: GROUP, chatType: 'group', name: '退回', params: [], script: script('print("ok")', { sources: '不涉及查询数仓表' }) });
    await env.click(env.bob, r.claimMessageId, { a: 'claim_try', c: r.id });
    await env.waitFor(() => store.getMeta(r.id).trialBy);
    const submit = () => env.click(env.bob, r.claimMessageId, { a: 'claim_submit', c: r.id });
    flow.reviewerOpenIds = [];
    await submit();
    assert.equal(store.getCommand(r.id)!.status, 'draft');
    flow.reviewerOpenIds = ids;
    const set = store.setSubmission;
    store.setSubmission = () => { throw new Error('disk full'); };
    await submit();
    assert.equal(store.getCommand(r.id)!.status, 'draft');
    store.setSubmission = set;
    const audit = store.audit;
    store.audit = function (this: any, by: any, what: string, ...rest: any[]) { if (what === 'draft.claim') throw new Error('disk full'); return (audit as any).call(store, by, what, ...rest); } as any;
    await submit();
    assert.deepEqual([store.getCommand(r.id)!.status, store.getSubmission(r.id), env.fake.approvals.size], ['draft', undefined, 0], 'no trace without its audit line');
    store.audit = audit;
    await submit();
    assert.equal(store.getCommand(r.id)!.status, 'pending');
  } finally { await env.close(); }
});

test('config: services.<name>.requires must be a text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'amber-cfg-')), was = { ...process.env };
  try {
    Object.assign(process.env, { AMBER_CONFIG_DIR: dir, AMBER_LARK_APP_ID: 'cli_x', AMBER_LARK_APP_SECRET: 'y' });
    const load = (requires: unknown) => { writeFileSync(join(dir, 'config.json'), JSON.stringify({ dataDir: dir, services: { stock: { audience: 'stock', tcpPort: 1, requires } } })); return loadConfig(); };
    assert.throws(() => load(true), /services\.stock\.requires/);
    assert.throws(() => load(' '), /services\.stock\.requires/);
    assert.equal(load(WHAT).services.stock.requires, WHAT);
  } finally { for (const k of ['AMBER_CONFIG_DIR', 'AMBER_LARK_APP_ID', 'AMBER_LARK_APP_SECRET']) if (was[k] === undefined) delete process.env[k]; else process.env[k] = was[k]; rmSync(dir, { recursive: true, force: true }); }
});
