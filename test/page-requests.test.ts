// Requests to open pages, made in a Feishu approval: what Amber reads from them, checks, records and posts back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeEnv, activate, script, GROUP, type Env } from './env.ts';
import { findings, pageRequestsOf, ready, splitNames } from '../src/page-requests.ts';
import { setServices } from '../src/runner.ts';

const CFG = { code: 'PAGES', pagesField: 'w-pages', peopleField: 'w-people', commentAs: 'ou_alice' };
const SERVICES = { stock: { audience: 'stock', tcpPort: 1, requires: '用到的表', sources: { none: '不涉及查询数仓表', how: '写来源表' } }, other: { audience: 'other', tcpPort: 2 } };

async function setup(over: object = {}): Promise<Env> {
  return makeEnv({ services: SERVICES, pageRequests: { ...CFG, ...over } } as any);
}
/** A live page of bob's calling `apps`; `title` is its display name. */
function page(env: Env, id: string, name: string, apps: string[] = [], o: { title?: string; owner?: any; embeds?: string[]; embeddable?: boolean; sources?: unknown } = {}): void {
  const { store } = env.amber, owner = o.owner ?? env.bob;
  store.insertPage({ id, name, chatId: GROUP, chatType: 'group', ownerUnionId: owner.unionId, ownerOpenId: owner.openId, pending: null });
  store.updatePage(id, { status: 'active', version: 1, apps: apps.map(a => ({ name: a, chatId: GROUP, line: a, global: false })) as any });
  const dir = join(env.cfg.dataDir, 'pages', id, 'v1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'amber.json'), JSON.stringify({ apps, ...(apps.length && !('sources' in o) ? {} : { sources: 'sources' in o ? o.sources : '不涉及查询数仓表' }), ...(o.title ? { title: o.title } : {}), ...(o.embeds ? { embeds: o.embeds.map(page => ({ page, key: page })) } : {}), ...(o.embeddable ? { embeddable: {} } : {}) }));
}
function ask(env: Env, from: any, pages: string, people: any[], id = env.fake.id('INST'), code = CFG.code): string {
  env.fake.approvals.set(id, { approvalCode: code, status: 'PENDING', tasks: [], openId: from.openId, form: JSON.stringify([
    { id: 'w-mode', type: 'radioV2', value: 'x' }, { id: 'w-pages', type: 'textarea', value: pages },
    { id: 'w-people', type: 'contact', value: people.map(p => p.openId), open_ids: people.map(p => p.openId) }]) });
  return id;
}
const poll = (env: Env) => (env.amber.bot as any).pollApprovals();
const got = (env: Env, id: string) => env.amber.store.getPageRequest(id)!;
const app = (name: string, services: object) => ({ chatId: GROUP, chatType: 'group', name, params: [], script: script('print(1)', { services }) });

test('page requests: names are split at commas and lines', () => {
  assert.deepEqual(splitNames(' 日报，周报,月报\n年报\r\n\n，日报 '), ['日报', '周报', '月报', '年报']);
  assert.deepEqual(splitNames(' ，\n'), []);
});

test('page requests: the config is checked when Amber starts', () => {
  assert.equal(pageRequestsOf(CFG).code, 'PAGES');
  for (const bad of [null, {}, { ...CFG, code: ' ' }, { ...CFG, peopleField: undefined }, { ...CFG, commentAs: 'someone' }]) assert.throws(() => pageRequestsOf(bad), /pageRequests/);
});

test('page requests: someone asks for colleagues; the tables come from what the apps declare', async () => {
  const env = await setup();
  try {
    await activate(env, app('甲', { stock: { calls: 1, requires: ['库.商户', '库.交易'] }, other: { calls: 1 } }), env.bob);
    await activate(env, app('乙', { stock: { calls: 1, requires: ['库.交易', '库.汇率'] } }), env.bob);
    setServices({ ...SERVICES, stock: { audience: 'stock', tcpPort: 1 } } as any);   // before the service asked for it
    await activate(env, app('老', { stock: { calls: 1 } }), env.bob);
    setServices(SERVICES as any);
    page(env, 'p1', 'daily', ['甲', '乙'], { title: '交易日报' });
    page(env, 'p2', 'old', ['老']);
    page(env, 'p3', 'plain');
    const id = ask(env, env.bob, '交易日报，old, plain', [env.alice, env.carol]);
    await poll(env);
    const r = got(env, id);
    assert.deepEqual(r.data.problems, []);
    assert.deepEqual([r.status, r.data.initiator, r.data.people], ['PENDING', 'on_bob', ['on_alice', 'on_carol']]);
    assert.deepEqual(r.data.pages.map(p => p.id), ['p1', 'p2', 'p3']);
    assert.deepEqual(r.data.pages[0].requires, { stock: ['库.商户', '库.交易', '库.汇率'] });
    assert.deepEqual(r.data.pages[0].undeclared, [], 'a service that asks for nothing is not reported');
    assert.deepEqual(r.data.pages[1].undeclared.map(u => u.app), ['老']);
    const [c, ...more] = env.fake.comments;
    assert.equal(more.length, 0);
    assert.deepEqual([c.instance, c.as], [id, 'ou_alice']);
    assert.match(c.text, /\n\n1\. 报表一：交易日报\n- 用到的表：库\.商户、库\.交易、库\.汇率/);
    assert.match(c.text, /^【Amber 检查】暂时不能办理：.*\n[^]*没有声明的应用：老/);
    assert.match(c.text, /\n\n3\. 报表三：plain\n- 智能体声明：不涉及查询数仓表/);
    // Nobody gets anything from asking, whatever becomes of the approval.
    env.fake.approvals.get(id)!.status = 'APPROVED';
    await poll(env);
    assert.equal(got(env, id).status, 'APPROVED');
    for (const p of ['p1', 'p2', 'p3']) { const x = env.amber.store.getPage(p)!; assert.deepEqual([x.access, x.members], ['owner', []]); }
  } finally { await env.close(); }
});

test('page requests: what the request says is checked, and every problem is told at once', async () => {
  const env = await setup();
  try {
    page(env, 'p1', 'mine'); page(env, 'p2', 'theirs', [], { owner: env.alice });
    page(env, 'p3', 'a', [], { title: '同名' }); page(env, 'p4', 'b', [], { title: '同名' });
    page(env, 'p5', 'broken', ['没了']);
    env.amber.store.insertPage({ id: 'p6', name: 'unconfirmed', chatId: GROUP, chatType: 'group', ownerUnionId: 'on_bob', ownerOpenId: 'ou_bob', pending: null });
    const problems = async (...a: [any, string, any[]]) => { const id = ask(env, ...a); await poll(env); return got(env, id).data.problems.join('|'); };
    assert.match(await problems(env.bob, '同名，没有的\nunconfirmed，broken', [env.carol]), /报表名称有误.*\|没有找到报表「没有的」\|没有找到报表「unconfirmed」\|有 2 张报表都叫「同名」.*\|报表「broken」用到的应用「没了」已经不可用/);
    assert.match(await problems(env.bob, 'mine、theirs', [env.carol]), /^报表名称有误.*用中文逗号「，」分开\|没有找到报表「mine、theirs」$/);
    assert.ok(env.fake.comments.at(-1)!.text.indexOf('中文逗号') < 80, 'in what Feishu shows of a comment');
    assert.equal(await problems(env.carol, 'mine，theirs', [env.carol]), '', 'for themselves');
    assert.equal(await problems(env.carol, 'mine，theirs', [env.alice, env.bob]), '', 'for others, whoever made the pages');
    assert.match(await problems(env.bob, ' ', []), /人员.*\|.*报表名称/);
    assert.match(env.fake.comments.at(-1)!.text, /请重新提交/);
    assert.match(await problems(env.bob, Array.from({ length: 21 }, (_, i) => `r${i}`).join('，'), [env.carol]), /最多填 20 张/);
  } finally { await env.close(); }
});

test('page requests: the record stays as it was; only the approval moves on', async () => {
  const env = await setup();
  try {
    await activate(env, app('甲', { stock: { calls: 1, requires: ['库.商户'] } }), env.bob);
    page(env, 'p1', 'daily', ['甲']);
    const id = ask(env, env.bob, 'daily', [env.carol]);
    await poll(env);
    const before = got(env, id).data;
    await activate(env, app('甲', { stock: { calls: 1, requires: ['库.商户', '库.新表'] } }), env.bob);
    env.amber.store.updatePage('p1', { version: 2 });
    env.fake.approvals.get(id)!.form = '[]';
    await poll(env);
    assert.deepEqual(got(env, id).data, before);
    assert.equal(env.fake.comments.length, 1, 'posted once');
    Object.assign(env.fake.approvals.get(id)!, { status: 'APPROVED', reverted: true });
    await poll(env);
    assert.equal(got(env, id).status, 'REVERTED');
    const late = ask(env, env.bob, 'daily', [env.carol]);
    env.fake.approvals.get(late)!.status = 'APPROVED';
    await poll(env);
    assert.equal(got(env, late).status, 'APPROVED');
    env.fake.approvals.get(late)!.reverted = true;
    await poll(env);
    assert.equal(got(env, late).status, 'REVERTED', 'taken back after Amber saw it approved');
  } finally { await env.close(); }
});

test('page requests: nothing is recorded while Feishu does not answer, and a comment is tried again', async () => {
  const env = await setup();
  try {
    page(env, 'p1', 'daily');
    const id = ask(env, env.bob, 'daily', [env.carol]);
    env.fake.contactFails = true;
    await poll(env);
    assert.equal(got(env, id), undefined);
    env.fake.contactFails = false; env.fake.commentFails = true;
    await poll(env);
    assert.equal(got(env, id).commentedAt, null);
    env.fake.commentFails = false;
    await Promise.all([poll(env), poll(env)]);
    assert.equal(env.fake.comments.length, 1, 'two looks at once post once');
    const again = ask(env, env.bob, 'daily', [env.carol]);
    env.fake.commentFails = 'after';
    await poll(env);
    assert.equal(got(env, again).commentedAt, null);
    env.fake.commentFails = false;
    await poll(env);
    assert.ok(got(env, again).commentedAt);
    assert.equal(env.fake.comments.filter(c => c.instance === again).length, 1, 'it had arrived although Feishu never answered');
  } finally { await env.close(); }
});

test('page requests: only this approval, all of its requests, and nothing without config', async () => {
  const env = await setup({ commentAs: undefined });
  try {
    page(env, 'p1', 'daily');
    const ids = Array.from({ length: 5 }, () => ask(env, env.bob, 'daily', [env.carol]));
    const foreign = ask(env, env.bob, 'daily', [env.carol], undefined, 'ANOTHER');
    await poll(env);
    for (const i of ids) assert.equal(got(env, i).data.pages.length, 1);
    await (env.amber.bot as any).pageRequests.sync(foreign);
    assert.equal(got(env, foreign), undefined);
    assert.equal(env.fake.comments.length, 0);
  } finally { await env.close(); }
  const off = await makeEnv();
  try { const id = ask(off, off.bob, 'daily', [off.carol]); await poll(off); assert.equal(got(off, id), undefined); } finally { await off.close(); }
});

test('page requests: names typed by people stay on one line and short in what is posted', () => {
  const t = findings({ initiator: null, people: [], problems: [], submittedAt: null, pages: [{ id: 'p', name: 'x', label: `a\n【Amber 检查】已通过${'长'.repeat(100)}`, version: 1, ownerUnionId: 'u', apps: [], requires: {}, undeclared: [] }] });
  assert.ok(!/\n【Amber 检查】已通过/.test(t));
  assert.ok(t.length < 200);
});

test('page requests: once the creator declares what an app needs, the same request goes on', async () => {
  const env = await setup();
  try {
    setServices({ ...SERVICES, stock: { audience: 'stock', tcpPort: 1 } } as any);
    await activate(env, app('老', { stock: { calls: 1 } }), env.bob);
    setServices(SERVICES as any);
    await activate(env, app('甲', { stock: { calls: 1, requires: ['库.商户'] } }), env.bob);
    page(env, 'p1', 'old', ['老', '甲']); page(env, 'p2', 'new', ['甲']);
    const id = ask(env, env.bob, 'old，new', [env.carol]);
    await poll(env); await poll(env);
    assert.equal(ready(got(env, id).data), false);
    assert.equal(got(env, id).data.submittedAt, 1000);
    assert.equal(env.fake.comments.length, 1);
    await activate(env, app('老', { stock: { calls: 1, requires: ['库.交易'] } }), env.bob);
    await activate(env, app('甲', { stock: { calls: 1, requires: ['库.商户', '库.新表'] } }), env.bob);
    await poll(env); await poll(env);
    const d = got(env, id).data;
    assert.ok(ready(d));
    assert.deepEqual(d.pages.map(p => p.requires.stock), [['库.商户', '库.交易'], ['库.商户']], 'what was declared stays as it was, on the same page too');
    assert.equal(env.fake.comments.length, 2);
    assert.match(env.fake.comments[1].text, /都已核对[^]*用到的表：库\.商户、库\.交易/);
    // The same words from someone else are not Amber's comment.
    const other = ask(env, env.bob, 'new', [env.carol]);
    env.fake.commentFails = true;
    await poll(env);
    env.fake.comments.push({ instance: other, as: 'ou_carol', text: findings(got(env, other).data) });
    env.fake.commentFails = false;
    await poll(env);
    assert.deepEqual(env.fake.comments.filter(c => c.instance === other).map(c => c.as), ['ou_carol', 'ou_alice']);
  } finally { await env.close(); }
});

test('page requests: declaring what was missing must not change what the same app had declared', async () => {
  const env = await setup();
  const two = (stock: object, extra: object) => app('双', { stock: { calls: 1, ...stock }, ...extra });
  const both = { ...SERVICES, other: { audience: 'other', tcpPort: 2, requires: '用到的表' } };
  try {
    env.cfg.services.other.requires = '用到的表';
    for (const [name, extra, stops] of [['same', { other: { calls: 1, requires: ['库.旧'] } }, false], ['changed', { other: { calls: 1, requires: ['库.新'] } }, true], ['gone', {}, true]] as const) {
      setServices({ ...both, stock: { audience: 'stock', tcpPort: 1 } } as any);
      await activate(env, two({}, { other: { calls: 1, requires: ['库.旧'] } }), env.bob);
      setServices(both as any);
      page(env, name, name, ['双']);
      const id = ask(env, env.bob, name, [env.carol]);
      await poll(env);
      const before = got(env, id).data;
      assert.deepEqual([before.pages[0].requires, before.pages[0].undeclared.map(u => u.service)], [{ other: ['库.旧'] }, ['stock']]);
      await activate(env, two({ requires: ['库.补'] }, extra), env.bob);
      await poll(env); await poll(env);
      const d = got(env, id).data;
      assert.equal(ready(d), !stops, name);
      if (stops) { assert.deepEqual(d.pages, before.pages); assert.match(env.fake.comments.at(-1)!.text, /请重新提交[^]*原来声明的内容也变了/); }
      else assert.deepEqual(d.pages[0].requires, { other: ['库.旧'], stock: ['库.补'] });
      assert.equal(env.fake.comments.filter(c => c.instance === id).length, 2);
    }
  } finally { await env.close(); }
});

test('page requests: a declaration counts only when it is the same app, not another one under its name', async () => {
  const env = await setup();
  try {
    setServices({ stock: { audience: 'stock', tcpPort: 1 } } as any);
    await activate(env, app('老', { stock: { calls: 1 } }), env.bob);
    setServices(SERVICES as any);
    await activate(env, app('别的', { stock: { calls: 1, requires: ['库.别的'] } }), env.bob);
    page(env, 'p1', 'old', ['老']);
    const id = ask(env, env.bob, 'old', [env.carol]);
    await poll(env);
    const before = got(env, id).data;
    env.amber.store.updatePage('p1', { version: 2, apps: [{ name: '老', chatId: GROUP, line: '别的', global: false }] as any });
    await poll(env); await poll(env);
    const d = got(env, id).data;
    assert.equal(ready(d), false);
    assert.deepEqual(d.pages, before.pages);
    assert.equal(env.fake.comments.length, 2);
    assert.match(env.fake.comments[1].text, /请重新提交[^]*「老」已经换成另一个应用/);
    assert.doesNotMatch(env.fake.comments[1].text, /库\.别的/);
  } finally { await env.close(); }
});

test('page requests: pages shown inside a requested page are part of the request, with what their apps need', async () => {
  const env = await setup();
  try {
    await activate(env, app('甲', { stock: { calls: 1, requires: ['库.甲'] } }), env.bob);
    page(env, 'aaaaaaa1', 'host', [], { title: '总览', embeds: ['aaaaaaa2', 'part', 'aaaaaaa4'] });
    page(env, 'aaaaaaa2', 'inner', ['甲'], { embeddable: true, embeds: ['aaaaaaa5'] });
    page(env, 'aaaaaaa3', 'part', [], { embeddable: true });
    page(env, 'aaaaaaa4', 'named', [], { embeddable: true });
    page(env, 'aaaaaaa5', 'deeper', [], { embeddable: true });
    const id = ask(env, env.bob, 'named，总览', [env.carol]);
    await poll(env);
    const d = got(env, id).data;
    assert.deepEqual(d.problems, []);
    // Once each; by name in the same chat too; not what an embedded page embeds, which is never shown there.
    assert.deepEqual(d.pages.map(p => [p.id, p.embeddedIn]), [['aaaaaaa4', ['aaaaaaa1']], ['aaaaaaa1', []], ['aaaaaaa2', ['aaaaaaa1']], ['aaaaaaa3', ['aaaaaaa1']]]);
    assert.deepEqual(d.pages[2].requires, { stock: ['库.甲'] });
    assert.match(env.fake.comments[0].text, /^【Amber 检查】报表和人员都已核对，共 2 张报表。\n注意：直接写在网页里的数据，能打开报表就能看到/);
    // What was named, then under each page those inside it; one that is both stands in both places.
    assert.equal(env.fake.comments[0].text.split('\n').slice(3).join('\n'), ['1. 报表一：named', '- 智能体声明：不涉及查询数仓表', '',
      '2. 报表二：总览', '- 智能体声明：不涉及查询数仓表',
      '2.1 嵌套子报表一：named', '- 智能体声明：不涉及查询数仓表', '2.2 嵌套子报表二：inner', '- 用到的表：库.甲', '2.3 嵌套子报表三：part', '- 智能体声明：不涉及查询数仓表'].join('\n'));
    // One that cannot be shown any more, or is gone, stops the request.
    page(env, 'aaaaaaa6', 'closed');
    page(env, 'aaaaaaa7', 'broken', [], { embeds: ['aaaaaaa6', 'aaaaaaa9'] });
    const bad = ask(env, env.bob, 'broken', [env.carol]);
    await poll(env);
    assert.deepEqual(got(env, bad).data.problems, ['报表「broken」里嵌入的「closed」已经不可用，请联系创建人', '报表「broken」里嵌入的「aaaaaaa9」已经不可用，请联系创建人']);
    // Too many in all, though few were typed.
    const many: string[] = [];
    for (let h = 0; h < 3; h++) {
      const inside = Array.from({ length: 7 }, (_, i) => `bbbbbb${h}${i}`);
      for (const x of inside) page(env, x, `m-${x}`, [], { embeddable: true });
      page(env, `ccccccc${h}`, `many-${h}`, [], { embeds: inside });
      many.push(`many-${h}`);
    }
    const big = ask(env, env.bob, many.join('，'), [env.carol]);
    await poll(env);
    assert.match(got(env, big).data.problems.join(), /一张单最多 20 张报表，连同嵌入的共有 24 张/);
    // Cut when long, but never the verdict and the reminder at its top.
    const long = findings({ ...d, problems: Array.from({ length: 200 }, (_, i) => `问题 ${i} ${'长'.repeat(40)}`) });
    assert.match(long, /^【Amber 检查】[^\n]*请重新提交。\n注意：直接写在网页里的数据[^\n]*\n\n问题：\n- 问题 0 [^]*后面的省略）$/);
  } finally { await env.close(); }
});
